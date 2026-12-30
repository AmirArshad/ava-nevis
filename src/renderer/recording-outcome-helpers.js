/** What the Record card says about the last recording, and about what the next Stop leads to. */
(function initRecordingOutcomeHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./error-message-helpers'),
      require('./formatters'),
      require('./record-banner-helpers'),
      require('./summary-ui-helpers'),
      require('./transcription-engine-helpers'),
      require('./app-repair-helpers'),
    );
    return;
  }

  root.recordingOutcomeHelpers = factory(
    root.errorMessageHelpers,
    root.formatters,
    root.recordBannerHelpers,
    root.summaryUiHelpers,
    root.transcriptionEngineHelpers,
    root.appRepairHelpers,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildRecordingOutcomeHelpers(
  { describeError, fileFaultTexts },
  { formatElapsedDuration },
  { isParakeetStatusKnown, shouldShowPreRecordParakeetPrompt },
  { isAudioOnlyMeeting },
  { ENGINE_PARAKEET, ENGINE_QWEN3_ASR, describeQwen3AsrModel, normalizeQwenModelId },
  { getAppRepairAdvice },
) {
  /** Why a recording ended before the user stopped it. A code that is not here is not shown. */
  const END_REASONS = new Map([['DESKTOP_ONLY_SOURCE_LOST', 'Desktop audio was lost.']]);

  /** Why a recording failed, by the code of the failure. The recorder's own text is no plain reason: it only goes to the log. */
  const FAILURE_REASONS = new Map([
    ['RECORDER_EXITED', 'The recorder stopped unexpectedly.'],
    ['QUIT_CANCEL_STOP_FAILED', 'The recorder did not finish saving.'],
    ['RECORDING_STOP_NO_AUDIO', 'No audio file was found.'],
    ['ENOSPC', 'Storage is full.'],
  ]);

  const STOP_FAULTS = {
    full: 'Storage is full.',
    denied: 'A file could not be saved. It may be open in another program or protected.',
    missing: 'A file that AvaNevis needs was not found.',
  };
  const getStartFaults = () => ({
    full: 'Storage is full. Free some space, then try again.',
    denied: 'A file could not be saved. Close other programs that may use it, then try again.',
    missing: `A file that AvaNevis needs was not found. ${getAppRepairAdvice()} Then try again.`,
  });

  /** What main says about a stop, a cancel or a save. A report of the recorder is told by how it ended. */
  const STOP_TEXTS = [
    [/^Recording stopped with exit code/, 'The recorder stopped unexpectedly.'],
    [/^Recording stop timeout/, 'The recorder did not finish saving.'],
    [/^Recording cancel timeout/, 'The recorder did not answer in time.'],
    [/^Recording completed but output file not found|Recording did not produce an output file/, 'No audio file was found.'],
    [/No microphone audio was captured/, 'No microphone audio was recorded.'],
    [/No desktop audio was captured|Desktop-only capture did not produce usable desktop audio/,
      'No desktop audio was recorded. Check that sound plays through the selected desktop audio source.'],
    [/This recording was discarded and is not saved/, 'This recording was discarded and is not saved.'],
  ];

  /** What else can hold a microphone back, by system. */
  const MICROPHONE_CHECKS = {
    win32: 'that no other app is using it and that Windows lets desktop apps use the microphone',
    darwin: 'that no other app is using it and that AvaNevis may use it in System Settings > Privacy & Security > Microphone',
    linux: 'that no other app is using it and that PipeWire or PulseAudio is running',
  };

  /** Why a start failed and what to do, by the code of the recorder or of main. */
  const getStartSentences = () => ({
    MIC_START_TIMEOUT: 'The microphone did not answer in time. Reconnect it or choose another one, then try again.',
    MIC_NOT_FOUND: 'The selected microphone was not found. Refresh devices and choose it again.',
    DESKTOP_START_FAILED: 'Desktop audio could not be opened. Choose another desktop audio source, or record the microphone only.',
    DESKTOP_START_TIMEOUT: 'Desktop audio did not start in time. Try again, or record the microphone only.',
    DESKTOP_NOT_FOUND: 'The selected desktop audio source was not found. Refresh devices and choose it again.',
    PERMISSION_DENIED: 'macOS has not allowed AvaNevis to record desktop audio. Allow it in System Settings > Privacy & Security, then try again.',
    NO_DESKTOP_AUDIO_BACKEND: `A part of AvaNevis that records desktop audio is missing. ${getAppRepairAdvice()} You can also record the microphone only.`,
    DEVICE_QUERY_FAILED: 'The audio devices could not be read. Refresh the audio devices or restart AvaNevis, then try again.',
    DEVICE_ENUMERATION_FAILED: 'The audio devices could not be read. Refresh the audio devices or restart AvaNevis, then try again.',
    CAPTURE_SPOOL_OPEN_FAILED: 'The recording files could not be created. Check that the disk has free space and can be written to, then try again.',
    START_TIMEOUT: 'The recorder did not start in time. Check that your audio devices are connected, then try again.',
    RECORDER_NOT_STARTED: `The recorder could not be started. Restart AvaNevis. If that does not help, a part of it may be missing. ${getAppRepairAdvice()}`,
    TOO_MANY_OPEN_FILES: 'Too many files are open on this device. Close some apps, then try again.',
    RECORDER_EXITED: 'The recorder stopped before it was ready. Try again. If that does not help, restart AvaNevis.',
  });
  const START_UNKNOWN = 'Recording did not start, for an unknown reason. Refresh the audio devices or restart AvaNevis, then try again.';

  const SETTING_UP_STATES = new Set(['checking-device', 'downloading', 'verifying', 'waiting-for-validation', 'validating']);

  /** The engine of a saved request, or '' when it is not one that this version knows. */
  function getRequestEngineLabel(request) {
    if (request?.engine === ENGINE_PARAKEET) return 'Parakeet v3';
    if (request?.engine === 'tinyasr') return 'TinyASR';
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
        return 'Audio only, not transcribed.';
      case 'not-queued':
        return 'Transcription did not start.';
      case 'ready':
        return transcript.noSpeech === true ? 'No speech was heard in this recording.' : 'Transcript ready.';
      case 'failed':
        return 'Transcription failed.';
      default:
        return '';
    }
  }

  /** The parts of the result line for a recording that is in History. What is not known is left out. */
  function describeSavedRecording({ endedEarly = false, endReason = '', hasErrors = false, errorReason = '', durationSeconds = 0, transcript = null } = {}) {
    const seconds = Number(durationSeconds);
    return {
      title: `${endedEarly ? 'Recording ended early and was saved' : 'Recording saved'}${hasErrors ? ' with errors' : ''}`,
      duration: Number.isFinite(seconds) && seconds >= 1 ? formatElapsedDuration(seconds) : '',
      // What went wrong comes first, and is not said again as the reason why it ended early.
      details: [...new Set([errorReason, endedEarly ? END_REASONS.get(endReason) : ''].filter(Boolean)), describeTranscript(transcript)].filter(Boolean),
    };
  }

  /**
   * The plain reason of a failed stop or save, or '' when this version knows none, and the raw text, which only
   * goes to the log and behind Details. `failure` is an error, a text or an answer of main with a code.
   */
  function describeRecordingReason(failure) {
    const { known, message, details } = describeError(failure, {
      sentences: Object.fromEntries(FAILURE_REASONS), texts: [...fileFaultTexts(STOP_FAULTS), ...STOP_TEXTS],
    });
    return { reason: known ? message : '', details };
  }

  /** As above, for a recording that ended early or failed. A lost source says more than the code. */
  function describeFailureReason(failure, endReason = '') {
    return END_REASONS.get(endReason) || describeRecordingReason(failure).reason;
  }

  /** The system notification of a failed recording. A recording that History refused is told in words written for a person. */
  function describeFailureNotice(failure = {}) {
    if (failure.code === 'RECORDING_HISTORY_SAVE_FAILED') return failure.message;
    return [describeFailureReason(failure, failure.code), 'Open AvaNevis to see the result.'].filter(Boolean).join(' ');
  }

  function getStartSentence(cause, hostFamily) {
    if (cause === 'MIC_START_FAILED') {
      return `The microphone could not be opened. Check that it is connected, ${MICROPHONE_CHECKS[hostFamily] || MICROPHONE_CHECKS.linux}, then try again.`;
    }
    const sentences = getStartSentences();
    return Object.hasOwn(sentences, cause) ? sentences[cause] : '';
  }

  /**
   * Why a start failed and what to do. `failure` is the answer of main, whose `reason` is the code of the cause,
   * or an error. `needsPermission` is true when only System Settings can help.
   * An answer that is not about the recorder is a refusal of main, which is written for a person.
   */
  function describeStartFailure(failure, hostFamily) {
    if (failure?.success === false && failure.code !== 'STARTUP_FAILED' && !failure.reason && failure.message) {
      return { message: `Recording did not start. ${failure.message}`, details: '', needsPermission: false };
    }
    const cause = String(failure?.reason || '');
    const fault = describeError(failure?.message || '', { texts: fileFaultTexts(getStartFaults()) });
    const sentence = fault.known ? fault.message : getStartSentence(cause, hostFamily);
    return {
      message: sentence ? `Recording did not start. ${sentence}` : START_UNKNOWN,
      details: fault.details,
      needsPermission: cause === 'PERMISSION_DENIED',
    };
  }

  /** What a warning of the recorder says to a person. The text of a desktop warning can hold an exception or device ID. */
  function describeRecordingWarning({ code, message, help } = {}, lostDesktopCodes) {
    if (lostDesktopCodes.has(code)) return help || 'Desktop audio is no longer recorded.';
    if (typeof code === 'string' && code.startsWith('DESKTOP_') && help) return help;
    return [message, help].filter(Boolean).join(' ');
  }

  /**
   * Why the next recording gets no transcript, or '' when it gets one and while that is not known. `status` is the one that Start checks
   * (getParakeetRecordStatus). When the engine is not ready, Start offers a recording of audio only.
   * `canSetUp` is false when Settings has no way to set up the chosen engine.
   */
  function describeNextStop(status, { canSetUp = true } = {}) {
    if (!isParakeetStatusKnown(status) || status.status === 'checking') return '';
    const label = status.engineLabel || 'Parakeet v3';
    if (!shouldShowPreRecordParakeetPrompt(status)) return '';
    if (status.status === 'unsupported' && !status.readyEngineLabel) return 'After you stop, the audio is saved on this device. It is not transcribed.';
    return `After you stop, the recording is saved without a transcript. ${describeMissingEngine(status, label, canSetUp)}`;
  }

  function describeMissingEngine({ status, engine, readyEngineLabel, languageLabel }, label, canSetUp) {
    if (SETTING_UP_STATES.has(status)) return `${label} is still being set up.`;
    if (engine === 'tinyasr' && ['not-installed', 'repair-required'].includes(status)) {
      return `${status === 'not-installed' ? 'Download' : 'Repair'} ${label} to transcribe ${languageLabel}.`;
    }
    if (status === 'repair-required' || status === 'corrupt') return `Repair ${label} in Settings to transcribe it.`;
    if (status === 'device-unavailable' || status === 'error') return `Check ${label} in Settings to transcribe it.`;
    if (!canSetUp || status === 'unsupported') return `${readyEngineLabel ? `Switch to ${readyEngineLabel}` : 'Choose another transcription engine'} in Settings to transcribe it.`;
    return `Set up ${label}${readyEngineLabel ? ` or switch to ${readyEngineLabel}` : ''} in Settings to transcribe it.`;
  }

  return {
    END_REASONS, describeFailureNotice, describeFailureReason, describeNextStop, describeRecordingReason, describeRecordingWarning,
    describeSavedRecording, describeStartFailure, describeTranscript, resolveTranscriptOutcome,
  };
}));
