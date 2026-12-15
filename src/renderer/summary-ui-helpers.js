(function initSummaryUiHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./speaker-label-helpers'));
    return;
  }

  root.summaryUiHelpers = factory(root.speakerLabelHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildSummaryUiHelpers({ hasUnnamedSpeakers }) {
  const AUDIO_ONLY_TRANSCRIPTION_ERROR = 'AUDIO_ONLY_NOT_TRANSCRIBED';

  function isAudioOnlyMeeting(meeting) {
    return Boolean(
      meeting
      && meeting.transcriptionStatus === 'failed'
      && meeting.transcriptionError === AUDIO_ONLY_TRANSCRIPTION_ERROR,
    );
  }

  // One History button covers every audio-only state. `action` is what a click
  // does; null means the button is disabled.
  const AUDIO_ONLY_COPY = Object.freeze({
    transcribing: {
      label: 'Transcribing…',
      title: 'This recording is being transcribed',
      message: 'Transcription is in progress. View it in Activity.',
      action: null,
    },
    ready: {
      label: 'Transcribe',
      title: 'Transcribe this recording with Parakeet v3',
      message: 'Audio saved without a transcript. Select Transcribe to create one with Parakeet v3.',
      action: 'transcribe',
    },
    checking: {
      label: 'Transcribe',
      title: 'Checking whether Parakeet v3 is ready',
      message: 'Audio saved without a transcript. Checking whether Parakeet v3 is ready…',
      action: null,
    },
    unsupported: {
      label: 'Transcribe',
      title: 'Parakeet v3 is not supported on this device',
      message: 'Audio saved without a transcript. Parakeet v3 is not supported on this device.',
      action: null,
    },
    setup: {
      label: 'Set up transcription',
      title: 'Set up Parakeet v3 in Settings > Transcription',
      message: 'Audio saved without a transcript. Set up Parakeet v3 to transcribe this recording.',
      action: 'setup',
    },
    'setting-up': {
      label: 'View progress',
      title: 'View Parakeet v3 setup in Settings > Transcription',
      message: 'Audio saved without a transcript. You can transcribe this recording after Parakeet v3 setup finishes.',
      action: 'setup',
    },
    repair: {
      label: 'Repair Parakeet',
      title: 'Repair Parakeet v3 in Settings > Transcription',
      message: 'Audio saved without a transcript. Repair Parakeet v3 in Settings > Transcription.',
      action: 'setup',
    },
    'device-unavailable': {
      label: 'Open Transcription settings',
      title: 'Check the Parakeet v3 device in Settings > Transcription',
      message: 'Audio saved without a transcript. The Parakeet v3 device is unavailable. Check it in Settings > Transcription.',
      action: 'setup',
    },
    unknown: {
      label: 'Open Transcription settings',
      title: 'Check Parakeet v3 in Settings > Transcription',
      message: 'Audio saved without a transcript. The Parakeet v3 status is unknown. Check it in Settings > Transcription.',
      action: 'setup',
    },
  });

  function getAudioOnlyCopy(state) {
    return Object.prototype.hasOwnProperty.call(AUDIO_ONLY_COPY, state)
      ? AUDIO_ONLY_COPY[state]
      : AUDIO_ONLY_COPY.setup;
  }

  // Only status 'ready' counts as installed, as on Record. A missing status is
  // still being checked, which is not the same as not installed.
  function resolveAudioOnlyTranscriptionState({
    parakeetStatus = null,
    parakeetOperation = null,
    inFlight = false,
  } = {}) {
    if (inFlight) return 'transcribing';
    if (parakeetOperation === 'install' || parakeetOperation === 'repair') return 'setting-up';
    if (parakeetOperation === 'remove') return 'setup';
    const status = String((parakeetStatus && parakeetStatus.status) || 'checking').trim().toLowerCase();
    if (status === 'repair-required' || status === 'corrupt') return 'repair';
    return ['ready', 'checking', 'unsupported', 'device-unavailable', 'unknown'].includes(status)
      ? status
      : 'setup';
  }

  function isMeetingTranscriptionRetryable(meeting) {
    const status = meeting && meeting.transcriptionStatus;
    return status === 'failed' || status === 'pending';
  }

  /** Real transcript text, not the note main writes while a recording waits for one. */
  function hasMeetingTranscript(meeting) {
    const transcript = String((meeting && meeting.transcript) || '');
    const isPlaceholder = /^# Recording Awaiting Transcription\s*\n/.test(transcript)
      && transcript.includes('The recording was saved successfully, but a transcript is not available yet.');
    return Boolean(transcript.trim()) && !isPlaceholder;
  }

  const TRANSCRIPT_GATES = Object.freeze({
    available: { available: true, reason: '', summaryMessage: '' },
    pending: {
      available: false,
      reason: 'Available after transcription finishes.',
      summaryMessage: 'A summary needs a transcript. You can generate one after transcription finishes.',
    },
    transcribe: {
      available: false,
      reason: 'Transcribe this recording first.',
      summaryMessage: 'A summary needs a transcript. Transcribe this recording first.',
    },
    none: {
      available: false,
      reason: 'This recording has no transcript.',
      summaryMessage: 'A summary needs a transcript, and this recording has none.',
    },
  });

  /**
   * Whether Summary, Chat, Copy and Export have a transcript to work on. `loaded` is false while
   * only the list row is known: a row that is not transcribed yet stays blocked until then.
   */
  function getTranscriptActionGate(meeting, { loaded = true, retryAvailable = true, audioOnlyState = '' } = {}) {
    let state = 'none';
    if (hasMeetingTranscript(meeting) || (!loaded && !isMeetingTranscriptionRetryable(meeting))) {
      state = 'available';
    } else if (audioOnlyState === 'transcribing') {
      state = 'pending';
    } else if (!retryAvailable || audioOnlyState === 'unsupported') {
      state = 'none';
    } else if (meeting && meeting.transcriptionStatus === 'pending') {
      state = 'pending';
    } else if (isMeetingTranscriptionRetryable(meeting)) {
      state = 'transcribe';
    }
    return { state, ...TRANSCRIPT_GATES[state] };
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

  function getMeetingTranscriptionStatusMessage(meeting, { audioOnlyState = 'checking' } = {}) {
    if (!meeting) {
      return '';
    }
    if (isAudioOnlyMeeting(meeting)) {
      return getAudioOnlyCopy(audioOnlyState).message;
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

  function getHistoryRetryButtonView(meeting, { retryAvailable = true, audioOnlyState = 'checking' } = {}) {
    const ordinaryView = {
      visible: true,
      disabled: false,
      busy: false,
      label: 'Retry transcription',
      title: '',
      isAudioOnly: false,
      action: 'transcribe',
    };
    if (!isMeetingTranscriptionRetryable(meeting) || !retryAvailable) {
      return { ...ordinaryView, visible: false, action: null };
    }
    // Once main stages the job the recording reads as pending, so an audio-only
    // job in flight keeps its own view until it settles.
    if (isAudioOnlyMeeting(meeting) || audioOnlyState === 'transcribing') {
      const { label, title, action } = getAudioOnlyCopy(audioOnlyState);
      return {
        visible: true,
        disabled: !action,
        busy: audioOnlyState === 'transcribing',
        label,
        title,
        isAudioOnly: true,
        action,
      };
    }
    return ordinaryView;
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
    return 'You can cancel or retry a download without affecting existing recordings or installed models.';
  }

  return {
    AUDIO_ONLY_TRANSCRIPTION_ERROR,
    isAudioOnlyMeeting,
    resolveAudioOnlyTranscriptionState,
    getHistoryRetryButtonView,
    shouldPromptSpeakerNamesBeforeSummary,
    haveSummarySpeakerNamesChanged,
    getMeetingTranscriptionStatusMessage,
    getSummarySetupClarityText,
    isMeetingTranscriptionRetryable,
    hasMeetingTranscript,
    getTranscriptActionGate,
    shouldAbortSummaryGenerationAfterPreflight,
  };
}));
