'use strict';

// Transcription requests: resolution, staging, finalize after a recording and resume after a start.

const path = require('path');
const {
  isSafeRecordingsMarkdownPath,
  QUEUE_JOB_STATUSES,
  isTranscriptionJobCancelled,
  resolveMeetingDurationSeconds,
  isTranscriptionJobDeleted,
  getTranscriptionCancelGuardGeneration,
  getTranscriptionDeleteGuardGeneration,
} = require('../../main-process-helpers');
const crypto = require('crypto');
const {
  isSupportedParakeetLanguage,
  resolveParakeetReplacementRequest,
  resolveTranscriptionRequest,
  validateStoredRequest,
} = require('../transcription-engine-resolver');
const { getLanguageName, normalizeLanguageCode } = require('../../renderer/language-model-helpers');
const { normalizeTagStrict } = require('../../renderer/tag-helpers');
const { NVIDIA_NOT_READY_MESSAGE } = require('../../renderer/transcription-engine-helpers');
const { AUDIO_ONLY_TRANSCRIPTION_ERROR } = require('../../main-process/transcription-placeholder');
const { writeTranscriptNote } = require('../transcript-note');
const { ENGINE_QWEN3_ASR } = require('../qwen3-asr-catalog');
const { ENGINE_TINYASR } = require('../tinyasr-catalog');
const { inspectReplacementForResume } = require('./transcript-replacement');

/**
 * The language for a new request of a recording: the one chosen with `request`, otherwise the recording's own.
 * A scan writes 'en' for a file it knows nothing about, with the model 'unknown'. That is a guess, so it becomes
 * Auto-detect. src/renderer/transcription-retry-helpers.js reads it the same way.
 */
function getChosenLanguage(meeting, request) {
  return request?.language || (meeting.model === 'unknown' ? 'auto' : meeting.language) || '';
}

const UNREADABLE_REQUEST_MESSAGE = 'Another version of AvaNevis saved how to transcribe this recording. Open the recording in Library to retry.';

/** `refusal` marks a sentence that is written for the person: an import shows it as it is. */
function createSetupRefusal(message, code) {
  return Object.assign(new Error(message), { code, refusal: true });
}

function createRequestResolution(context) {
  const {
    app, fs, os, getCachedCudaStatus, getRecordingsDir, assertSafeExistingRecordingAudioPath,
    buildTranscriptionPlaceholderMarkdown, addMeetingToHistory, stageTranscriptionRequest,
    excludeIncompleteTranscription, getParakeetStatusForImport, consumeCapturedTranscriptionRequest,
    consumeCapturedAudioOnly, isCapturedAudioOnly, listMeetings, getMeetingMeta = null, isQuitCommitted, resourcesPath,
    distributionMode, isStoreDistributionMode, transcriptionQueueState, inFlightJobsByMeetingId,
    enqueueMeetingControl, admitMeetingTranscriptionJob, createQwen3AsrStoreDisabledError,
    transcriptionTargetOptions, getQwen3AsrEngineStatus, newWorkTargetOptions, qwen3AsrTargetOptions,
    lookupMeetingById, publishTranscriptionQueueState, getTinyAsrEngineStatus,
  } = context;

  function createRetiredWhisperError() {
    const error = new Error('Whisper has been replaced by Parakeet v3 for new transcriptions. Existing Whisper transcripts stay readable.');
    error.code = 'WHISPER_RETIRED';
    return error;
  }

  /** `choice` is the adapter or device chosen in Settings. Without one, the default for this device is used. */
  function resolveReplacementParakeetRequest(language, choice = null) {
    const resolved = choice
      ? resolveTranscriptionRequest({ engine: 'parakeet', language, adapterId: choice.adapterId, device: choice.device }, newWorkTargetOptions())
      : resolveParakeetReplacementRequest({ language }, newWorkTargetOptions());
    if (!resolved.ok) {
      const error = new Error(resolved.message);
      error.code = resolved.code;
      throw error;
    }
    return resolved.request;
  }

  function requestModelLabel(request) {
    if (request && ['parakeet', ENGINE_QWEN3_ASR, ENGINE_TINYASR].includes(request.engine)) {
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

  /**
   * Refuses a request whose engine is not set up on this device. It reads the status only: nothing is
   * downloaded, and no other engine or device takes over.
   */
  async function assertRequestEngineReady(request, setupCode) {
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
        throw createSetupRefusal('Set up Qwen3-ASR in Settings > Transcription first.', setupCode);
      }
      return;
    }
    if (request.engine === ENGINE_TINYASR) {
      const status = await getTinyAsrEngineStatus({ includeStorage: false });
      const model = status.models.find((entry) => entry.id === request.modelId);
      if (!status.supported) {
        throw createSetupRefusal(status.message, status.code);
      }
      if (!model.ready) {
        const step = model.needsRepair ? 'Repair' : 'Set up';
        throw createSetupRefusal(`${step} ${model.displayName} in Settings > Transcription first.`, setupCode);
      }
      return;
    }
    if (request.engine !== 'parakeet') {
      throw createRetiredWhisperError();
    }
    const status = await getParakeetStatusForImport({
      ...parakeetTargetOptions({ adapterId: request.adapterId }),
      includeStorage: false,
    });
    if (status.status !== 'ready') {
      // A request for the graphics card never moves to the processor: the person chooses that.
      const message = (status.device || request.device) === 'cuda'
        ? NVIDIA_NOT_READY_MESSAGE
        : 'Set up Parakeet v3 in Settings > Transcription first.';
      throw createSetupRefusal(message, setupCode);
    }
  }

  /** Saves the request of an attempt. With `requireReadyEngine` an engine that is not set up is refused first. */
  async function stageTranscriptionRequestForAttempt(meetingId, request, { requireReadyEngine = false } = {}) {
    if (typeof stageTranscriptionRequest !== 'function') {
      const error = new Error('Transcription request was not saved.');
      error.code = 'PENDING_MEETING_PERSIST_FAILED';
      throw error;
    }
    if (requireReadyEngine) {
      await assertRequestEngineReady(request, 'TRANSCRIPTION_SETUP_REQUIRED');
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

  // File names of recordings whose save is running or done. A scan can add such a recording a second time.
  const savingOrSaved = new Set();
  // Meeting id -> audio path before the save, for a recording that History took without its request.
  const unsavedRequestAudioPaths = new Map();

  function isLeftAsItIs(audioPath) {
    return savingOrSaved.has(path.basename(audioPath)) || isCapturedAudioOnly(audioPath) === true;
  }

  /**
   * The request that the user chose for a recording whose save failed, while History has none for it.
   * Null for a recording that is transcribed, audio only or being saved.
   */
  function getKeptRequest(meeting) {
    // A scan stores engine "unknown" when it finds the transcript file that a failed save left.
    const isTranscribed = meeting?.transcriptionStatus === 'completed'
      && meeting.transcriptionResult?.engine !== 'unknown';
    if (!meeting?.audioPath || meeting.transcriptionRequest || isTranscribed
      || typeof consumeCapturedTranscriptionRequest !== 'function') {
      return null;
    }
    const audioPath = unsavedRequestAudioPaths.get(String(meeting.id)) || meeting.audioPath;
    if (isLeftAsItIs(audioPath)) {
      return null;
    }
    return consumeCapturedTranscriptionRequest(audioPath) || null;
  }

  function isWaitingForTranscription(meeting) {
    const status = String(meeting?.transcriptionStatus || '');
    if (status === 'pending' && !meeting.transcriptionRequest && meeting.audioPath) {
      return !isLeftAsItIs(meeting.audioPath);
    }
    return status === 'pending' || (status === 'completed' && Boolean(getKeptRequest(meeting)));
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
    await assertRequestEngineReady(request, 'IMPORT_SETUP_REQUIRED');
    return request;
  }

  async function finalizeRecordingTranscription(options = {}) {
    const fileName = path.basename(String(options.audioPath || ''));
    savingOrSaved.add(fileName);
    let saved = false;
    try {
      const result = await saveAndQueueRecording(options);
      saved = result.code !== 'PENDING_MEETING_PERSIST_FAILED' && result.code !== 'ENOSPC';
      return result;
    } finally {
      if (!saved) savingOrSaved.delete(fileName);
    }
  }

  async function saveAndQueueRecording({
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

    let savedMeeting;
    try {
      await writeTranscriptNote(fs, transcriptPath, placeholderMarkdown);
      savedMeeting = await addMeetingToHistory({
        audioPath: resolvedAudioPath,
        transcriptPath,
        duration: Number(duration) || 0,
        // The recorder and the import count it in the finished sound. Python leaves the mark out for 0.
        durationMeasured: true,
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
        unsavedRequestAudioPaths.set(String(savedMeeting.id), audioPath);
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

  /**
   * Whether a new Parakeet v3 request could only fail while another engine is installed. It reads the status only.
   * When a status cannot be read, the resume goes on as if Parakeet v3 were there.
   */
  async function isOnlyOtherEngineInstalled(parakeetRequest) {
    const isInstalled = (status) => Boolean(status?.supported) && ['ready', 'repair-required'].includes(status.status);
    try {
      const parakeet = await getParakeetStatusForImport({
        ...parakeetTargetOptions({ adapterId: parakeetRequest.adapterId }),
        includeStorage: false,
      });
      if (parakeet?.status !== 'not-installed' && parakeet?.status !== 'unsupported') return false;
      return isInstalled(await getTinyAsrEngineStatus({ includeStorage: false }))
        || isInstalled(await getQwen3AsrEngineStatus({ includeStorage: false, verifyChecksums: false }));
    } catch (_error) {
      return false;
    }
  }

  /**
   * The request for a waiting recording that has none, or null when the person has to say what transcribes it: only the
   * page knows the choices of languages. Parakeet v3 takes it as before when it has the language. A code that no
   * engine has is refused.
   */
  async function createResumeRequest(meeting) {
    const language = normalizeLanguageCode(getChosenLanguage(meeting, meeting.transcriptionRequest));
    if (!isSupportedParakeetLanguage(language) && getLanguageName(language)) return null;
    const request = { ...resolveReplacementParakeetRequest(language) };
    return await isOnlyOtherEngineInstalled(request) ? null : request;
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
      && isWaitingForTranscription(meeting)
    ));

    const enqueued = [];
    const skipped = [];
    for (const listed of pending) {
      if (isQuitCommitted()) {
        break;
      }
      const meetingId = String(listed.id);
      if (inFlightJobsByMeetingId.has(meetingId)) {
        continue;
      }
      if (isTranscriptionJobDeleted(transcriptionQueueState, meetingId)
        || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)) {
        continue;
      }
      if (listed.transcriptionResumeExcluded === true) {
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

          // A job can have saved this recording while the loop was busy with the ones before it.
          const meeting = typeof getMeetingMeta === 'function'
            ? await getMeetingMeta(meetingId)
            : (await listMeetings()).find((item) => String(item?.id) === meetingId);
          if (!isWaitingForTranscription(meeting)) {
            return null;
          }
          const resumeReplacement = await inspectReplacementForResume(meeting, { lookupMeetingById });
          const isUnreadable = meeting.transcriptionRequestUnreadable === true;
          if (resumeReplacement.waitsForUser || isUnreadable) {
            transcriptionQueueState.waitingForUser.add(meetingId);
            publishTranscriptionQueueState();
            return { waitsForUser: true, error: isUnreadable ? UNREADABLE_REQUEST_MESSAGE : resumeReplacement.message };
          }

          // Resume uses a persisted Parakeet, Qwen3-ASR or TinyASR request exactly, and after a failed save
          // the one that was kept. A pending Whisper request or an older row without one gets a durable
          // Parakeet request (H-1), or stays as it is until the user transcribes it.
          const storedEngine = meeting.transcriptionRequest
            ? String(meeting.transcriptionRequest.engine || '').trim().toLowerCase()
            : '';
          const storedRequest = ['parakeet', ENGINE_QWEN3_ASR, ENGINE_TINYASR].includes(storedEngine)
            ? await canonicalStoredRequest(meeting)
            : null;
          const chosenRequest = storedRequest || getKeptRequest(meeting);
          let request = chosenRequest ? { ...chosenRequest } : null;
          let needsStage = !storedRequest;
          if (!request) {
            request = await createResumeRequest(meeting);
            if (!request) return { waitsForUser: true };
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
            ...(resumeReplacement.replacementStamp ? { replacementStamp: resumeReplacement.replacementStamp } : {}),
          });
          return { jobPromise };
        });
        if (!admission) continue;
        if (admission.waitsForUser) {
          skipped.push({
            meetingId,
            code: 'TRANSCRIPTION_WAITS_FOR_USER',
            error: admission.error || 'Open it in Library to transcribe it.',
          });
          continue;
        }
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
          || admitError.code === 'TINYASR_SELECTION_UNAVAILABLE'
          || admitError.code === 'TINYASR_UNSUPPORTED_LANGUAGE'
          || admitError.code === 'TINYASR_LANGUAGE_REQUIRED'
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

  return {
    createRetiredWhisperError, resolveReplacementParakeetRequest, snapshotTranscriptionRequest,
    requestsHaveSameIdentity, stageTranscriptionRequestForAttempt, choiceSelection, getKeptRequest, validateImportSelection,
    finalizeRecordingTranscription, resumePendingTranscriptions, parakeetTargetOptions,
  };
}

module.exports = { createRequestResolution, getChosenLanguage };
