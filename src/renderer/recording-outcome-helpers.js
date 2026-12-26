/** What the Record card says about the last recording. */
(function initRecordingOutcomeHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./formatters'),
      require('./summary-ui-helpers'),
      require('./transcription-engine-helpers'),
    );
    return;
  }

  root.recordingOutcomeHelpers = factory(
    root.formatters,
    root.summaryUiHelpers,
    root.transcriptionEngineHelpers,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildRecordingOutcomeHelpers(
  { formatElapsedDuration },
  { isAudioOnlyMeeting },
  { ENGINE_PARAKEET, ENGINE_QWEN3_ASR, describeQwen3AsrModel, normalizeQwenModelId },
) {
  /** Why a recording ended before the user stopped it. A code that is not here is not shown. */
  const END_REASONS = new Map([['DESKTOP_ONLY_SOURCE_LOST', 'Desktop audio was lost.']]);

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
        return 'Not transcribed yet.';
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

  return { END_REASONS, describeSavedRecording, resolveTranscriptOutcome };
}));
