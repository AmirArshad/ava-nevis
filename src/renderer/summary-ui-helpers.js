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
  // does; null means the button is disabled. `label` names the engine that would run, `name` its family,
  // `run` adds the language when the engine is told one, and `readyEngineLabel` is another engine that is ready.
  const AUDIO_ONLY_COPY = Object.freeze({
    transcribing: () => ({
      label: 'Transcribing…',
      title: 'This recording is being transcribed',
      message: 'Transcription is in progress. View it in Activity.',
      action: null,
    }),
    ready: ({ run }) => ({
      label: 'Transcribe',
      title: `Transcribe this recording with ${run}`,
      message: `Audio saved without a transcript. Select Transcribe to make one with ${run}.`,
      action: 'transcribe',
    }),
    checking: () => ({
      label: 'Transcribe',
      title: 'Checking whether transcription is ready',
      message: 'Audio saved without a transcript. Checking if transcription is ready…',
      action: null,
    }),
    unsupported: ({ label }) => ({
      label: 'Transcribe',
      title: `${label} can’t run on this device`,
      message: `Audio saved without a transcript. ${label} can’t run on this device.`,
      action: null,
    }),
    setup: ({ label, readyEngineLabel }) => ({
      label: 'Set up transcription',
      title: readyEngineLabel
        ? `Set up ${label} or choose ${readyEngineLabel} in Settings > Transcription`
        : 'Set up transcription in Settings > Transcription',
      message: readyEngineLabel
        ? `Audio saved without a transcript. Set up ${label} or switch to ${readyEngineLabel} in Settings > Transcription.`
        : 'Audio saved without a transcript. Set up transcription in Settings > Transcription to turn it into text.',
      action: 'setup',
    }),
    'setting-up': ({ label }) => ({
      label: 'View progress',
      title: `View ${label} setup in Settings > Transcription`,
      message: `Audio saved without a transcript. You can transcribe it once ${label} finishes setting up.`,
      action: 'setup',
    }),
    repair: ({ label, name }) => ({
      label: `Repair ${name}`,
      title: `Repair ${label} in Settings > Transcription`,
      message: `Audio saved without a transcript. Repair ${label} in Settings > Transcription.`,
      action: 'setup',
    }),
    'device-unavailable': ({ label }) => ({
      label: 'Open Transcription settings',
      title: `Check the ${label} device in Settings > Transcription`,
      message: `Audio saved without a transcript. Check the device for ${label} in Settings > Transcription.`,
      action: 'setup',
    }),
    unknown: ({ label }) => ({
      label: 'Open Transcription settings',
      title: `Check ${label} in Settings > Transcription`,
      message: `Audio saved without a transcript. Check ${label} in Settings > Transcription.`,
      action: 'setup',
    }),
  });

  function getAudioOnlyCopy(state, { engineLabel = 'Parakeet v3', runLabel = '', readyEngineLabel = '' } = {}) {
    const describe = Object.prototype.hasOwnProperty.call(AUDIO_ONLY_COPY, state)
      ? AUDIO_ONLY_COPY[state]
      : AUDIO_ONLY_COPY.setup;
    return describe({ label: engineLabel, name: engineLabel.startsWith('Parakeet') ? 'Parakeet v3' : engineLabel.split(' ')[0], run: runLabel || engineLabel, readyEngineLabel });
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
      summaryMessage: 'A summary needs a transcript. You can make one after transcription finishes.',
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
   * `waitsForUser` marks a waiting recording that only starts when the user asks for it.
   */
  function getTranscriptActionGate(meeting, { loaded = true, retryAvailable = true, audioOnlyState = '', waitsForUser = false } = {}) {
    let state = 'none';
    if (hasMeetingTranscript(meeting) || (!loaded && !isMeetingTranscriptionRetryable(meeting))) {
      state = 'available';
    } else if (audioOnlyState === 'transcribing') {
      state = 'pending';
    } else if (!retryAvailable || audioOnlyState === 'unsupported') {
      state = 'none';
    } else if (meeting && meeting.transcriptionStatus === 'pending' && !waitsForUser) {
      state = 'pending';
    } else if (isMeetingTranscriptionRetryable(meeting)) {
      state = 'transcribe';
    }
    return { state, ...TRANSCRIPT_GATES[state] };
  }

  // Parakeet jobs persist a sanitized error code; show the next step instead of the code.
  const PARAKEET_FAILURE_GUIDANCE = Object.freeze({
    PARAKEET_ARTIFACT_INVALID: 'Parakeet v3 files are missing or damaged. Open Settings > Transcription, run Repair, then retry this recording.',
    PARAKEET_RUNTIME_INVALID: 'The Parakeet v3 runtime is damaged or could not start. Open Settings > Transcription, run Repair, then retry this recording.',
    PARAKEET_GPU_UNAVAILABLE: 'Parakeet v3 could not use the NVIDIA GPU, and it does not switch to CPU on its own. Check the GPU driver, then retry, or choose the CPU option in Settings > Transcription.',
    PARAKEET_SELECTION_UNAVAILABLE: 'The Parakeet v3 setup used for this recording is no longer installed. Set up Parakeet v3 again in Settings > Transcription, then retry this recording.',
    PARAKEET_NOT_INSTALLED: 'Parakeet v3 is not set up on this device. Set it up in Settings > Transcription, then retry this recording.',
    PARAKEET_UNSUPPORTED_LANGUAGE: 'Parakeet v3 can’t transcribe the language saved with this recording. It transcribes 25 European languages; existing transcripts stay readable.',
    WHISPER_RETIRED: 'Whisper is no longer included, so transcribe this recording with {engine} instead. Existing transcripts stay readable.',
  });

  function getMeetingTranscriptionStatusMessage(meeting, { audioOnlyState = 'checking', engineLabel, runLabel, readyEngineLabel } = {}) {
    if (!meeting) {
      return '';
    }
    if (isAudioOnlyMeeting(meeting)) {
      return getAudioOnlyCopy(audioOnlyState, { engineLabel, runLabel, readyEngineLabel }).message;
    }
    if (meeting.transcriptionStatus === 'failed') {
      const guidance = Object.prototype.hasOwnProperty.call(PARAKEET_FAILURE_GUIDANCE, meeting.transcriptionError)
        ? PARAKEET_FAILURE_GUIDANCE[meeting.transcriptionError]
        : null;
      if (guidance) {
        return `Transcription failed. ${guidance.replace('{engine}', runLabel || 'a current transcription model')}`;
      }
      return meeting.transcriptionError
        ? `Transcription failed: ${meeting.transcriptionError}`
        : 'Transcription failed for this recording.';
    }
    if (meeting.transcriptionStatus === 'pending') {
      return isFirstTranscription(meeting) ? 'This recording hasn’t been transcribed yet.'
        : 'The new transcription of this recording didn’t finish, so it still has its earlier transcript. Retry to transcribe it again.';
    }
    return '';
  }

  /** Nothing was transcribed yet and nothing failed, so the texts say "Transcribe" and never "Retry". */
  function isFirstTranscription(meeting) {
    // A row of the list comes without its text, but says when the recording had a transcript before.
    return isAudioOnlyMeeting(meeting) || (meeting?.transcriptionStatus === 'pending' && !hasMeetingTranscript(meeting)
      && !meeting.transcriptionResult && !meeting.ai?.diarization);
  }

  /** `engineChange` describes the engine of a Retry that is not the expected one, or that needs something first. */
  function getHistoryRetryButtonView(meeting, {
    retryAvailable = true, audioOnlyState = 'checking', engineLabel, runLabel, readyEngineLabel, engineChange = '',
  } = {}) {
    const first = isFirstTranscription(meeting);
    const ordinaryView = {
      visible: true,
      disabled: false,
      busy: false,
      label: first ? (engineChange ? `Transcribe with ${engineLabel}` : 'Transcribe')
        : (engineChange ? `Retry with ${engineLabel}` : 'Retry transcription'),
      title: engineChange,
      isAudioOnly: false,
      action: 'transcribe',
    };
    if (!isMeetingTranscriptionRetryable(meeting) || !retryAvailable) {
      return { ...ordinaryView, visible: false, action: null };
    }
    // Once main stages the job the recording reads as pending, so an audio-only
    // job in flight keeps its own view until it settles.
    if (isAudioOnlyMeeting(meeting) || audioOnlyState === 'transcribing') {
      const { label, title, action } = getAudioOnlyCopy(audioOnlyState, { engineLabel, runLabel, readyEngineLabel });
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
    return 'You can cancel or retry a download without affecting saved recordings or installed models.';
  }

  const SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE = 'This model needs repair before it can run. Repair it in Settings > AI Add-ons.';
  const SUMMARY_FAILURE_CODES = Object.freeze([
    'SUMMARY_CONTEXT_OVERFLOW',
    'SUMMARY_REQUEST_REJECTED',
    'SUMMARY_SERVER_ERROR',
    'SUMMARY_RUNTIME_REPAIR_REQUIRED',
  ]);
  const SUMMARY_FAILURE_COPY = Object.freeze({
    SUMMARY_CONTEXT_OVERFLOW: Object.freeze({
      message: 'This recording is too long for this model. Choose a model that can take more text, or summarize a shorter recording.',
      showRepairButton: false,
    }),
    SUMMARY_REQUEST_REJECTED: Object.freeze({
      message: 'The summary software couldn’t run this request. Repair this model in Settings > AI Add-ons.',
      showRepairButton: true,
    }),
    SUMMARY_SERVER_ERROR: Object.freeze({
      message: 'The summary model stopped with an error. Try again.',
      showRepairButton: false,
    }),
    SUMMARY_RUNTIME_REPAIR_REQUIRED: Object.freeze({
      message: SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE,
      showRepairButton: true,
    }),
  });
  // llama-server's own error type constants; any other value is not shown.
  const SAFE_SERVER_ERROR_TYPES = Object.freeze([
    'invalid_request_error',
    'authentication_error',
    'not_found_error',
    'server_error',
    'permission_error',
    'not_supported_error',
    'unavailable_error',
    'exceed_context_size_error',
  ]);
  const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
  const SAFE_RUNTIME_BUILD_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

  function hasOwn(obj, key) {
    return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
  }

  function isNonNegativeSafeInt(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }

  function formatSummaryFailureDetails(details) {
    if (!details || typeof details !== 'object' || Array.isArray(details)) {
      return '';
    }
    const parts = [];
    if (hasOwn(details, 'serverErrorType') && typeof details.serverErrorType === 'string' && SAFE_SERVER_ERROR_TYPES.includes(details.serverErrorType)) {
      parts.push(`Error type: ${details.serverErrorType}`);
    }
    if (hasOwn(details, 'promptTokens') && isNonNegativeSafeInt(details.promptTokens)) {
      parts.push(`Prompt tokens: ${details.promptTokens}`);
    }
    if (hasOwn(details, 'contextTokens') && isNonNegativeSafeInt(details.contextTokens)) {
      parts.push(`Context size: ${details.contextTokens}`);
    }
    if (hasOwn(details, 'httpStatus') && isNonNegativeSafeInt(details.httpStatus)) {
      parts.push(`HTTP ${details.httpStatus}`);
    }
    if (hasOwn(details, 'modelId') && typeof details.modelId === 'string' && SAFE_MODEL_ID_RE.test(details.modelId)) {
      parts.push(`Model: ${details.modelId}`);
    }
    if (hasOwn(details, 'runtimeBuild') && typeof details.runtimeBuild === 'string' && SAFE_RUNTIME_BUILD_RE.test(details.runtimeBuild)) {
      parts.push(`Runtime: ${details.runtimeBuild}`);
    }
    return parts.join(' · ');
  }

  function formatSummaryFailureView({ errorCode, errorDetails, fallbackMessage = '' } = {}) {
    if (typeof errorCode === 'string' && hasOwn(SUMMARY_FAILURE_COPY, errorCode)) {
      const entry = SUMMARY_FAILURE_COPY[errorCode];
      return {
        coded: true,
        code: errorCode,
        message: entry.message,
        detailsLine: formatSummaryFailureDetails(errorDetails),
        showRepairButton: entry.showRepairButton,
      };
    }
    return {
      coded: false,
      code: null,
      message: String(fallbackMessage || '').trim(),
      detailsLine: '',
      showRepairButton: false,
    };
  }

  return {
    AUDIO_ONLY_TRANSCRIPTION_ERROR,
    SUMMARY_FAILURE_CODES,
    SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE,
    formatSummaryFailureDetails,
    formatSummaryFailureView,
    isAudioOnlyMeeting,
    getHistoryRetryButtonView,
    isFirstTranscription,
    shouldPromptSpeakerNamesBeforeSummary,
    haveSummarySpeakerNamesChanged,
    getMeetingTranscriptionStatusMessage,
    getSummarySetupClarityText,
    isMeetingTranscriptionRetryable,
    hasMeetingTranscript,
    TRANSCRIPT_GATES,
    getTranscriptActionGate,
    shouldAbortSummaryGenerationAfterPreflight,
  };
}));
