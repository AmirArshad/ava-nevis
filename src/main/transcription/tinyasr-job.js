'use strict';

// The TinyASR meeting job: the check of the program and the models, the speaker step, the Python child and admission.

const {
  AI_COMPUTE_TIMEOUT_MS,
  QUEUE_JOB_STATUSES,
  QUEUE_JOB_PHASES,
  resolveMeetingDurationSeconds,
  upsertQueueJob,
  setActiveQueueMeeting,
} = require('../../main-process-helpers');
const crypto = require('crypto');
const { resolveTranscriptionTimeoutMs } = require('../../main-process/compute-timeout-helpers');
const { isTranscriptWithoutSpeech } = require('../../main-process/transcript-speech');
const { getLanguageName } = require('../../renderer/language-model-helpers');
const { validateStoredRequest } = require('../transcription-engine-resolver');
const { ENGINE_TINYASR, TINYASR_PRECISION, findTinyAsrLanguage, getTinyAsrModelSpec } = require('../tinyasr-catalog');
const { createAttemptState, createAttemptSteps } = require('./attempt-steps');
const { createLanguageCheck } = require('./language-check');
const { createPartialRecordingCheck } = require('./partial-recording');
const { createSpeakerState, createSpeakerStep } = require('./speaker-step');

// The Python job puts the code of a failure before its text.
const CHILD_FAILURE_RE = /^ERROR: (TINYASR_[A-Z_]+): (.*)$/m;

function createTinyAsrError(message, code) {
  return Object.assign(new Error(message), { code });
}

function createTinyAsrJob(context) {
  const {
    app, path, fs, pythonConfig, getBackendModuleArgs, enqueueAiComputeAction, sendToRenderer,
    terminateProcessBestEffort, sanitizeTranscriptionError, runWallClockComputeAction, verifyTinyAsrImplementation, getTinyAsrResourcesPath,
    activeEngineTempDirs, transcriptionQueueState, publishTranscriptionQueueState, getJobEpoch,
    throwIfJobBlocked, lookupMeetingById, transcriptionTargetOptions,
  } = context;

  const {
    prepareCandidates, runCheckChild, withJobTempDir, runTranscriptionChild, commitAttempt, settleFailedAttempt,
  } = createAttemptSteps(context, {
    engine: ENGINE_TINYASR,
    label: 'TinyASR',
    codePrefix: 'TINYASR',
    describeFailedChild: (stderr) => {
      const [, code, text] = CHILD_FAILURE_RE.exec(stderr) || [];
      return code ? createTinyAsrError(sanitizeTranscriptionError(text), code) : null;
    },
  });
  const {
    canFindSpeakers, describeSpeakerFailure, findSpeakers, resolveSpeakerStatus, saveSpeakerOutcome,
  } = createSpeakerStep(context);
  const { describeUnreadPart, refuseToReplaceWithPart } = createPartialRecordingCheck(context);
  const { checkLanguage } = createLanguageCheck(context);

  function buildChildArgs(mode, { programPath, modelPath, detectorPath, modelId, code, jobTempDir }, more = []) {
    return getBackendModuleArgs('transcription.tinyasr_transcriber', [
      '--mode', mode,
      '--program', programPath,
      '--model-path', modelPath,
      '--model-id', modelId,
      '--detector-path', detectorPath,
      '--language-code', code,
      '--temp-root', jobTempDir,
      ...more,
    ]);
  }

  /** Whether the program loads a model, before a set-up puts it in place. */
  function runTinyAsrCheck({ programPath, modelPath, detectorPath, modelId, cancelSignal, registerProcess }) {
    const { code } = findTinyAsrLanguage(getTinyAsrModelSpec(modelId).languages[0]);
    return withJobTempDir({ attemptId: crypto.randomUUID(), activeTempDirs: activeEngineTempDirs }, (jobTempDir) => runCheckChild({
      args: buildChildArgs('validate', { programPath, modelPath, detectorPath, modelId, code, jobTempDir }),
      cancelSignal,
      registerProcess,
    }));
  }

  async function runTinyAsrChild({ files, turns, jobTempDir, meeting, meetingId, jobRequest, audioFile, attemptState, registerProcess, throwIfInterrupted }) {
    const more = [
      // For the header of the transcript, as the page shows it.
      '--language-name', getLanguageName(jobRequest.language),
      '--audio-path', audioFile,
      '--ffmpeg-path', pythonConfig.ffmpegPath,
      '--output-markdown', attemptState.candidatePath,
      '--output-captions', attemptState.captionsCandidatePath,
    ];
    if (typeof meeting.date === 'string') more.push(`--recorded-at=${meeting.date}`);
    if (turns) {
      const turnsPath = path.join(jobTempDir, 'speaker-turns.json');
      await fs.promises.writeFile(turnsPath, JSON.stringify(turns), 'utf8');
      more.push('--speaker-turns-json', turnsPath);
    }
    const { code } = findTinyAsrLanguage(jobRequest.language);
    const result = await runTranscriptionChild({
      args: buildChildArgs('transcribe', { ...files, modelId: jobRequest.modelId, code, jobTempDir }, more),
      meetingId,
      attemptId: jobRequest?.attemptId || null,
      registerProcess,
      beforeSpawn: throwIfInterrupted,
    });
    const transcriptContent = await fs.promises.readFile(attemptState.candidatePath, 'utf8');
    if (result?.engine !== ENGINE_TINYASR || result.modelId !== jobRequest.modelId || !Array.isArray(result.segments)
      || !Number.isFinite(result.duration) || !transcriptContent.includes('## Transcript')) {
      throw createTinyAsrError('TinyASR returned invalid or mismatched output.', 'TINYASR_INVALID_OUTPUT');
    }
    return { ...result, computeType: TINYASR_PRECISION, transcriptContent };
  }

  /** The speaker program first, and after its end TinyASR: one model process at a time. */
  async function runTinyAsrCompute(job, registerProcess, { signal } = {}) {
    const { meetingId, epoch, jobRequest, meeting, audioFile, attemptState, speakerState } = job;
    const throwIfInterrupted = () => {
      throwIfJobBlocked(meetingId, epoch);
      if (signal && signal.aborted) {
        throw signal.reason || new Error('TinyASR transcription deadline expired.');
      }
    };
    // Nothing starts with a file that is not the pinned one. A file that an earlier job matched is not read again.
    const verify = async () => {
      throwIfInterrupted();
      const files = await verifyTinyAsrImplementation({
        userDataDir: app.getPath('userData'), resourcesPath: getTinyAsrResourcesPath(), modelId: jobRequest.modelId,
        cancelSignal: signal, fsModule: fs, reuseVerifiedHashes: true,
      });
      throwIfInterrupted();
      return files;
    };

    return withJobTempDir({ attemptId: jobRequest.attemptId, activeTempDirs: activeEngineTempDirs }, async (jobTempDir) => {
      let files = await verify();
      await refuseToReplaceWithPart({ meeting, audioFile, isPartAccepted: attemptState.isPartAccepted, registerProcess, throwIfInterrupted });
      let turns = null;
      if (canFindSpeakers({ speakerState })) {
        const speakerAudioDir = path.join(jobTempDir, 'speakers');
        await fs.promises.mkdir(speakerAudioDir);
        ({ turns } = await findSpeakers({
          meetingId, epoch, audioFile, preparedAudioDir: speakerAudioDir, registerProcess, signal, throwIfInterrupted, speakerState,
        }));
        // TinyASR prepares the sound for itself, so the copy of the speaker program would only take space.
        await fs.promises.rm(speakerAudioDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
        if (speakerState.guidanceError) {
          const reason = describeSpeakerFailure({ speakerState }) || 'Speaker Identification failed.';
          sendToRenderer('transcription-progress', `Speaker Identification failed; transcribing with TinyASR without speaker names. ${reason}\n`);
        }
        upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.transcribing, percent: null });
        publishTranscriptionQueueState();
        // The speaker program can run for a long time.
        files = await verify();
      }
      const result = await runTinyAsrChild({
        files, turns, jobTempDir, meeting, meetingId, jobRequest, audioFile, attemptState, registerProcess, throwIfInterrupted,
      });
      throwIfInterrupted();
      speakerState.guidedDiarizationResult = result.diarization || null;
      return result;
    });
  }

  async function runQueuedTinyAsrJob({ meetingId, jobRequest, epoch, attemptState, speakerState }) {
    throwIfJobBlocked(meetingId, epoch);
    setActiveQueueMeeting(transcriptionQueueState, meetingId);
    upsertQueueJob(transcriptionQueueState, {
      meetingId, status: QUEUE_JOB_STATUSES.active, phase: QUEUE_JOB_PHASES.waiting_resource,
    });
    publishTranscriptionQueueState();
    const meeting = await lookupMeetingById(meetingId, { withReplacement: true });
    throwIfJobBlocked(meetingId, epoch);
    const stored = validateStoredRequest(meeting?.transcriptionRequest, transcriptionTargetOptions());
    const audioFile = prepareCandidates({ meeting, stored, jobRequest, attemptState });
    await resolveSpeakerStatus({ meetingId, epoch, speakerState });

    const withSpeakers = canFindSpeakers({ speakerState });
    upsertQueueJob(transcriptionQueueState, {
      meetingId, phase: withSpeakers ? QUEUE_JOB_PHASES.identifying_speakers : QUEUE_JOB_PHASES.transcribing,
    });
    publishTranscriptionQueueState();
    const childResult = await runWallClockComputeAction({
      timeoutMs: resolveTranscriptionTimeoutMs(withSpeakers
        ? AI_COMPUTE_TIMEOUT_MS.guidedParakeetTranscription
        : AI_COMPUTE_TIMEOUT_MS.parakeetTranscription, resolveMeetingDurationSeconds(meeting)),
      label: 'Transcription',
      meetingId,
      terminateProcess: terminateProcessBestEffort,
      action: async (registerProcess, options) => {
        const result = await runTinyAsrCompute(
          { meetingId, epoch, jobRequest, meeting, audioFile, attemptState, speakerState },
          registerProcess,
          options,
        );
        attemptState.unreadPart = await describeUnreadPart({ meeting, audioFile, isPartAccepted: attemptState.isPartAccepted, registerProcess });
        return result;
      },
    });

    throwIfJobBlocked(meetingId, epoch);
    const committed = await commitAttempt({ meetingId, epoch, jobRequest, audioFile, childResult, attemptState });
    const diarizationError = await saveSpeakerOutcome({ meetingId, epoch, committed, audioFile, childResult, speakerState });
    // The speakers can take longer than a cancel or a deletion of the saved recording.
    throwIfJobBlocked(meetingId, epoch);
    const doubted = await checkLanguage({ meetingId, epoch, jobRequest, meeting, audioFile, committed });
    return {
      ...childResult,
      output_file: attemptState.candidatePath,
      meeting: doubted || speakerState.updatedMeeting || committed,
      diarizationError,
    };
  }

  async function runTinyAsrMeetingJob({
    meetingId, request, epoch = getJobEpoch(meetingId), attemptToken = null, replacementStamp = null, isPartAccepted = false,
  }) {
    const jobRequest = Object.freeze({ ...request });
    const attemptState = createAttemptState(replacementStamp, isPartAccepted);
    const speakerState = createSpeakerState();
    const countSpeakers = () => speakerState.updatedMeeting?.ai?.diarization?.speakerCount || 0;
    try {
      const result = await enqueueAiComputeAction(() => (
        runQueuedTinyAsrJob({ meetingId, jobRequest, epoch, attemptState, speakerState })
      ));
      setActiveQueueMeeting(transcriptionQueueState, null);
      // Speakers without text, or a speaker step that failed, leave open whether somebody spoke.
      const speechInDoubt = result.diarization || speakerState.guidanceError;
      upsertQueueJob(transcriptionQueueState, {
        meetingId,
        status: QUEUE_JOB_STATUSES.ready,
        phase: QUEUE_JOB_PHASES.completed,
        speakerCount: countSpeakers(),
        noSpeech: !speechInDoubt && isTranscriptWithoutSpeech(result.transcriptContent),
      });
      publishTranscriptionQueueState();
      return result;
    } catch (error) {
      throw await settleFailedAttempt({
        error, meetingId, jobRequest, epoch, attemptToken, attemptState, speakerCount: countSpeakers(),
      });
    }
  }

  return { runTinyAsrCheck, runTinyAsrMeetingJob };
}

module.exports = { createTinyAsrJob };
