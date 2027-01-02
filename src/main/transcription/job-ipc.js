'use strict';

// Diarize, finalize, cancel, resume, queue-state and retry handlers.

const {
  buildDiarizationOutputPath,
  isSafeRecordingsJsonPath,
  parseAiBackendProgressLine,
  AI_COMPUTE_TIMEOUT_MS,
  USER_CANCELLED_TRANSCRIPTION_ERROR,
  QUEUE_JOB_STATUSES,
  QUEUE_JOB_PHASES,
  upsertQueueJob,
  markTranscriptionJobCancelled,
  isTranscriptionJobCancelled,
  clearTranscriptionJobCancelFlag,
  resolveMeetingDurationSeconds,
  isTranscriptionJobDeleted,
  getTranscriptionCancelGuardGeneration,
  shouldTerminateComputeJobsForMeeting,
} = require('../../main-process-helpers');
const { resolveTranscriptionTimeoutMs } = require('../../main-process/compute-timeout-helpers');
const crypto = require('crypto');
const {
  resolveTranscriptionRequest,
  validateStoredRequest,
} = require('../transcription-engine-resolver');
const { getDiarizationModelRef } = require('../../ai-addon-state');
const {
  canStartGuidedDiarization,
  resolveSpawnDiarizationEngine,
} = require('../../ai-addon/manifest-store');
const { ENGINE_QWEN3_ASR, QWEN3_ASR_SUPPORTED_LANGUAGES } = require('../qwen3-asr-catalog');
const { ENGINE_TINYASR, findTinyAsrLanguage } = require('../tinyasr-catalog');
const { getAdapterSpec } = require('../transcription-engine-catalog');
const { getChosenLanguage } = require('./request-resolution');
const { newerTranscriptRefusal, replacementRefusal } = require('./transcript-replacement');

/** Whether a request names a GPU. An older Qwen3-ASR request can name no device. */
function isGpuTranscriptionRequest(request) {
  if (request?.engine === ENGINE_TINYASR) return false;
  const device = request?.engine === ENGINE_QWEN3_ASR ? request.device : getAdapterSpec(request.adapterId).device;
  return Boolean(device) && device !== 'cpu';
}

function savedRequestRunsOnGpu(request) {
  const engine = String(request?.engine || '').trim().toLowerCase();
  if (engine !== 'parakeet' && engine !== ENGINE_QWEN3_ASR) return false;
  try {
    return isGpuTranscriptionRequest({ ...request, engine });
  } catch (_error) {
    // The adapter of another version is not in the catalog any more.
    return /cuda|metal/.test(String(request.adapterId || ''));
  }
}

/**
 * Parakeet v3 only keeps the chosen language as a label and detects the spoken one, but Qwen3-ASR and TinyASR
 * transcribe in the language they are told. So a Retry that moves to one of them uses the language Parakeet v3
 * detected before. Empty when there is none that the engine has. src/renderer/transcription-retry-helpers.js names
 * the same one for Qwen3-ASR.
 */
function getDetectedLanguageFor(engine, savedRequest, meeting) {
  const detected = String(meeting.detectedLanguage || '').trim().toLowerCase();
  const hasLanguage = engine === ENGINE_TINYASR ? findTinyAsrLanguage(detected) : QWEN3_ASR_SUPPORTED_LANGUAGES.includes(detected);
  return String(savedRequest?.engine || '').trim().toLowerCase() !== engine
    && meeting.languageSource === 'parakeet-v3-auto' && hasLanguage
    ? detected
    : '';
}

const CHOSEN_ENGINE_REFUSALS = new Set([
  'TRANSCRIPTION_SETUP_REQUIRED', 'TRANSCRIPTION_GPU_REQUIRED', 'PARAKEET_UNSUPPORTED_LANGUAGE', 'QWEN3_ASR_UNSUPPORTED_LANGUAGE',
  'TINYASR_UNSUPPORTED_LANGUAGE', 'TINYASR_LANGUAGE_REQUIRED',
]);

/** Only main knows a request that was kept after a failed save, so its refusal names the engine that takes the recording. */
function nameKeptEngine(error, keptRequest) {
  if (keptRequest && CHOSEN_ENGINE_REFUSALS.has(error.code)) {
    let label = keptRequest.engine === ENGINE_TINYASR ? 'TinyASR' : 'Parakeet v3';
    if (keptRequest.engine === ENGINE_QWEN3_ASR) label = `Qwen3-ASR ${keptRequest.modelId.replace('qwen3-asr-', '').toUpperCase()}`;
    error.message += ` This recording was made for ${label}. To use it, select Choose another model, then ${label}.`;
  }
  throw error;
}

function registerJobIpc(ipcMain, context) {
  const {
    path, fs, os, pythonConfig, spawnTrackedPython, enqueueAiComputeAction, getAiAddonRuntimeOptions,
    sendToRenderer, appendSpawnLogBuffer, appendSpawnJsonStdout, assertTrustedRendererSender,
    getRecordingsDir, assertSafeExistingRecordingAudioPath, assertSafeExistingSegmentsPath,
    assertSafeExistingTranscriptPath, terminateProcessBestEffort, summarizeDiarizationError,
    runWallClockComputeAction, checkAiAddonSetupStatus, throwIfPackagedSpeakrsCliMissing,
    buildManagedDiarizationArgs, buildDiarizationChildEnv, enqueueMeetingControl, transcriptionQueueState,
    inFlightJobsByMeetingId, publishTranscriptionQueueState, getTranscriptionQueueStatePayload, bumpJobEpoch,
    terminateActiveTranscriptionComputeJobs, awaitInFlightJobSettlement, admitMeetingTranscriptionJob,
    lookupMeetingById, updateMeetingTranscriptionStatus, requireDiarizationComputeAdmission,
    transcriptionTargetOptions, qwen3AsrTargetOptions, newWorkTargetOptions,
    resolveReplacementParakeetRequest, snapshotTranscriptionRequest, stageTranscriptionRequestForAttempt,
    choiceSelection, getKeptRequest, finalizeRecordingTranscription, trackLibraryChange, resumePendingTranscriptions, listMeetings,
    isWindowVisible = () => true,
  } = context;

  /** The length the library has for an audio file; 0 when it does not know it. */
  async function lookupRecordingSeconds(audioPath) {
    try {
      const meeting = (await listMeetings()).find((item) => item?.audioPath && path.resolve(item.audioPath) === path.resolve(audioPath));
      return resolveMeetingDurationSeconds(meeting);
    } catch (_error) {
      return 0;
    }
  }

  /**
   * The request of a Retry whose engine the renderer names. The renderer leaves the language out, because
   * main has the one that is saved with the recording. The saved request is only replaced when this one is staged.
   * `allowCpu` says that the user chose another engine and was told that it runs on the CPU. With `isNewChoice` the
   * person chose the language and the model for this recording, so nothing that is known about it takes their place.
   */
  async function resolveChosenRetryRequest(selection, savedRequest, meeting, { allowCpu = false, isNewChoice = false } = {}) {
    const engine = String(selection.engine || '').trim().toLowerCase();
    const isQwen3 = engine === ENGINE_QWEN3_ASR;
    const targetOpts = isQwen3 ? await qwen3AsrTargetOptions() : newWorkTargetOptions();
    const resolved = resolveTranscriptionRequest({
      ...selection,
      // A language that is named with TinyASR is what the person just chose for this recording.
      language: (isNewChoice && selection.language) || (engine === ENGINE_TINYASR && selection.language)
        || ((isQwen3 || engine === ENGINE_TINYASR) && getDetectedLanguageFor(engine, savedRequest, meeting))
        || selection.language || getChosenLanguage(meeting, savedRequest),
    }, targetOpts);
    if (!resolved.ok) {
      throw Object.assign(new Error(resolved.message), { code: resolved.code });
    }
    const isOtherEngine = String(savedRequest?.engine || '').trim().toLowerCase() !== resolved.request.engine;
    // TinyASR only has the processor, so whoever chooses it is not asked about the graphics card.
    if (engine !== ENGINE_TINYASR && savedRequestRunsOnGpu(savedRequest)
      && !isGpuTranscriptionRequest(resolved.request) && !(allowCpu && (isOtherEngine || isNewChoice))) {
      throw Object.assign(
        new Error('This recording was saved to use a graphics card (GPU), while the chosen transcription setup runs on your processor (CPU).'),
        { code: 'TRANSCRIPTION_GPU_REQUIRED' },
      );
    }
    return { ...resolved.request };
  }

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

    const resolvedOutputPath = buildDiarizationOutputPath({ audioPath: resolvedAudioPath });
    if (!isSafeRecordingsJsonPath({ filePath: resolvedOutputPath, recordingsDir: getRecordingsDir() })) {
      throw new Error('Speaker labels output must be a JSON file in the recordings directory.');
    }
    if (!segmentsJsonPath && !Array.isArray(segments)) {
      throw new Error('diarize-transcript requires transcript segments');
    }
    const timeoutMs = resolveTranscriptionTimeoutMs(
      AI_COMPUTE_TIMEOUT_MS.diarization, await lookupRecordingSeconds(resolvedAudioPath));

    let tempDir = null;
    try {
      let resolvedSegmentsJsonPath;
      if (segmentsJsonPath) {
        resolvedSegmentsJsonPath = assertSafeExistingSegmentsPath(segmentsJsonPath);
      } else {
        tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'avanevis-diarization-segments-'));
        resolvedSegmentsJsonPath = path.join(tempDir, 'segments.json');
        await fs.promises.writeFile(resolvedSegmentsJsonPath, JSON.stringify({ segments }, null, 2), 'utf8');
      }
      return await enqueueAiComputeAction(() => runWallClockComputeAction({
        timeoutMs,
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
              modelJob: true,
            });
            registerProcess(python);

            let output = '';
            let errorOutput = '';
            const stdoutOverflow = { overflowed: false };

            python.stdout.on('data', (data) => {
              output = appendSpawnJsonStdout(output, data, stdoutOverflow);
            });

            let lastDiarizationPhase = null;
            let lastDiarizationPercent = null;
            let lastDiarizationSentAt = 0;
            let pendingDiarizationProgress = null;
            let diarizationProgressTimer = null;
            let stderrBuffer = '';

            const clearDiarizationProgressTimer = () => {
              if (diarizationProgressTimer) {
                clearTimeout(diarizationProgressTimer);
                diarizationProgressTimer = null;
              }
            };

            const flushPendingDiarizationProgress = () => {
              clearDiarizationProgressTimer();
              const next = pendingDiarizationProgress;
              pendingDiarizationProgress = null;
              if (next && isWindowVisible()) {
                lastDiarizationPercent = next.pct;
                lastDiarizationSentAt = Date.now();
                sendToRenderer('diarization-progress', next.event);
              }
            };

            const handleDiarizationStderrLine = (line) => {
              const progressEvent = parseAiBackendProgressLine(line, 'diarization');
              if (!progressEvent) return;
              const phase = progressEvent.phase || null;
              const pct = Number.isFinite(progressEvent.percent)
                ? Math.max(0, Math.min(100, Math.round(progressEvent.percent)))
                : null;
              if (phase !== lastDiarizationPhase) {
                flushPendingDiarizationProgress();
                lastDiarizationPhase = phase;
                lastDiarizationPercent = pct;
                lastDiarizationSentAt = Date.now();
                sendToRenderer('diarization-progress', progressEvent);
                return;
              }
              if (!isWindowVisible()) {
                clearDiarizationProgressTimer();
                pendingDiarizationProgress = null;
                return;
              }
              if (pct !== null && pct === lastDiarizationPercent && (!pendingDiarizationProgress || pendingDiarizationProgress.pct === pct)) {
                return;
              }
              const now = Date.now();
              const elapsed = now - lastDiarizationSentAt;
              if (pct === null || pct === 100 || elapsed >= 100) {
                clearDiarizationProgressTimer();
                pendingDiarizationProgress = null;
                lastDiarizationPercent = pct;
                lastDiarizationSentAt = now;
                sendToRenderer('diarization-progress', progressEvent);
              } else {
                pendingDiarizationProgress = { event: progressEvent, pct };
                if (!diarizationProgressTimer) {
                  diarizationProgressTimer = setTimeout(() => {
                    diarizationProgressTimer = null;
                    flushPendingDiarizationProgress();
                  }, 100 - elapsed);
                  diarizationProgressTimer.unref?.();
                }
              }
            };

            python.stderr.on('data', (data) => {
              const stderrChunk = data.toString();
              errorOutput = appendSpawnLogBuffer(errorOutput, stderrChunk);
              stderrBuffer += stderrChunk;
              const lines = stderrBuffer.split(/\r?\n/);
              stderrBuffer = lines.pop() || '';
              for (const line of lines) {
                handleDiarizationStderrLine(line);
              }
            });

            python.on('close', (code) => {
              if (stderrBuffer.trim()) {
                handleDiarizationStderrLine(stderrBuffer);
                stderrBuffer = '';
              }
              flushPendingDiarizationProgress();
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
              clearDiarizationProgressTimer();
              pendingDiarizationProgress = null;
              reject(error);
            });
          });
        },
      }));
    } finally {
      // It holds transcript text. A process that was just stopped can keep the file for a moment.
      if (tempDir) {
        await fs.promises.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
      }
    }
  });

  ipcMain.handle('finalize-recording-transcription', async (event, options = {}) => {
    assertTrustedRendererSender(event);
    return trackLibraryChange(finalizeRecordingTranscription(options || {}));
  });

  ipcMain.handle('cancel-pending-transcription', async (event, options = {}) => {
    assertTrustedRendererSender(event);
    const meetingId = String((options && options.meetingId) || '').trim();
    if (!meetingId) {
      throw new Error('cancel-pending-transcription requires a meetingId');
    }

    return enqueueMeetingControl(meetingId, async () => {
      let hasInflight = inFlightJobsByMeetingId.has(meetingId);
      let cancelGeneration = getTranscriptionCancelGuardGeneration(
        transcriptionQueueState,
        meetingId,
      );

      // The row of an ended job stays in the list, so only a job in flight can still be cancelled.
      if (!hasInflight) {
        // Reserve cancellation BEFORE lookup so concurrent Resume/Retry cannot
        // admit cleanly during the await, then write completed over failed.
        cancelGeneration = markTranscriptionJobCancelled(transcriptionQueueState, meetingId);
        bumpJobEpoch(meetingId);
        try {
          const meeting = await lookupMeetingById(meetingId);
          hasInflight = inFlightJobsByMeetingId.has(meetingId);
          if (!hasInflight) {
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
          if (!hasInflight) {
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

      const job = transcriptionQueueState.jobsByMeetingId.get(meetingId);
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

      const meeting = await lookupMeetingById(meetingId, { withReplacement: true });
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

      // After a failed save, History has no request and the one kept for the recording is used.
      const keptRequest = meeting.transcriptionRequest ? null : getKeptRequest(meeting);
      const savedRequest = meeting.transcriptionRequest || keptRequest;
      const selection = choiceSelection(options.transcriptionSelection);
      const isNewChoice = options.isNewChoice === true;
      if (isNewChoice && !(selection?.engine && selection.language)) {
        throw Object.assign(new Error('Choose a language and a model.'), { code: 'TRANSCRIPTION_CHOICE_INCOMPLETE' });
      }
      // A device without an engine only says how Parakeet v3 runs when nothing usable is saved with the recording.
      const parakeetChoice = selection && !selection.engine && (selection.adapterId || selection.device) ? selection : null;
      let explicitSelection = parakeetChoice ? null : selection;
      let requireReadyEngine = Boolean(explicitSelection);
      // The renderer cannot see a kept request, so naming its engine does not replace it. Another Qwen3-ASR
      // model does, with the vocabulary and the device that were chosen for the recording.
      if (isNewChoice) {
        // What the person chose in the Retranscribe window stands as it is.
      } else if (keptRequest?.engine === ENGINE_TINYASR && explicitSelection?.engine === ENGINE_TINYASR) {
        // Another language is another request. The same one, or none, is the request that was kept.
        const { language } = explicitSelection;
        if (!language || language === keptRequest.language) explicitSelection = null;
      } else if (keptRequest && explicitSelection?.engine === keptRequest.engine) {
        const { modelId } = explicitSelection;
        explicitSelection = keptRequest.engine === ENGINE_QWEN3_ASR && modelId && modelId !== keptRequest.modelId
          ? { engine: ENGINE_QWEN3_ASR, modelId, device: keptRequest.device, contextTerms: keptRequest.contextTerms }
          : null;
      }
      let nextRequest;
      if (explicitSelection) {
        nextRequest = await resolveChosenRetryRequest(explicitSelection, savedRequest, meeting, {
          allowCpu: options.transcriptionSelection.allowCpu === true, isNewChoice,
        })
          .catch((error) => nameKeptEngine(error, isNewChoice ? null : keptRequest));
      } else {
        // Reuse an exact current Parakeet or Qwen3-ASR request when still valid. If a saved
        // Parakeet revision/lock was superseded (e.g. v2 -> v3 or future CUDA lock
        // refresh), refresh it against the same adapter when available without
        // silently substituting CPU for an explicit GPU recording. A recording
        // last transcribed by Whisper (or with no saved request) moves to Parakeet v3.
        const savedEngine = savedRequest
          ? String(savedRequest.engine || '').trim().toLowerCase()
          : '';
        if (savedEngine === ENGINE_QWEN3_ASR) {
          const qwenTargetOpts = await qwen3AsrTargetOptions();
          const stored = validateStoredRequest(savedRequest, qwenTargetOpts);
          if (stored.ok) {
            nextRequest = { ...stored.request };
          } else {
            const savedLang = (savedRequest && savedRequest.language)
              || meeting.language || '';
            const savedModelId = savedRequest && savedRequest.modelId;
            const savedDevice = savedRequest && savedRequest.device;
            const savedContextTerms = savedRequest && savedRequest.contextTerms;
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
        } else if (savedEngine === ENGINE_TINYASR) {
          const options = transcriptionTargetOptions();
          const stored = validateStoredRequest(savedRequest, options);
          const usable = stored.ok ? stored : resolveTranscriptionRequest({ engine: ENGINE_TINYASR, language: savedRequest.language }, options);
          if (!usable.ok) {
            throw Object.assign(new Error(usable.message), { code: usable.code });
          }
          nextRequest = { ...usable.request };
          // The page does not know its models, so what is missing is said before anything changes.
          requireReadyEngine = true;
        } else if (savedEngine === 'parakeet') {
          const stored = validateStoredRequest(savedRequest, transcriptionTargetOptions());
          if (stored.ok) {
            nextRequest = { ...stored.request };
          } else {
            const savedLang = (savedRequest && savedRequest.language)
              || meeting.language || '';
            const savedAdapterId = savedRequest && savedRequest.adapterId;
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
            ...resolveReplacementParakeetRequest(getChosenLanguage(meeting, savedRequest), parakeetChoice),
          };
          requireReadyEngine = Boolean(parakeetChoice);
        }
      }
      nextRequest.attemptId = crypto.randomUUID();
      nextRequest = snapshotTranscriptionRequest(nextRequest);
      // Saving the request marks the recording as waiting, so everything that can refuse comes first.
      if (isTranscriptionJobCancelled(transcriptionQueueState, meetingId)) {
        const error = new Error(USER_CANCELLED_TRANSCRIPTION_ERROR);
        error.code = 'TRANSCRIPTION_CANCELLED';
        throw error;
      }
      assertSafeExistingRecordingAudioPath(meeting.audioPath);
      // Python says `textMissing` only for a file that is certainly gone from the recordings folder. Then the user is
      // asked. Any other file that is not found is refused here.
      if (meeting.transcriptReplacement?.textMissing !== true) assertSafeExistingTranscriptPath(meeting.transcriptPath);
      const refusal = newerTranscriptRefusal(meeting, options) || replacementRefusal(meeting, options.replacementStamp);
      if (refusal) return { reply: refusal };
      await stageTranscriptionRequestForAttempt(meetingId, nextRequest, { requireReadyEngine })
        .catch((error) => nameKeptEngine(error, isNewChoice ? null : keptRequest));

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

      const jobPromise = admitMeetingTranscriptionJob({
        meetingId,
        language: nextRequest.language,
        modelSize: nextRequest.modelId,
        request: nextRequest,
        title: meeting.title || '',
        durationSeconds: resolveMeetingDurationSeconds(meeting),
        jobLabel: 'Transcription retry',
        replacementStamp: meeting.transcriptReplacement?.stamp,
        isPartAccepted: options.isPartAccepted === true,
      });
      return { reply: jobPromise };
    });
    return admission.reply;
  });
}

module.exports = { registerJobIpc };
