'use strict';

// The speaker step of an engine that names speakers: whether it can run, the speaker program, and saving its result.
// Everything it finds stays in the job's `speakerState`. A step that failed never costs the transcript.

const {
  parseAiBackendProgressLine,
  redactSensitiveText,
  AI_COMPUTE_TIMEOUT_MS,
} = require('../../main-process-helpers');
const { runDiarizationOnlyProcess } = require('../../main-process/transcription-runtime-helpers');

function createSpeakerState() {
  return {
    guidedDiarizationStatus: null,
    guidedDiarizationResult: null,
    noSpeakersResult: null,
    guidanceError: null,
    updatedMeeting: null,
  };
}

function createSpeakerStep(context) {
  const {
    pythonConfig, spawnTrackedPython, sendToRenderer, terminateProcessBestEffort, summarizeDiarizationError,
    sanitizeTranscriptionError, runParakeetDiarizationProcessForJob, getGuidedDiarizationStatusForJob,
    runWallClockComputeAction, buildDiarizationChildEnv, buildManagedDiarizationGuidedTranscriptionArgs,
    resolveValidatedPreparedAudioPath, throwIfJobBlocked, resolveGuidedDiarizationStatus,
    persistGuidedDiarizationArtifacts, persistDiarizationFailureArtifacts,
    isWindowVisible = () => true,
  } = context;

  const DIARIZATION_PROGRESS_THROTTLE_MS = 100;

  function runSpeakerProgram({ audioFile, diarizationStatus, preparedAudioDir = null, registerProcess }) {
    const args = buildManagedDiarizationGuidedTranscriptionArgs({
      audioPath: audioFile,
      modelRef: diarizationStatus.modelRef,
      requiredDevice: diarizationStatus.requiredDevice,
      engine: diarizationStatus.engine,
      preparedAudioDir,
    });
    let lastSentPhase = null;
    let lastSentPercent = null;
    let lastSentAt = 0;
    let pendingProgress = null;
    let progressTimer = null;

    const clearProgressTimer = () => {
      if (progressTimer) {
        clearTimeout(progressTimer);
        progressTimer = null;
      }
    };

    const flushPendingProgress = () => {
      clearProgressTimer();
      const next = pendingProgress;
      pendingProgress = null;
      if (next && isWindowVisible()) {
        lastSentPercent = next.pct;
        lastSentAt = Date.now();
        sendToRenderer('diarization-progress', next.event);
      }
    };

    return runDiarizationOnlyProcess({
      spawnProcess: (command, options) => spawnTrackedPython(command, { ...options, modelJob: true }),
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
        if (progressEvent) {
          const phase = progressEvent.phase || null;
          const pct = Number.isFinite(progressEvent.percent)
            ? Math.max(0, Math.min(100, Math.round(progressEvent.percent)))
            : null;
          const phaseChanged = phase !== lastSentPhase;
          if (phaseChanged) {
            flushPendingProgress();
            lastSentPhase = phase;
            lastSentPercent = pct;
            lastSentAt = Date.now();
            sendToRenderer('diarization-progress', progressEvent);
            return;
          }
          if (!isWindowVisible()) {
            clearProgressTimer();
            pendingProgress = null;
            return;
          }
          if (pct !== null && pct === lastSentPercent && (!pendingProgress || pendingProgress.pct === pct)) return;
          const now = Date.now();
          const elapsed = now - lastSentAt;
          if (pct === null || pct === 100 || elapsed >= DIARIZATION_PROGRESS_THROTTLE_MS) {
            clearProgressTimer();
            pendingProgress = null;
            lastSentPercent = pct;
            lastSentAt = now;
            sendToRenderer('diarization-progress', progressEvent);
          } else {
            pendingProgress = { event: progressEvent, pct };
            if (!progressTimer) {
              progressTimer = setTimeout(() => {
                progressTimer = null;
                flushPendingProgress();
              }, DIARIZATION_PROGRESS_THROTTLE_MS - elapsed);
              progressTimer.unref?.();
            }
          }
        } else if (line.trim() && isWindowVisible()) {
          sendToRenderer('transcription-progress', `${redactSensitiveText(line)}\n`);
        }
      },
    }).finally(() => {
      flushPendingProgress();
    });
  }

  async function resolveSpeakerStatus({ meetingId, epoch, speakerState }) {
    try {
      speakerState.guidedDiarizationStatus = await runWallClockComputeAction({
        timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
        label: 'Speaker Identification admission', meetingId,
        terminateProcess: terminateProcessBestEffort,
        action: (registerProcess) => (getGuidedDiarizationStatusForJob
          ? getGuidedDiarizationStatusForJob({ registerProcess })
          : resolveGuidedDiarizationStatus({ registerProcess })),
      });
      throwIfJobBlocked(meetingId, epoch);
      if (speakerState.guidedDiarizationStatus && speakerState.guidedDiarizationStatus.error) {
        speakerState.guidanceError = new Error(speakerState.guidedDiarizationStatus.error);
      }
    } catch (error) {
      throwIfJobBlocked(meetingId, epoch);
      speakerState.guidanceError = error;
    }
  }

  /** Whether the speaker program can run for this job. */
  const canFindSpeakers = ({ speakerState }) => Boolean(
    speakerState.guidedDiarizationStatus && !speakerState.guidedDiarizationStatus.error);

  /**
   * Runs the speaker program and waits for its end. `turns` is null when it failed or when nobody speaks;
   * `speakerState` says which. Only a cancel, a deleted recording and the time limit are thrown.
   */
  async function findSpeakers({
    meetingId, epoch, audioFile, preparedAudioDir, registerProcess, signal, throwIfInterrupted, speakerState,
  }) {
    let preparedAudioPath = null;
    try {
      throwIfInterrupted();
      const diarization = await (runParakeetDiarizationProcessForJob
        ? runParakeetDiarizationProcessForJob({
          audioFile, diarizationStatus: speakerState.guidedDiarizationStatus, registerProcess,
        })
        : runSpeakerProgram({
          audioFile,
          diarizationStatus: speakerState.guidedDiarizationStatus,
          preparedAudioDir,
          registerProcess,
        }));
      throwIfInterrupted();
      preparedAudioPath = resolveValidatedPreparedAudioPath(
        diarization && diarization.preparedAudioPath,
        preparedAudioDir,
      );
      if (diarization?.hasUsableWindows === false && diarization.speakerSegments?.length === 0) {
        // The speaker program worked and nobody speaks. That is a result, not a failure.
        speakerState.noSpeakersResult = diarization;
        return { turns: null, preparedAudioPath };
      }
      if (!diarization || diarization.hasUsableWindows !== true
          || !Array.isArray(diarization.speakerSegments)) {
        const error = new Error('Speaker Identification produced no usable transcription windows.');
        error.code = 'PARAKEET_GUIDED_NO_WINDOWS';
        throw error;
      }
      return { turns: diarization, preparedAudioPath };
    } catch (error) {
      if (signal?.aborted) throw error;
      throwIfJobBlocked(meetingId, epoch);
      speakerState.guidanceError = error;
      return { turns: null, preparedAudioPath };
    }
  }

  /** The reason of a failed speaker step, or '' when it has none that may be shown. */
  const describeSpeakerFailure = ({ speakerState }) => (
    summarizeDiarizationError(speakerState.guidanceError && speakerState.guidanceError.message)
    || sanitizeTranscriptionError(speakerState.guidanceError && speakerState.guidanceError.message));

  /** What is saved when nobody speaks: the shape of the guided child's result, with the text and without speakers. */
  function buildNoSpeakersResult({ turns, audioFile, childResult }) {
    return {
      status: 'completed',
      model: String(turns.modelRef || ''),
      completedAt: new Date().toISOString(),
      audioPath: audioFile,
      speakerCount: 0,
      annotationSource: String(turns.annotationSource || ''),
      device: String(turns.device || ''),
      speakerSegments: [],
      segments: childResult.segments,
    };
  }

  async function saveSpeakers({ meetingId, epoch, committed, diarizationResult, speakerState }) {
    let diarizationError = null;
    try {
      throwIfJobBlocked(meetingId, epoch);
      const persisted = await persistGuidedDiarizationArtifacts(
        committed,
        speakerState.guidedDiarizationStatus,
        diarizationResult,
      );
      speakerState.updatedMeeting = persisted && persisted.meeting || committed;
    } catch (error) {
      if (error?.code === 'TRANSCRIPTION_DELETED') throw error;
      diarizationError = summarizeDiarizationError(error.message)
        || sanitizeTranscriptionError(error.message);
    }
    return diarizationError;
  }

  async function saveSpeakerFailure({ meetingId, epoch, committed, speakerState }) {
    let diarizationError = summarizeDiarizationError(speakerState.guidanceError.message)
      || sanitizeTranscriptionError(speakerState.guidanceError.message);
    try {
      throwIfJobBlocked(meetingId, epoch);
      speakerState.updatedMeeting = await persistDiarizationFailureArtifacts(
        meetingId,
        speakerState.guidedDiarizationStatus,
        diarizationError,
      ) || committed;
    } catch (error) {
      if (error?.code === 'TRANSCRIPTION_DELETED') throw error;
      diarizationError = summarizeDiarizationError(error.message)
        || sanitizeTranscriptionError(error.message);
    }
    return diarizationError;
  }

  /** Saves what the step found beside the new transcript. Returns why there are no speakers, or null. */
  async function saveSpeakerOutcome({ meetingId, epoch, committed, audioFile, childResult, speakerState }) {
    const diarizationResult = speakerState.noSpeakersResult
      ? buildNoSpeakersResult({ turns: speakerState.noSpeakersResult, audioFile, childResult })
      : speakerState.guidedDiarizationResult;
    if (diarizationResult) {
      return saveSpeakers({ meetingId, epoch, committed, diarizationResult, speakerState });
    }
    return speakerState.guidanceError
      ? saveSpeakerFailure({ meetingId, epoch, committed, speakerState })
      : null;
  }

  return { canFindSpeakers, describeSpeakerFailure, findSpeakers, resolveSpeakerStatus, saveSpeakerOutcome };
}

module.exports = { createSpeakerState, createSpeakerStep };
