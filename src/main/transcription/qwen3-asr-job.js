'use strict';

// The Qwen3-ASR meeting job: bootstrap validation, child process and admission.

const {
  AI_COMPUTE_TIMEOUT_MS,
  QUEUE_JOB_STATUSES,
  QUEUE_JOB_PHASES,
  resolveMeetingDurationSeconds,
  upsertQueueJob,
  setActiveQueueMeeting,
} = require('../../main-process-helpers');
const { resolveTranscriptionTimeoutMs } = require('../../main-process/compute-timeout-helpers');
const { isTranscriptWithoutSpeech } = require('../../main-process/transcript-speech');
const { validateStoredRequest } = require('../transcription-engine-resolver');
const {
  ENGINE_QWEN3_ASR,
  getQwen3AsrModelSpec,
  sanitizeContextTerms,
} = require('../qwen3-asr-catalog');
const {
  getQwen3AsrModelDir,
  getQwen3AsrRuntimeDir,
  getQwen3AsrRuntimeExecutablePath,
  needsQwen3AsrRepairAfterUpdate,
  resolveQwen3AsrDeviceAdmission,
} = require('../qwen3-asr-runtime');
const { createAttemptState, createAttemptSteps } = require('./attempt-steps');
const { createLanguageCheck } = require('./language-check');
const { createPartialRecordingCheck } = require('./partial-recording');

// The Python job puts this code first when CrispASR did not use the graphics card it was asked to use.
const GPU_NOT_USED_RE = /^ERROR: QWEN3_ASR_GPU_UNAVAILABLE\b/m;
const GPU_NOT_USED_MESSAGE = 'Qwen3-ASR could not use the graphics card (GPU) and does not switch to the processor on its own. Restart the computer, then try again.';

function createQwen3AsrJob(context) {
  const {
    app, path, fs, pythonConfig, getBackendModuleArgs, enqueueAiComputeAction,
    terminateProcessBestEffort, runWallClockComputeAction,
    verifyQwen3AsrModelFilesImplementation, verifyQwen3AsrRuntimeFilesImplementation,
    runQwen3AsrProcessForJob, isStoreDistributionMode, activeQwen3AsrTempDirs, transcriptionQueueState,
    publishTranscriptionQueueState, getJobEpoch, throwIfJobBlocked, lookupMeetingById, createQwen3AsrError,
    createQwen3AsrStoreDisabledError, resolveCpuAvx2Support, detectHasCuda13, qwen3AsrTargetOptions,
  } = context;

  const {
    prepareCandidates, runCheckChild, withJobTempDir, runTranscriptionChild, commitAttempt, settleFailedAttempt,
  } = createAttemptSteps(context, {
    engine: ENGINE_QWEN3_ASR,
    label: 'Qwen3-ASR',
    codePrefix: 'QWEN3_ASR',
    describeFailedChild: (stderr) => (GPU_NOT_USED_RE.test(stderr)
      ? createQwen3AsrError(GPU_NOT_USED_MESSAGE, 'QWEN3_ASR_GPU_UNAVAILABLE')
      : null),
  });
  const { describeUnreadPart, refuseToReplaceWithPart } = createPartialRecordingCheck(context);
  const { checkLanguage } = createLanguageCheck(context);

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
    return runCheckChild({
      args: getBackendModuleArgs('transcription.qwen3_asr_bootstrap', [
        '--mode', 'validate',
        '--runtime-bin', runtimeBin,
        '--model-path', modelPath,
        '--model-id', modelId,
        '--device', device,
      ]),
      cancelSignal,
      registerProcess,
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
    return withJobTempDir({ attemptId: request?.attemptId, activeTempDirs: activeQwen3AsrTempDirs }, async (jobTempDir) => {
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
      const result = await runTranscriptionChild({
        args,
        meetingId,
        attemptId: request?.attemptId || null,
        registerProcess,
        beforeSpawn,
      });
      if (!result || result.engine !== ENGINE_QWEN3_ASR
        || !Array.isArray(result.segments)
        || !Number.isFinite(result.duration) || result.duration < 0
        || typeof result.text !== 'string') {
        throw createQwen3AsrError('Qwen3-ASR returned invalid or mismatched output.', 'QWEN3_ASR_INVALID_OUTPUT');
      }
      return result;
    });
  }

  async function runQwen3AsrCompute(
    { meetingId, epoch, jobRequest, meeting, audioFile, attemptState },
    registerProcess,
    { signal } = {},
  ) {
    const throwIfInterrupted = () => {
      throwIfJobBlocked(meetingId, epoch);
      if (signal && signal.aborted) {
        throw signal.reason || new Error('Qwen3-ASR transcription deadline expired.');
      }
    };
    await refuseToReplaceWithPart({ meeting, audioFile, isPartAccepted: attemptState.isPartAccepted, registerProcess, throwIfInterrupted });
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
      candidatePath: attemptState.candidatePath,
      captionsCandidatePath: attemptState.captionsCandidatePath,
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
    const markdown = await fs.promises.readFile(attemptState.candidatePath, 'utf8');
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

  async function runQueuedQwen3AsrJob({ meetingId, jobRequest, epoch, attemptState }) {
    throwIfJobBlocked(meetingId, epoch);
    setActiveQueueMeeting(transcriptionQueueState, meetingId);
    upsertQueueJob(transcriptionQueueState, {
      meetingId, status: QUEUE_JOB_STATUSES.active, phase: QUEUE_JOB_PHASES.waiting_resource,
    });
    publishTranscriptionQueueState();
    const meeting = await lookupMeetingById(meetingId, { withReplacement: true });
    throwIfJobBlocked(meetingId, epoch);
    const stored = validateStoredRequest(meeting?.transcriptionRequest, await qwen3AsrTargetOptions());
    const audioFile = prepareCandidates({ meeting, stored, jobRequest, attemptState });

    upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.transcribing });
    publishTranscriptionQueueState();

    const childResult = await runWallClockComputeAction({
      timeoutMs: resolveTranscriptionTimeoutMs(
        AI_COMPUTE_TIMEOUT_MS.parakeetTranscription, resolveMeetingDurationSeconds(meeting)),
      label: 'Transcription',
      meetingId,
      terminateProcess: terminateProcessBestEffort,
      action: async (registerProcess, options) => {
        const result = await runQwen3AsrCompute(
          { meetingId, epoch, jobRequest, meeting, audioFile, attemptState },
          registerProcess,
          options,
        );
        attemptState.unreadPart = await describeUnreadPart({ meeting, audioFile, isPartAccepted: attemptState.isPartAccepted, registerProcess });
        return result;
      },
    });

    throwIfJobBlocked(meetingId, epoch);
    const committed = await commitAttempt({ meetingId, epoch, jobRequest, audioFile, childResult, attemptState });
    throwIfJobBlocked(meetingId, epoch);
    const doubted = await checkLanguage({ meetingId, epoch, jobRequest, meeting, audioFile, committed });
    return {
      ...childResult,
      output_file: attemptState.candidatePath,
      meeting: doubted || committed,
    };
  }

  async function runQwen3AsrMeetingJob({
    meetingId,
    request,
    epoch = getJobEpoch(meetingId),
    attemptToken = null,
    replacementStamp = null,
    isPartAccepted = false,
  }) {
    const jobRequest = Object.freeze({ ...request });
    const attemptState = createAttemptState(replacementStamp, isPartAccepted);
    try {
      if (isStoreDistributionMode()) {
        throw createQwen3AsrStoreDisabledError();
      }
      const result = await enqueueAiComputeAction(() => (
        runQueuedQwen3AsrJob({ meetingId, jobRequest, epoch, attemptState })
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
      throw await settleFailedAttempt({ error, meetingId, jobRequest, epoch, attemptToken, attemptState });
    }
  }

  return {
    resolveQwen3AsrModelFilePath, runQwen3AsrBootstrapValidate, runQwen3AsrMeetingJob,
  };
}

module.exports = { createQwen3AsrJob };
