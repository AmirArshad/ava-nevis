(function initSummaryUiHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./speaker-label-helpers'), require('./transcript-header-helpers'), () => require('./transcription-error-helpers'));
    return;
  }

  // The page loads the error sentences after this file, so they are looked up when they are needed.
  root.summaryUiHelpers = factory(root.speakerLabelHelpers, root.transcriptHeaderHelpers, () => root.transcriptionErrorHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildSummaryUiHelpers({ hasUnnamedSpeakers }, { readEndedRecordingNote }, getTranscriptionErrorHelpers) {
  const AUDIO_ONLY_TRANSCRIPTION_ERROR = 'AUDIO_ONLY_NOT_TRANSCRIBED';

  function isAudioOnlyMeeting(meeting) {
    return Boolean(
      meeting
      && meeting.transcriptionStatus === 'failed'
      && meeting.transcriptionError === AUDIO_ONLY_TRANSCRIPTION_ERROR,
    );
  }

  /** `setupFor` is the language, when it says which model it has to be. */
  function describeSetup(label, readyEngineLabel, setupFor) {
    if (setupFor) {
      const title = `Set up ${label} in Settings > Transcription to transcribe ${setupFor}`;
      return { title, message: `${title}.` };
    }
    return readyEngineLabel ? {
      title: `Set up ${label} or choose ${readyEngineLabel} in Settings > Transcription`,
      message: `Set up ${label} or switch to ${readyEngineLabel} in Settings > Transcription.`,
    } : {
      title: 'Set up transcription in Settings > Transcription',
      message: 'Set up transcription in Settings > Transcription to turn this recording into text.',
    };
  }

  // One History button covers every audio-only state. `action` is what a click
  // does; null means the button is disabled. `label` names the engine that would run, `name` its family,
  // `run` adds the language when the engine is told one, and `readyEngineLabel` is another engine that is ready.
  const AUDIO_ONLY_COPY = Object.freeze({
    transcribing: () => ({
      label: 'Transcribing…',
      title: 'This recording is being transcribed',
      message: '',
      action: null,
    }),
    ready: ({ run }) => ({
      label: 'Transcribe',
      title: `Transcribe this recording with ${run}`,
      message: `Uses ${run}.`,
      action: 'transcribe',
    }),
    checking: () => ({
      label: 'Transcribe',
      title: 'Checking whether transcription is ready',
      message: 'Checking if transcription is ready…',
      action: null,
    }),
    unsupported: ({ label }) => ({
      label: 'Transcribe',
      title: `${label} can’t run on this device`,
      message: `${label} can’t run on this device.`,
      action: null,
    }),
    setup: ({ label, readyEngineLabel, setupFor }) => ({
      label: 'Set up transcription',
      ...describeSetup(label, readyEngineLabel, setupFor),
      action: 'setup',
    }),
    'setting-up': ({ label }) => ({
      label: 'View progress',
      title: `View ${label} setup in Settings > Transcription`,
      message: `Transcribe this recording once ${label} finishes setting up.`,
      action: 'setup',
    }),
    repair: ({ label, name }) => ({
      label: `Repair ${name}`,
      title: `Repair ${label} in Settings > Transcription`,
      message: `Repair ${label} in Settings > Transcription.`,
      action: 'setup',
    }),
    'device-unavailable': ({ label }) => ({
      label: 'Open Transcription settings',
      title: `Check the ${label} device in Settings > Transcription`,
      message: `Check the device for ${label} in Settings > Transcription.`,
      action: 'setup',
    }),
    unknown: ({ label }) => ({
      label: 'Open Transcription settings',
      title: `Check ${label} in Settings > Transcription`,
      message: `Check ${label} in Settings > Transcription.`,
      action: 'setup',
    }),
  });

  // TinyASR is set up where it is missing, not in Settings.
  const TINYASR_COPY = Object.freeze({
    setup: ({ label }) => ({
      label: 'Download',
      title: `Download ${label} to transcribe this recording`,
      message: `Download ${label} to transcribe this recording.`,
      action: 'setup',
    }),
    'setting-up': ({ label }) => ({ ...AUDIO_ONLY_COPY['setting-up']({ label }), title: `View the download of ${label}` }),
    repair: ({ label }) => ({
      label: 'Repair TinyASR',
      title: `Repair ${label} to transcribe this recording`,
      message: `Repair ${label} to transcribe this recording.`,
      action: 'setup',
    }),
  });

  function getAudioOnlyCopy(state, { engineLabel = 'Parakeet v3', runLabel = '', readyEngineLabel = '', setupFor = '' } = {}) {
    const known = Object.prototype.hasOwnProperty.call(AUDIO_ONLY_COPY, state) ? state : 'setup';
    const describe = (engineLabel.startsWith('TinyASR') && TINYASR_COPY[known]) || AUDIO_ONLY_COPY[known];
    return describe({ label: engineLabel, name: engineLabel.startsWith('Parakeet') ? 'Parakeet v3' : engineLabel.split(' ')[0], run: runLabel || engineLabel, readyEngineLabel, setupFor });
  }

  function isMeetingTranscriptionRetryable(meeting) {
    const status = meeting && meeting.transcriptionStatus;
    return status === 'failed' || status === 'pending';
  }

  /** Real transcript text, not the note main writes while a recording waits for one or after it ended by itself. */
  function hasMeetingTranscript(meeting) {
    const transcript = String((meeting && meeting.transcript) || '');
    const isPlaceholder = /^# Recording Awaiting Transcription\s*\n/.test(transcript)
      && transcript.includes('The recording was saved successfully, but a transcript is not available yet.');
    return Boolean(transcript.trim()) && !isPlaceholder && !readEndedRecordingNote(transcript);
  }

  const TRANSCRIPT_GATES = Object.freeze({
    available: { available: true, reason: '', summaryMessage: '' },
    pending: {
      available: false,
      reason: 'Available after transcription finishes.',
      summaryMessage: 'You can make a summary after transcription finishes.',
    },
    held: {
      available: false,
      reason: 'Show the transcript first.',
      summaryMessage: 'To make a summary, select Show transcript first.',
    },
    transcribe: {
      available: false,
      reason: 'Transcribe this recording first.',
      summaryMessage: 'To make a summary, transcribe this recording first.',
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
   * `running` marks one that is being transcribed or stands in the queue.
   * `held` marks one whose finished transcript is not shown yet.
   * A summary has an answer of its own: over a kept transcript it waits for the transcription that waits or runs.
   */
  function getTranscriptActionGate(meeting, { loaded = true, retryAvailable = true, audioOnlyState = '', running = false, held = false } = {}) {
    let state = 'none';
    if (held) {
      state = 'held';
    } else if (hasMeetingTranscript(meeting) || (!loaded && !isMeetingTranscriptionRetryable(meeting))) {
      state = 'available';
    } else if (running || audioOnlyState === 'transcribing') {
      state = 'pending';
    } else if (!retryAvailable || audioOnlyState === 'unsupported') {
      state = 'none';
    } else if (isMeetingTranscriptionRetryable(meeting)) {
      state = 'transcribe';
    }
    const gate = TRANSCRIPT_GATES[state];
    const waits = gate.available && (running || meeting?.transcriptionStatus === 'pending');
    const { available, reason, summaryMessage } = waits ? TRANSCRIPT_GATES.pending : gate;
    return { state, ...gate, summaryAvailable: available, summaryReason: reason, summaryMessage };
  }

  const NOT_TRANSCRIBED = 'No transcript yet.';

  /**
   * Why a recording has no finished transcription. `details` is the stored text of a failure, for the
   * Details view, and empty for a recording that did not fail or whose sentence already says it all.
   * `line` says what a recording that was never transcribed needs, under the sentence.
   */
  function getMeetingTranscriptionStatusView(meeting, {
    audioOnlyState = 'checking', engineLabel, runLabel, readyEngineLabel, setupFor, missingModel,
  } = {}) {
    const say = (message) => ({ message, details: '' });
    if (!meeting) {
      return say('');
    }
    if (isAudioOnlyMeeting(meeting)) {
      return { ...say(NOT_TRANSCRIBED), line: getAudioOnlyCopy(audioOnlyState, { engineLabel, runLabel, readyEngineLabel, setupFor }).message };
    }
    if (meeting.transcriptionStatus === 'failed') {
      const stored = String(meeting.transcriptionError || '').trim();
      // Python stores this text when it was told nothing.
      if (!stored || stored === 'Transcription failed.') {
        return say('Transcription failed for this recording.');
      }
      const { message, details, endedByPerson } = getTranscriptionErrorHelpers().describeTranscriptionError(stored, { runLabel, missingModel });
      return { message, details, endedByPerson };
    }
    if (meeting.transcriptionStatus === 'pending') {
      return say(isFirstTranscription(meeting) ? NOT_TRANSCRIBED
        : 'The new transcription didn’t finish, so the earlier transcript was kept. To try again, select Retry.');
    }
    return say('');
  }

  function getMeetingTranscriptionStatusMessage(meeting, texts) {
    return getMeetingTranscriptionStatusView(meeting, texts).message;
  }

  /**
   * What stands where a transcript is missing, or above a kept one; null when there is nothing to say. `running`: a
   * transcription holds the recording. `held`: its text is ready and not read yet, because a capture runs.
   * `ended` says why the app ended the recording by itself, and stands before what is said about its transcript.
   * `notice` is what getMeetingTranscriptionStatusView says about a recording that can be transcribed.
   */
  function getTranscriptPlaceView(meeting, {
    hasText = false, running = false, held = false, unreadable = false, cancelling = false, notice = null, isError = false, ended = '',
  } = {}) {
    const view = (message, extra = {}) => ({ message, details: '', action: '', isError: false, ...extra });
    const afterEnd = (message) => [ended, message].filter(Boolean).join(' ');
    if (unreadable) return view('Couldn’t load this recording.', { action: 'Try again', isError: true });
    if (held) return view('The transcript is ready.', { action: 'Show transcript' });
    if (running) {
      return view(hasText ? 'Transcribing…' : 'Your transcript will appear here when it’s ready.', {
        action: cancelling ? 'Cancelling…' : 'Cancel',
      });
    }
    if (notice?.message) {
      const said = { details: notice.details || '', isError: isError && !(hasText && notice.endedByPerson), isNotice: true };
      return hasText ? view(getKeptTranscriptLine(notice.message), {
        ...said, title: said.isError ? 'The new transcription failed' : 'The new transcription didn’t finish',
      }) : view(afterEnd(notice.message), said);
    }
    return hasText || isMeetingTranscriptionRetryable(meeting) ? null : view(afterEnd('This recording has no transcript.'));
  }

  /** What stands under the heading over a kept transcript: the reason without what the heading says, and what is below. */
  function getKeptTranscriptLine(message) {
    const reason = message.replace(/^(?:Transcription failed(?: for this recording)?\.|The new transcription didn’t finish, .*)\s*/, '');
    if (reason === getTranscriptionErrorHelpers().TRANSCRIPTION_ERROR_SENTENCES.RECORDING_PARTLY_READABLE) {
      return 'The transcript below is unchanged. A retry would miss words in the damaged audio.';
    }
    const kept = /transcript (?:it already has )?was kept|nothing was replaced/.test(reason) ? '' : 'The transcript from before is kept below.';
    return [reason, kept].filter(Boolean).join(' ');
  }

  /** Nothing was transcribed yet and nothing failed, so the texts say "Transcribe" and never "Retry transcription". */
  function isFirstTranscription(meeting) {
    // A row of the list comes without its text, but says when the recording had a transcript before.
    return isAudioOnlyMeeting(meeting) || (meeting?.transcriptionStatus === 'pending' && !hasMeetingTranscript(meeting)
      && !meeting.transcriptionResult && !meeting.ai?.diarization);
  }

  /** `engineChange` describes the engine of a Retry that is not the expected one, or that needs something first. */
  function getHistoryRetryButtonView(meeting, {
    retryAvailable = true, audioOnlyState = 'checking', engineLabel, runLabel, readyEngineLabel, setupFor, engineChange = '',
  } = {}) {
    const first = isFirstTranscription(meeting);
    const ordinaryView = {
      visible: true,
      disabled: false,
      busy: false,
      label: first ? (engineChange ? `Transcribe with ${engineLabel}` : 'Transcribe')
        : (engineChange ? `Retry transcription with ${engineLabel}` : 'Retry transcription'),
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
      const { label, title, action } = getAudioOnlyCopy(audioOnlyState, { engineLabel, runLabel, readyEngineLabel, setupFor });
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
    return 'You can pause a download and resume it later. Saved recordings and installed models are not affected.';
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
    getMeetingTranscriptionStatusView,
    getSummarySetupClarityText,
    isMeetingTranscriptionRetryable,
    hasMeetingTranscript,
    TRANSCRIPT_GATES,
    getTranscriptActionGate,
    getTranscriptPlaceView,
  };
}));
