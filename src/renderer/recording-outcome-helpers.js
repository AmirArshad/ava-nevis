/** What the Record card says about the last recording, and about what the next Stop leads to. */
(function initRecordingOutcomeHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./formatters'),
      require('./record-banner-helpers'),
      require('./summary-ui-helpers'),
      require('./transcription-engine-helpers'),
    );
    return;
  }

  root.recordingOutcomeHelpers = factory(
    root.formatters,
    root.recordBannerHelpers,
    root.summaryUiHelpers,
    root.transcriptionEngineHelpers,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildRecordingOutcomeHelpers(
  { formatElapsedDuration },
  { isParakeetStatusKnown, shouldShowPreRecordParakeetPrompt },
  { isAudioOnlyMeeting },
  { ENGINE_PARAKEET, ENGINE_QWEN3_ASR, describeQwen3AsrModel, normalizeQwenModelId },
) {
  /** Why a recording ended before the user stopped it. A code that is not here is not shown. */
  const END_REASONS = new Map([['DESKTOP_ONLY_SOURCE_LOST', 'Desktop audio was lost.']]);

  /** Why a recording failed, by the code of the failure. The recorder's own text is no plain reason: it only goes to the log. */
  const FAILURE_REASONS = new Map([
    ['RECORDER_EXITED', 'The recorder stopped unexpectedly.'],
    ['QUIT_CANCEL_STOP_FAILED', 'The recorder did not finish saving.'],
    ['RECORDING_STOP_NO_AUDIO', 'No audio file was found.'],
  ]);

  const SETTING_UP_STATES = new Set(['checking-device', 'downloading', 'verifying', 'waiting-for-validation', 'validating']);

  /** The engine of a saved request, or '' when it is not one that this version knows. */
  function getRequestEngineLabel(request) {
    if (request?.engine === ENGINE_PARAKEET) return 'Parakeet v3';
    if (request?.engine !== ENGINE_QWEN3_ASR) return '';
    // An unknown model would get the name of the default one.
    return normalizeQwenModelId(request.modelId) === request.modelId
      ? `Qwen3-ASR ${describeQwen3AsrModel(request.modelId).shortLabel}`
      : 'Qwen3-ASR';
  }

  /**
   * What happens to the transcript of a recording that is in History, or null when that is not known.
   * `enqueued` and `audioOnly` are the answer of main, `request` is what was sent to it.
   */
  function resolveTranscriptOutcome({ meeting = null, enqueued, audioOnly = false, request = null } = {}) {
    if (!meeting) return null;
    if (audioOnly || isAudioOnlyMeeting(meeting)) return { state: 'audio-only' };
    const saved = meeting.transcriptionRequest || null;
    const waits = enqueued === undefined
      ? Boolean(meeting.transcriptionStatus === 'pending' && saved && meeting.transcriptionResumeExcluded !== true)
      : enqueued === true;
    return waits ? { state: 'waiting', request: saved || request } : null;
  }

  function describeTranscript(transcript) {
    switch (transcript?.state) {
      case 'waiting': {
        const engine = getRequestEngineLabel(transcript.request);
        return engine ? `Waiting to be transcribed with ${engine}.` : 'Waiting to be transcribed.';
      }
      case 'audio-only':
        return 'Audio only. It is not transcribed.';
      case 'not-queued':
        return 'Transcription did not start.';
      default:
        return '';
    }
  }

  /** The parts of the result line for a recording that is in History. What is not known is left out. */
  function describeSavedRecording({ endedEarly = false, endReason = '', hasErrors = false, durationSeconds = 0, transcript = null } = {}) {
    const seconds = Number(durationSeconds);
    return {
      title: `${endedEarly ? 'Recording ended early and was saved' : 'Recording saved'}${hasErrors ? ' with errors' : ''}`,
      duration: Number.isFinite(seconds) && seconds >= 1 ? formatElapsedDuration(seconds) : '',
      details: [endedEarly ? END_REASONS.get(endReason) : '', describeTranscript(transcript)].filter(Boolean),
    };
  }

  /** The plain reason of a failure, or '' when this version knows none. A lost source says more than the code. */
  function describeFailureReason(code, endReason = '') {
    return END_REASONS.get(endReason) || FAILURE_REASONS.get(code) || '';
  }

  /**
   * What the next Stop leads to, or '' while that is not known. `status` is the one that Start checks
   * (getParakeetRecordStatus). When the engine is not ready, Start offers a recording of audio only.
   * `canSetUp` is false when Settings has no way to set up the chosen engine.
   */
  function describeNextStop(status, { canSetUp = true } = {}) {
    if (!isParakeetStatusKnown(status) || status.status === 'checking') return '';
    const label = status.engineLabel || 'Parakeet v3';
    if (!shouldShowPreRecordParakeetPrompt(status)) {
      return `After you stop, the recording is saved, then transcribed on this computer with ${label}.`;
    }
    if (status.status === 'unsupported' && !status.readyEngineLabel) return 'After you stop, the audio is saved on this computer. It is not transcribed.';
    return `After you stop, the recording is saved without a transcript. ${describeMissingEngine(status, label, canSetUp)}`;
  }

  function describeMissingEngine({ status, readyEngineLabel }, label, canSetUp) {
    if (SETTING_UP_STATES.has(status)) return `${label} is still being set up.`;
    if (status === 'repair-required' || status === 'corrupt') return `Repair ${label} in Settings to transcribe it.`;
    if (status === 'device-unavailable' || status === 'error') return `Check ${label} in Settings to transcribe it.`;
    if (!canSetUp || status === 'unsupported') return `${readyEngineLabel ? `Switch to ${readyEngineLabel}` : 'Choose another transcription engine'} in Settings to transcribe it.`;
    return `Set up ${label}${readyEngineLabel ? ` or switch to ${readyEngineLabel}` : ''} in Settings to transcribe it.`;
  }

  return { END_REASONS, describeFailureReason, describeNextStop, describeSavedRecording, resolveTranscriptOutcome };
}));
