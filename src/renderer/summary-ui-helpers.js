(function initSummaryUiHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./speaker-label-helpers'));
    return;
  }

  root.summaryUiHelpers = factory(root.speakerLabelHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildSummaryUiHelpers({ hasUnnamedSpeakers }) {
  function isMeetingTranscriptionRetryable(meeting) {
    const status = meeting && meeting.transcriptionStatus;
    return status === 'failed' || status === 'pending';
  }

  // Parakeet jobs persist a sanitized error code; show the next step instead of the code.
  const PARAKEET_FAILURE_GUIDANCE = Object.freeze({
    PARAKEET_ARTIFACT_INVALID: 'Parakeet files are missing or damaged. Open Settings > Transcription, run Repair, then retry this recording.',
    PARAKEET_RUNTIME_INVALID: 'The Parakeet runtime is damaged or could not start. Open Settings > Transcription, run Repair, then retry this recording.',
    PARAKEET_GPU_UNAVAILABLE: 'Parakeet could not use the NVIDIA GPU, and it does not switch to CPU on its own. Check the GPU driver, then retry, or choose the CPU option in Settings > Transcription.',
    PARAKEET_SELECTION_UNAVAILABLE: 'The Parakeet setup used for this recording is no longer installed. Set up Parakeet again in Settings > Transcription, then retry this recording.',
    PARAKEET_NOT_INSTALLED: 'Parakeet is not set up on this device. Set it up in Settings > Transcription, then retry this recording.',
    PARAKEET_UNSUPPORTED_LANGUAGE: 'Parakeet v3 can\'t transcribe the language saved with this recording. It supports 25 European languages. Existing transcripts stay readable, searchable and exportable.',
    WHISPER_RETIRED: 'Whisper has been replaced by Parakeet v3, so this recording can\'t be transcribed with Whisper again. Use Retry transcription to transcribe it with Parakeet v3. Existing transcripts stay readable.',
  });

  function getMeetingTranscriptionStatusMessage(meeting) {
    if (!meeting) {
      return '';
    }
    if (meeting.transcriptionStatus === 'failed') {
      const guidance = Object.prototype.hasOwnProperty.call(PARAKEET_FAILURE_GUIDANCE, meeting.transcriptionError)
        ? PARAKEET_FAILURE_GUIDANCE[meeting.transcriptionError]
        : null;
      if (guidance) {
        return `Transcription failed. ${guidance}`;
      }
      return meeting.transcriptionError
        ? `Transcription failed: ${meeting.transcriptionError}`
        : 'Transcription failed for this recording.';
    }
    if (meeting.transcriptionStatus === 'pending') {
      return 'This recording has not been transcribed yet.';
    }
    return '';
  }

  function shouldAbortSummaryGenerationAfterPreflight({
    requestedMeetingId,
    activeMeetingId,
    cancelling = false,
  } = {}) {
    if (cancelling) {
      return true;
    }
    if (!requestedMeetingId || !activeMeetingId) {
      return true;
    }
    return String(activeMeetingId) !== String(requestedMeetingId);
  }

  function shouldPromptSpeakerNamesBeforeSummary(meeting, samples = []) {
    return hasUnnamedSpeakers(meeting, samples);
  }

  function haveSummarySpeakerNamesChanged(meeting, currentSpeakerNamesHash) {
    const summary = meeting?.ai?.summary;
    return summary?.status === 'completed'
      && typeof currentSpeakerNamesHash === 'string'
      && (summary.speakerNamesHash || '') !== currentSpeakerNamesHash;
  }

  function getSummarySetupClarityText() {
    return 'Runs locally on this device — no account or cloud upload. You can cancel or retry a download at any time without affecting existing recordings or any Ready model.';
  }

  return {
    shouldPromptSpeakerNamesBeforeSummary,
    haveSummarySpeakerNamesChanged,
    getMeetingTranscriptionStatusMessage,
    getSummarySetupClarityText,
    isMeetingTranscriptionRetryable,
    shouldAbortSummaryGenerationAfterPreflight,
  };
}));
