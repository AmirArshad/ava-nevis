'use strict';

// The steps that a job of Qwen3-ASR and one of TinyASR share: candidate files, temp folder, the Python child,
// the commit, and how a failed or cancelled job ends.

const crypto = require('crypto');
const {
  isSafeRecordingsJsonPath,
  isSafeRecordingsMarkdownPath,
  parseAiBackendProgressLine,
  redactSensitiveText,
  USER_CANCELLED_TRANSCRIPTION_ERROR,
  QUEUE_JOB_STATUSES,
  QUEUE_JOB_PHASES,
  upsertQueueJob,
  removeQueueJob,
  setActiveQueueMeeting,
  isTranscriptionJobCancelled,
  clearTranscriptionJobCancelFlag,
  isTranscriptionJobDeleted,
  getTranscriptionCancelGuardGeneration,
  getTranscriptionDeleteGuardGeneration,
} = require('../../main-process-helpers');
const { buildQwen3AsrChildEnv } = require('../qwen3-asr-runtime');
const { resolveJailedEngineTempRoot } = require('./qwen3-asr-temp');
const { removeAttemptFiles } = require('./attempt-files');
const { TRANSCRIPT_CHANGED } = require('./transcript-replacement');

function createError(message, code) {
  return Object.assign(new Error(message), { code });
}

function createAttemptState(replacementStamp, isPartAccepted = false) {
  return {
    replacementStamp,
    isPartAccepted,
    candidatePath: null,
    captionsCandidatePath: null,
    completed: false,
    commitDispatched: false,
  };
}

/**
 * `label` names the engine in the texts of main and `codePrefix` starts its codes. `describeFailedChild` may
 * give the error of a child that ended with another code than 0.
 */
function createAttemptSteps(context, { engine, label, codePrefix, describeFailedChild }) {
  const {
    app, path, fs, pythonConfig, spawnTrackedPython, collectPythonProcessOutput, sendToRenderer, getRecordingsDir,
    assertSafeExistingRecordingAudioPath, terminateProcessBestEffort, sanitizeTranscriptionError,
    commitTranscriptionAttempt, failTranscriptionAttempt, isQuitCommitted, transcriptionQueueState,
    inFlightAttemptTokenByMeetingId, publishTranscriptionQueueState, publishTranscriptionJobProgress, getJobEpoch, throwIfJobBlocked,
    runMeetingManagerAction, writeAttemptCaptionsSidecar, cleanupAttemptCaptionsSidecar, requestsHaveSameIdentity,
    isWindowVisible = () => true,
  } = context;

  const nameCode = (name) => `${codePrefix}_${name}`;

  function describeFailure(stderr, fallbackMessage, fallbackCode) {
    return (describeFailedChild && describeFailedChild(stderr))
      || createError(sanitizeTranscriptionError(stderr.trim()) || fallbackMessage, fallbackCode);
  }

  /** The files of the model are tried in a child of their own. Resolves with its JSON. */
  function runCheckChild({ args, cancelSignal = null, registerProcess = null }) {
    return new Promise((resolve, reject) => {
      const createCancelError = () => createError(`${label} validation was canceled.`, 'AI_ADDON_SETUP_CANCELLED');
      if (cancelSignal && cancelSignal.aborted) {
        reject(createCancelError());
        return;
      }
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
      child.on('error', (error) => {
        spawnError = error;
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        if (cancelSignal) cancelSignal.removeEventListener('abort', onAbort);
        try {
          output.assertStdoutWithinLimit();
          if (cancelSignal && cancelSignal.aborted) throw createCancelError();
          if (spawnError) throw spawnError;
          if (code !== 0) {
            throw describeFailure(output.getStderr(), `${label} runtime validation failed.`, nameCode('RUNTIME_INVALID'));
          }
          const parsed = JSON.parse(output.getStdout());
          if (!parsed || parsed.ok !== true || parsed.engine !== engine) {
            throw createError(`${label} validation returned invalid output.`, nameCode('RUNTIME_INVALID'));
          }
          resolve(parsed);
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  /** Runs `action` with a temp folder of its own, and removes the folder after it. */
  async function withJobTempDir({ attemptId, activeTempDirs }, action) {
    const jailedTempRoot = await resolveJailedEngineTempRoot(app.getPath('userData'), {
      engine,
      create: true,
      fsModule: fs,
      pathModule: path,
    });
    if (jailedTempRoot.status !== 'ok' || !jailedTempRoot.dir) {
      throw createError(`${label} temp directory failed path safety check.`, nameCode('PATH_UNSAFE'));
    }
    const safeAttemptId = String(attemptId || crypto.randomUUID()).replace(/[^A-Za-z0-9._-]/g, '_');
    const jobTempDir = path.join(jailedTempRoot.dir, `avanevis-${engine}-${safeAttemptId}`);
    await fs.promises.mkdir(jobTempDir, { recursive: true });
    const tempDirStat = await fs.promises.lstat(jobTempDir);
    if (!tempDirStat || tempDirStat.isSymbolicLink() || !tempDirStat.isDirectory()) {
      throw createError(`${label} job temp directory is unsafe.`, nameCode('PATH_UNSAFE'));
    }
    activeTempDirs.add(jobTempDir);
    try {
      return await action(jobTempDir);
    } finally {
      activeTempDirs.delete(jobTempDir);
      await fs.promises.rm(jobTempDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      }).catch(() => {});
    }
  }

  /** Runs the transcription child, passes its progress on and resolves with its JSON. */
  function runTranscriptionChild({ args, meetingId, attemptId = null, registerProcess, beforeSpawn }) {
    return new Promise((resolve, reject) => {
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
      const handleStderrLine = (line) => {
        const progressEvent = parseAiBackendProgressLine(line, 'transcription');
        if (progressEvent) {
          if (Number.isFinite(progressEvent.percent)) {
            if (typeof publishTranscriptionJobProgress === 'function') {
              publishTranscriptionJobProgress({
                meetingId,
                attemptId,
                phase: QUEUE_JOB_PHASES.transcribing,
                percent: progressEvent.percent,
              });
            } else {
              upsertQueueJob(transcriptionQueueState, {
                meetingId,
                phase: QUEUE_JOB_PHASES.transcribing,
                percent: Math.max(0, Math.min(100, Math.round(progressEvent.percent))),
              });
              publishTranscriptionQueueState();
            }
          }
          const msg = progressEvent.message || line;
          if (msg && msg.trim() && isWindowVisible()) {
            sendToRenderer('transcription-progress', `${redactSensitiveText(msg)}\n`);
          }
        }
      };
      if (child && child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', (chunk) => {
          stderrBuffer += chunk.toString();
          const lines = stderrBuffer.split(/\r?\n/);
          stderrBuffer = lines.pop() || '';
          for (const line of lines) {
            handleStderrLine(line);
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
          handleStderrLine(stderrBuffer);
          stderrBuffer = '';
        }
        try {
          output.assertStdoutWithinLimit();
          if (spawnError) throw spawnError;
          if (code !== 0) {
            throw describeFailure(output.getStderr(), `${label} transcription failed.`, nameCode('PROCESS_FAILED'));
          }
          resolve(JSON.parse(output.getStdout()));
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  function prepareCandidates({ meeting, stored, jobRequest, attemptState }) {
    if (!stored.ok || !requestsHaveSameIdentity(stored.request, jobRequest)) {
      throw createError(`Saved ${label} selection is unavailable.`, nameCode('SELECTION_UNAVAILABLE'));
    }
    const audioFile = assertSafeExistingRecordingAudioPath(meeting.audioPath);
    const parsed = path.parse(audioFile);
    const candidatePath = path.join(parsed.dir, `${parsed.name}.transcript-${jobRequest.attemptId}.md`);
    // A resume that read the library too early can start a saved attempt again. Its file is the transcript now.
    if (path.basename(String(meeting.transcriptPath || '')) === path.basename(candidatePath)) {
      throw createError('This transcript is already saved.', 'STALE_TRANSCRIPTION_ATTEMPT');
    }
    attemptState.candidatePath = candidatePath;
    if (!isSafeRecordingsMarkdownPath({ filePath: attemptState.candidatePath, recordingsDir: getRecordingsDir() })) {
      throw createError('Invalid candidate transcript path.', nameCode('INVALID_OUTPUT'));
    }
    attemptState.captionsCandidatePath = path.join(parsed.dir, `${parsed.name}.captions-${jobRequest.attemptId}.json`);
    if (!isSafeRecordingsJsonPath({ filePath: attemptState.captionsCandidatePath, recordingsDir: getRecordingsDir() })) {
      throw createError('Invalid candidate captions path.', nameCode('INVALID_OUTPUT'));
    }
    return audioFile;
  }

  async function commitAttempt({ meetingId, epoch, jobRequest, audioFile, childResult, attemptState }) {
    upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.persisting });
    publishTranscriptionQueueState();

    const hasCaptionsOnDisk = attemptState.captionsCandidatePath && typeof fs.existsSync === 'function'
      && fs.existsSync(attemptState.captionsCandidatePath);
    if (!hasCaptionsOnDisk) {
      attemptState.captionsCandidatePath = await writeAttemptCaptionsSidecar({
        audioFile,
        attemptId: jobRequest.attemptId,
        transcriptMarkdown: childResult.transcriptContent,
        transcriptPath: attemptState.candidatePath,
        transcriptionResult: { ...childResult, engine },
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
        attemptState.commitDispatched = true;
        return commitTranscriptionAttempt(meetingId, {
          attemptId: jobRequest.attemptId,
          candidatePath: attemptState.candidatePath,
          ...(attemptState.captionsCandidatePath ? { captionsCandidatePath: attemptState.captionsCandidatePath } : {}),
          ...(attemptState.replacementStamp ? { replacementStamp: attemptState.replacementStamp } : {}),
          result: {
            ...jobRequest,
            engine,
            transcriptionEngine: engine,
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
            ...attemptState.unreadPart,
          },
          cancelGeneration: getTranscriptionCancelGuardGeneration(transcriptionQueueState, meetingId),
          deleteGeneration: getTranscriptionDeleteGuardGeneration(transcriptionQueueState, meetingId),
        }, registerProcess);
      },
    });
    attemptState.completed = true;
    attemptState.captionsCandidatePath = null;
    return committed;
  }

  /**
   * Save why a job failed, clean up after it and update its row. Returns the error to throw.
   * `speakerCount` is that of a transcript that was saved before the failure.
   */
  async function settleFailedAttempt({ error, meetingId, jobRequest, epoch, attemptToken, attemptState, speakerCount }) {
    // Python may have published this Markdown before its reply was lost.
    // Only a successful guarded failure proves a dispatched commit lost.
    let safeToRemove = !attemptState.commitDispatched;
    const deleted = error?.code === 'TRANSCRIPTION_DELETED'
      || isTranscriptionJobDeleted(transcriptionQueueState, meetingId);
    const currentAttemptToken = inFlightAttemptTokenByMeetingId.get(meetingId);
    const superseded = Boolean(attemptToken && currentAttemptToken && currentAttemptToken !== attemptToken);
    if (transcriptionQueueState.activeMeetingId === meetingId && !superseded) {
      setActiveQueueMeeting(transcriptionQueueState, null);
    }
    const userCancelled = !attemptState.completed && !isQuitCommitted()
      && !deleted
      && (error?.code === 'TRANSCRIPTION_CANCELLED'
        || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
        || getJobEpoch(meetingId) !== epoch);
    // Deleting the recording removes only the files it refers to, so a commit that did not
    // happen must be proved for a deleted recording too, or its transcript would stay on disk.
    if (!attemptState.completed && !isQuitCommitted() && (!deleted || attemptState.commitDispatched)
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
      await removeAttemptFiles({ fs, cleanupAttemptCaptionsSidecar, candidatePath: attemptState.candidatePath,
        captionsCandidatePath: attemptState.captionsCandidatePath, commitDispatched: attemptState.commitDispatched });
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
      } else if (attemptState.completed) {
        if (!isQuitCommitted()) {
          upsertQueueJob(transcriptionQueueState, {
            meetingId,
            status: QUEUE_JOB_STATUSES.ready,
            phase: QUEUE_JOB_PHASES.completed,
            noSpeech: false,
            ...(speakerCount === undefined ? {} : { speakerCount }),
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

  return {
    prepareCandidates, runCheckChild, withJobTempDir, runTranscriptionChild, commitAttempt, settleFailedAttempt,
  };
}

module.exports = { createAttemptState, createAttemptSteps };
