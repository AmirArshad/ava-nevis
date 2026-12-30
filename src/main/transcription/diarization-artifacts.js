'use strict';

// Speaker identification availability and status, and the speaker and captions sidecar files.

const {
  isSafeRecordingsJsonPath,
  buildSpeakerSidecarPayload,
  buildGuidedDiarizationAiMetadata,
} = require('../../main-process-helpers');
const {
  CAPTIONS_SCHEMA_VERSION,
  normalizeSubtitleCues,
} = require('../../renderer/subtitle-export-helpers');
const { getDiarizationAvailability, getDiarizationModelRef } = require('../../ai-addon-state');
const {
  canStartGuidedDiarization,
  resolveSpawnDiarizationEngine,
  assertSpeakrsOnlyEngine,
} = require('../../ai-addon/manifest-store');
const { ENGINE_QWEN3_ASR } = require('../qwen3-asr-catalog');
const { ENGINE_TINYASR } = require('../tinyasr-catalog');
const { hashTranscriptTextLF } = require('../transcript-hashes');

function createDiarizationArtifacts(context) {
  const {
    path, fs, getCachedCudaStatus, resolveSummaryCudaStatus, getAiAddonRuntimeOptions, sendToRenderer,
    getRecordingsDir, updateMeetingAiMetadata, checkAiAddonSetupStatus, distributionMode,
    isStoreDistributionMode, throwIfPackagedSpeakrsCliMissing, updateMeetingAiMetadataBounded,
  } = context;

  async function resolveDiarizationAvailability({ registerProcess } = {}) {
    let cudaStatus = null;
    let summaryCudaStatus;
    if (process.platform === 'linux') {
      // Linux Speaker ID is driver-only since H-7: the live nvidia-smi reading
      // decides admission. The managed CUDA 12 tree is never consulted.
      if (typeof resolveSummaryCudaStatus === 'function') {
        summaryCudaStatus = await resolveSummaryCudaStatus({ registerProcess });
      } else {
        const error = new Error('Linux Speaker Identification requires the live NVIDIA GPU check.');
        error.code = 'LINUX_CUDA_RESOLVER_UNAVAILABLE';
        throw error;
      }
    } else if (process.platform === 'win32' && isStoreDistributionMode() && typeof getCachedCudaStatus === 'function') {
      cudaStatus = getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus();
    }
    return {
      availability: getDiarizationAvailability(process.platform, process.arch, { cudaStatus, summaryCudaStatus, distributionMode }),
      // Linux keeps the cached legacy cudaStatus (Summaries continuity) and
      // overrides only the driver reading; other platforms keep their override.
      statusOptions: process.platform === 'linux' ? { summaryCudaStatus } : { cudaStatus },
    };
  }

  /**
   * True only when the user actually opted into speaker identification and the
   * install is expected to work. `notConfigured` / `downloading` / `validating`
   * are ordinary opt-out states, NOT failures: `packCache.reason` and
   * `runtimeCache.reason` are non-null whenever the artifacts are simply absent
   * (see `checkSpeakrsModelCache` / `checkSpeakrsRuntimeCache` in
   * `src/ai-addon/speakrs-runtime.js`). Treating those reasons as failures makes
   * every meeting on every platform carry durable `ai.diarization` error
   * metadata for a feature the user never enabled.
   */
  function isDiarizationFailureExpectedToRun(diarizationStatus) {
    if (!diarizationStatus) {
      return false;
    }
    return diarizationStatus.status === 'error' || diarizationStatus.setupComplete === true;
  }

  /**
   * Mirrors the cache gating in `requireDiarizationComputeAdmission`: a `reason`
   * is only meaningful when the matching cache is actually invalid.
   */
  function resolveSpeakrsFailureReason(engine, diarizationStatus) {
    if (engine !== 'speakrs' || !isDiarizationFailureExpectedToRun(diarizationStatus)) {
      return null;
    }
    return diarizationStatus.error
      || (diarizationStatus.runtimeCache?.valid !== true ? diarizationStatus.runtimeCache?.reason : null)
      || (diarizationStatus.packCache?.valid !== true ? diarizationStatus.packCache?.reason : null)
      || null;
  }

  async function resolveGuidedDiarizationStatus({ registerProcess } = {}) {
    let diarizationAvailability = null;
    let diarizationStatus = null;
    let engine = null;
    let catalogModelRef = null;
    try {
      const preliminaryStatus = await checkAiAddonSetupStatus(getAiAddonRuntimeOptions({
        computeAdmission: false,
        cudaStatus: typeof getCachedCudaStatus === 'function'
          ? getCachedCudaStatus({ allowStale: true })
          : null,
      }));
      const preliminaryDiarization = preliminaryStatus && preliminaryStatus.features
        && preliminaryStatus.features.diarization;
      if (
        !canStartGuidedDiarization({
          status: preliminaryDiarization && preliminaryDiarization.status,
          setupComplete: preliminaryDiarization && preliminaryDiarization.setupComplete,
          engine: preliminaryDiarization && preliminaryDiarization.engine,
          modelRef: preliminaryDiarization ? getDiarizationModelRef(preliminaryDiarization.modelId) : null,
        })
        && !isDiarizationFailureExpectedToRun(preliminaryDiarization)
      ) {
        return null;
      }

      const availabilityResult = await resolveDiarizationAvailability({ registerProcess });
      diarizationAvailability = availabilityResult.availability;
      const statusOptions = availabilityResult.statusOptions;
      if (!diarizationAvailability.supported || !diarizationAvailability.runtimeDevice) {
        return null;
      }
      const needsComputeAdmission = Boolean(
        preliminaryDiarization
        && (
          preliminaryDiarization.setupComplete === true
          || canStartGuidedDiarization({
            status: preliminaryDiarization.status,
            setupComplete: preliminaryDiarization.setupComplete,
            engine: preliminaryDiarization.engine,
            modelRef: getDiarizationModelRef(preliminaryDiarization.modelId),
          })
        )
      );
      const aiStatus = needsComputeAdmission
        ? await checkAiAddonSetupStatus(getAiAddonRuntimeOptions({
          computeAdmission: true,
          ...statusOptions,
        }))
        : preliminaryStatus;
      diarizationStatus = aiStatus && aiStatus.features && aiStatus.features.diarization;
      catalogModelRef = diarizationStatus ? getDiarizationModelRef(diarizationStatus.modelId) : null;
      engine = resolveSpawnDiarizationEngine(diarizationStatus && diarizationStatus.engine);
      assertSpeakrsOnlyEngine(engine);
      if (canStartGuidedDiarization({
        status: diarizationStatus && diarizationStatus.status,
        setupComplete: diarizationStatus && diarizationStatus.setupComplete,
        engine: diarizationStatus && diarizationStatus.engine,
      })) {
        return {
          engine: engine || 'speakrs',
          modelId: diarizationStatus.modelId,
          modelRef: catalogModelRef || diarizationStatus.modelId || null,
          requiredDevice: diarizationAvailability.runtimeDevice,
        };
      }
      const speakrsFailure = resolveSpeakrsFailureReason(engine, diarizationStatus);
      if (speakrsFailure) {
        sendToRenderer(
          'transcription-progress',
          `Speaker Identification is unavailable; continuing with normal transcription. ${speakrsFailure}\n`,
        );
        return {
          engine,
          modelId: diarizationStatus.modelId,
          modelRef: catalogModelRef || diarizationStatus.modelId || null,
          requiredDevice: diarizationAvailability.runtimeDevice,
          error: speakrsFailure,
        };
      }
    } catch (error) {
      if (error && error.code === 'UNKNOWN_DIARIZATION_ENGINE') {
        return null;
      }
      sendToRenderer(
        'transcription-progress',
        `Speaker Identification status unavailable; continuing with normal transcription. ${error.message}\n`,
      );
      // Only surface a durable failure when the user actually configured the
      // feature. If the status probe itself threw we cannot tell, so degrade
      // silently rather than inventing an error for an opt-out user.
      if (diarizationAvailability && diarizationAvailability.runtimeDevice && isDiarizationFailureExpectedToRun(diarizationStatus)) {
        return {
          engine,
          modelId: diarizationStatus && diarizationStatus.modelId || null,
          modelRef: catalogModelRef || diarizationStatus && diarizationStatus.modelId || null,
          requiredDevice: diarizationAvailability.runtimeDevice,
          error: error.message,
        };
      }
    }
    return null;
  }

  async function requireDiarizationComputeAdmission(expectedEngine, { registerProcess } = {}) {
    const { availability, statusOptions } = await resolveDiarizationAvailability({ registerProcess });
    if (!availability.supported || !availability.runtimeDevice) {
      throw new Error(availability.reason || 'Speaker Identification is not supported on this platform.');
    }
    const aiStatus = await checkAiAddonSetupStatus(getAiAddonRuntimeOptions({
      computeAdmission: true,
      ...statusOptions,
    }));
    const diarizationStatus = aiStatus && aiStatus.features && aiStatus.features.diarization;
    const catalogModelRef = diarizationStatus ? getDiarizationModelRef(diarizationStatus.modelId) : null;
    const engine = resolveSpawnDiarizationEngine(diarizationStatus && diarizationStatus.engine);
    assertSpeakrsOnlyEngine(engine);
    const speakrsRuntimeError = expectedEngine === 'speakrs' && diarizationStatus?.runtimeCache?.valid !== true
      ? diarizationStatus?.runtimeCache?.reason || 'Speakrs runtime integrity validation failed.'
      : null;
    if (speakrsRuntimeError || (expectedEngine && engine !== expectedEngine) || !canStartGuidedDiarization({
      status: diarizationStatus && diarizationStatus.status,
      setupComplete: diarizationStatus && diarizationStatus.setupComplete,
      engine: diarizationStatus && diarizationStatus.engine,
    })) {
      throw new Error(
        speakrsRuntimeError
        || diarizationStatus?.error
        || diarizationStatus?.runtimeCache?.reason
        || 'Speaker Identification setup is not ready.',
      );
    }
    throwIfPackagedSpeakrsCliMissing(engine);
    return { diarizationStatus, catalogModelRef, engine, requiredDevice: availability.runtimeDevice };
  }

  /** On Windows, antivirus or an indexer can hold a new file for a moment. */
  async function renameWithRetry(from, to) {
    for (const delayMs of [50, 100, 200, 400]) {
      try {
        await fs.promises.rename(from, to);
        return;
      } catch (error) {
        if (!['EACCES', 'EBUSY', 'EPERM'].includes(error?.code)) throw error;
        await new Promise((resolve) => { setTimeout(resolve, delayMs); });
      }
    }
    await fs.promises.rename(from, to);
  }

  /** Write a sidecar so that an interruption leaves the old file or the new one. */
  async function writeSidecarAtomic(filePath, payload) {
    const target = path.resolve(filePath);
    const jsonText = `${JSON.stringify(payload, null, 2)}\n`;
    if (typeof fs.promises.rename !== 'function') {
      await fs.promises.writeFile(target, jsonText, 'utf8');
      return target;
    }
    const tempPath = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
    try {
      await fs.promises.writeFile(tempPath, jsonText, { encoding: 'utf8', flush: true });
      await renameWithRetry(tempPath, target);
    } catch (error) {
      await fs.promises.rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
    return target;
  }

  async function persistGuidedDiarizationArtifacts(meeting, diarizationStatus, diarizationResult) {
    if (!meeting || !meeting.id || !meeting.audioPath || !diarizationResult || typeof updateMeetingAiMetadata !== 'function') {
      return null;
    }

    const speakerSidecarPath = meeting.audioPath.replace(/\.[^/.]+$/, '.speakers.json');
    if (!isSafeRecordingsJsonPath({ filePath: speakerSidecarPath, recordingsDir: getRecordingsDir() })) {
      throw new Error('Speaker segment file must be a JSON file in the recordings directory.');
    }

    const sidecarPayload = buildSpeakerSidecarPayload({
      diarizationResult,
      audioPath: meeting.audioPath,
      segmentsPath: speakerSidecarPath,
    });
    // Bind the speaker text to the exact committed Markdown used by summaries.
    const transcriptText = await fs.promises.readFile(meeting.transcriptPath, 'utf8');
    sidecarPayload.sourceTranscriptHash = hashTranscriptTextLF(transcriptText);
    await writeSidecarAtomic(speakerSidecarPath, sidecarPayload);

    const updatedMeeting = await updateMeetingAiMetadataBounded(meeting.id, {
      diarization: buildGuidedDiarizationAiMetadata({
        diarizationResult,
        diarizationStatus,
        segmentsPath: speakerSidecarPath,
        status: 'completed',
      }),
    });
    return { speakerSidecarPath, meeting: updatedMeeting };
  }

  async function persistDiarizationFailureArtifacts(meetingId, diarizationStatus, errorMessage) {
    if (!meetingId || typeof updateMeetingAiMetadata !== 'function') {
      return null;
    }
    return updateMeetingAiMetadataBounded(meetingId, {
      diarization: buildGuidedDiarizationAiMetadata({
        diarizationStatus,
        status: 'error',
        error: errorMessage,
      }),
    });
  }




  async function writeCaptionsSidecarFile({
    targetPath,
    sourceMarkdown,
    engine,
    timingPrecision = 'segment',
    cues,
  }) {
    if (!targetPath || !sourceMarkdown || !Array.isArray(cues) || cues.length === 0) {
      return null;
    }
    const normalizedCues = normalizeSubtitleCues(cues);
    if (normalizedCues.length === 0) {
      return null;
    }
    const recordingsDir = getRecordingsDir();
    if (!isSafeRecordingsJsonPath({ filePath: targetPath, recordingsDir })) {
      throw new Error('Captions sidecar must be a JSON file in the recordings directory.');
    }
    const sourceTranscriptHash = hashTranscriptTextLF(sourceMarkdown);
    const payload = {
      schemaVersion: CAPTIONS_SCHEMA_VERSION,
      sourceTranscriptHash,
      engine,
      timingPrecision: timingPrecision === 'word' ? 'word' : 'segment',
      cues: normalizedCues,
    };
    return writeSidecarAtomic(targetPath, payload);
  }

  async function writeAttemptCaptionsSidecar({
    audioFile,
    attemptId = null,
    transcriptMarkdown = '',
    transcriptPath = null,
    transcriptionResult = null,
  }) {
    const rawCues = transcriptionResult && Array.isArray(transcriptionResult.captionCues)
      ? transcriptionResult.captionCues
      : null;
    if (!rawCues || rawCues.length === 0 || !audioFile) {
      return null;
    }
    let markdown = transcriptMarkdown;
    if (!markdown && transcriptPath) {
      markdown = await fs.promises.readFile(transcriptPath, 'utf8');
    }
    if (!markdown || !markdown.trim()) {
      return null;
    }
    const cues = rawCues;
    const parsedAudio = path.parse(audioFile);
    const targetPath = attemptId
      ? path.join(parsedAudio.dir, `${parsedAudio.name}.captions-${attemptId}.json`)
      : path.join(parsedAudio.dir, `${parsedAudio.name}.captions.json`);
    return writeCaptionsSidecarFile({
      targetPath,
      sourceMarkdown: markdown,
      engine: [ENGINE_QWEN3_ASR, ENGINE_TINYASR].includes(transcriptionResult.engine) ? transcriptionResult.engine : 'parakeet',
      timingPrecision: (transcriptionResult && transcriptionResult.captionTimingPrecision) || 'segment',
      cues,
    });
  }

  async function cleanupAttemptCaptionsSidecar(captionsPath) {
    if (!captionsPath || typeof fs?.promises?.rm !== 'function') {
      return;
    }
    await fs.promises.rm(captionsPath, { force: true }).catch(() => {});
  }

  return {
    resolveGuidedDiarizationStatus, requireDiarizationComputeAdmission, persistGuidedDiarizationArtifacts,
    persistDiarizationFailureArtifacts, writeAttemptCaptionsSidecar, cleanupAttemptCaptionsSidecar,
  };
}

module.exports = { createDiarizationArtifacts };
