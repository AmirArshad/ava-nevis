(function attachRecordingStateHelpers(root) {
  function getRecordButtonAction(recordingState) {
    if (recordingState === 'idle') {
      return 'start';
    }

    if (recordingState === 'recording') {
      return 'stop';
    }

    return 'ignore';
  }

  /**
   * Discard is offered only while actively capturing or during countdown.
   * Once Stop is pressed (`stopping`) or discard is in flight (`cancelling`), hide it.
   */
  function shouldShowDiscardRecordingControl(recordingState) {
    return recordingState === 'recording'
      || recordingState === 'countdown'
      || recordingState === 'starting';
  }

  /**
   * True when an in-flight startRecording() should abort after start IPC returns.
   */
  function isStartRecordingResultDiscarded({
    discardRequested = false,
    startEpoch = 0,
    currentEpoch = 0,
    result = null,
  } = {}) {
    return Boolean(
      discardRequested
      || startEpoch !== currentEpoch
      || (result && result.cancelled)
      || (result && result.code === 'RECORDING_CANCELLED')
    );
  }

  /**
   * When Cancel won during a main idle gate wait, start may still return success.
   * Issue a compensating cancel for discard flag OR a stale start epoch so a late
   * spawn cannot become a hidden recording after a newer Start reset renderer state.
   */
  function shouldIssueCompensatingCancelAfterStart({
    discardRequested = false,
    startEpoch = 0,
    currentEpoch = 0,
    result = null,
  } = {}) {
    const staleEpoch = startEpoch !== currentEpoch;
    return Boolean(
      (discardRequested || staleEpoch)
      && result
      && result.success
      && !result.cancelled
    );
  }

  /**
   * Compensating cancel must confirm discard; rejection/false success is not "discarded".
   */
  function resolveCompensatingCancelOutcome(cancelResult) {
    if (cancelResult?.cancelled === true && cancelResult?.success !== false) {
      return { ok: true, confirmed: true };
    }
    return {
      ok: false,
      confirmed: false,
      message: cancelResult?.message
        || cancelResult?.error
        || 'Couldn’t confirm that the recording was discarded.',
      code: cancelResult?.code || null,
    };
  }

  /**
   * Electron ipcRenderer.invoke strips custom Error.code; match message text
   * (same pattern as isGpuRuntimeActionBusyError).
   */
  function isRecordingStopInProgressError(error) {
    const code = String(error && error.code ? error.code : '').toUpperCase();
    const message = String(error && error.message ? error.message : '').toUpperCase();
    return code === 'RECORDING_STOP_IN_PROGRESS'
      || message.includes('RECORDING_STOP_IN_PROGRESS')
      || message.includes('ALREADY STOPPING AND CANNOT BE DISCARDED');
  }

  function isRecordingCancelFinalizedError(error) {
    const code = String(error && error.code ? error.code : '').toUpperCase();
    const message = String(error && error.message ? error.message : '').toUpperCase();
    return code === 'RECORDING_CANCEL_FINALIZED'
      || message.includes('RECORDING_CANCEL_FINALIZED')
      || message.includes('PRODUCED A SAVED AUDIO FILE INSTEAD OF DISCARDING');
  }

  /** Part of the audio is still on the disk. The message names the folder. */
  function isRecordingDiscardIncompleteError(error) {
    return String(error?.message || '').includes('The recording could not be fully deleted');
  }

  /**
   * Pure view model for the always-visible top-bar recording presence pill.
   * @returns {{ visible: boolean, label: string, timeText: string|null, modifier: string|null }}
   */
  function getRecordingPresenceView(
    recordingState,
    elapsedText,
    mutedSources,
    captureMode,
    options = {},
  ) {
    if (recordingState === 'recording') {
      const muteState = resolveRecordingMuteSummary(captureMode, mutedSources, options);
      let label = 'Recording';
      let modifier = 'recording';
      if (isNoAudioRecorded(captureMode, mutedSources, options)) {
        label = 'No audio being recorded';
        modifier = 'no-audio';
      } else if (muteState.allMuted) {
        label = 'Recording · Muted';
        modifier = 'recording-muted';
      } else if (muteState.micMuted) {
        label = 'Recording · Mic muted';
      } else if (muteState.desktopMuted) {
        label = 'Recording · Desktop muted';
      }
      return {
        visible: true,
        label,
        timeText: elapsedText || '00:00',
        modifier,
      };
    }

    if (recordingState === 'stopping') {
      return {
        visible: true,
        label: 'Finishing recording…',
        timeText: elapsedText || null,
        modifier: 'stopping',
      };
    }

    if (recordingState === 'cancelling') {
      return {
        visible: true,
        label: 'Discarding recording…',
        timeText: elapsedText || null,
        modifier: 'cancelling',
      };
    }

    return {
      visible: false,
      label: 'Recording',
      timeText: null,
      modifier: null,
    };
  }

  /**
   * Hydrated Stop & Transcribe uses the same stop IPC as a live renderer.
   * It must not depend on transient fields that only the original renderer held
   * (countdown handles, in-memory visualizer buffers, etc.). Settings already
   * in localStorage (model size, language, devices) remain available.
   */
  function canHydratedRendererStopRecording(mainCaptureState) {
    return Boolean(
      mainCaptureState
      && mainCaptureState.state === 'recording'
      && Number.isInteger(mainCaptureState.sessionId),
    );
  }

  const CAPTURE_MODES = ['mic-and-desktop', 'mic-only', 'desktop-only'];
  const DEFAULT_CAPTURE_MODE = 'mic-and-desktop';

  /**
   * Closed renderer-side mirror of the main-process capture-mode contract.
   * Unknown/absent values normalize to the two-source default so presentation
   * can never invent a single-source view for a dual-source recording.
   */
  function normalizeCaptureMode(captureMode) {
    return CAPTURE_MODES.indexOf(captureMode) === -1 ? DEFAULT_CAPTURE_MODE : captureMode;
  }

  /**
   * Which sources a capture mode actually records. Drives device validation,
   * the visualizer tracks, and status copy so the UI never shows a dead meter
   * for a source that was never opened.
   */
  function getCaptureModeSources(captureMode) {
    const mode = normalizeCaptureMode(captureMode);
    return {
      mode,
      includeMic: mode !== 'desktop-only',
      includeDesktop: mode !== 'mic-only',
    };
  }

  function normalizeMutedSources(mutedSources) {
    return {
      mic: Boolean(mutedSources && mutedSources.mic),
      desktop: Boolean(mutedSources && mutedSources.desktop),
    };
  }

  function resolveRecordingMuteSummary(captureMode, mutedSources, options = {}) {
    const { includeMic, includeDesktop } = getCaptureModeSources(captureMode);
    const desktopDegraded = Boolean(options && options.desktopDegraded);
    const activeMic = includeMic;
    const activeDesktop = includeDesktop && !desktopDegraded;
    const normalized = normalizeMutedSources(mutedSources);
    const micMuted = activeMic && normalized.mic;
    const desktopMuted = activeDesktop && normalized.desktop;
    const anyMuted = micMuted || desktopMuted;
    const allMuted = anyMuted
      && (!activeMic || micMuted)
      && (!activeDesktop || desktopMuted);

    return {
      activeMic,
      activeDesktop,
      micMuted,
      desktopMuted,
      anyMuted,
      allMuted,
    };
  }

  function isAllActiveRecordingSourcesMuted(captureMode, mutedSources, options = {}) {
    return resolveRecordingMuteSummary(captureMode, mutedSources, options).allMuted;
  }

  /**
   * Whether a source that is lost leaves nothing that records: a microphone that is shown as lost, or desktop audio that
   * failed beside a muted microphone. A mute alone is not a loss.
   */
  function isNoAudioRecorded(captureMode, mutedSources, { micLost = false, desktopFailed = false, ...options } = {}) {
    const { activeMic, activeDesktop, micMuted, desktopMuted } = resolveRecordingMuteSummary(captureMode, mutedSources, options);
    if (desktopFailed && options.desktopDegraded && micMuted && !activeDesktop) return true;
    return Boolean(micLost) && activeMic && !micMuted && (!activeDesktop || desktopMuted);
  }

  /**
   * Recording status pill copy that names the sources actually being captured
   * and surfaces active mute states so silent recordings are unmistakable.
   * With `micLost` the Record card says what is recorded, and this text names no source.
   * It says so when nothing is recorded at all.
   */
  function getRecordingSourceStatusText(captureMode, mutedSources, options = {}) {
    const {
      activeMic,
      activeDesktop,
      micMuted,
      desktopMuted,
      allMuted,
    } = resolveRecordingMuteSummary(captureMode, mutedSources, options);

    if (isNoAudioRecorded(captureMode, mutedSources, options)) {
      return 'No audio being recorded';
    }
    if (allMuted) {
      return 'Recording muted (silence)…';
    }
    if (options.micLost && activeMic && !micMuted) {
      return 'Recording…';
    }
    if (activeMic && activeDesktop) {
      if (micMuted) {
        return 'Recording desktop audio (mic muted)…';
      }
      if (desktopMuted) {
        return 'Recording mic (desktop muted)…';
      }
      return 'Recording mic + desktop audio…';
    }
    return activeMic ? 'Recording mic only…' : 'Recording desktop audio only…';
  }

  /**
   * Pure view model for an individual source mute button inside `#audio-visualizer`.
   */
  function getSourceMuteButtonView({
    source = 'mic',
    muted = false,
    available = true,
    disabled = false,
    pending = false,
    lost = false,
  } = {}) {
    const isMic = source === 'mic';
    const subjectLower = isMic ? 'microphone' : 'desktop audio';
    const subjectTitle = isMic ? 'Microphone' : 'Desktop audio';
    const shortSubject = isMic ? 'mic' : 'desktop';
    const shortTitle = isMic ? 'Mic' : 'Desktop';
    const isAvailable = Boolean(available);
    const isMuted = isAvailable && Boolean(muted);
    const isPending = isAvailable && Boolean(pending);
    const isDisabled = Boolean(disabled) || isPending || !isAvailable;

    let label;
    let ariaLabel;
    let canvasAriaLabel;
    let tone;
    if (!isAvailable) {
      label = `${shortTitle} unavailable`;
      ariaLabel = `${subjectTitle} unavailable`;
      canvasAriaLabel = `${subjectTitle} input unavailable`;
      tone = 'unavailable';
    } else if (isMuted) {
      label = `Unmute ${shortSubject}`;
      ariaLabel = `Unmute ${subjectLower}`;
      canvasAriaLabel = `${subjectTitle} muted`;
      tone = 'muted';
    } else {
      label = `Mute ${shortSubject}`;
      ariaLabel = `Mute ${subjectLower}`;
      canvasAriaLabel = lost
        ? `${subjectTitle} input level: no audio arriving`
        : `Live ${subjectLower} input level`;
      tone = 'active';
    }

    return {
      disabled: isDisabled,
      pressed: isMuted,
      pending: isPending,
      label,
      ariaLabel,
      title: ariaLabel,
      canvasAriaLabel,
      tone,
    };
  }

  /**
   * Keyboard contract for the record-source disclosure menu.
   *
   * Pure so it can be tested without a DOM. Returns one of:
   * - `{ action: 'none' }`                          leave the event alone
   * - `{ action: 'close', restoreFocus: true }`     dismiss, focus the toggle
   * - `{ action: 'focus', focusIndex: n }`          move focus within the menu
   *
   * `preventDefault` is true whenever the menu consumes the key.
   */
  function resolveRecordModeMenuKeyAction({
    key,
    itemCount = 0,
    activeIndex = -1,
    isOpen = true,
  } = {}) {
    const none = { action: 'none', preventDefault: false };
    if (!isOpen || itemCount <= 0) {
      return none;
    }

    // Escape and Tab both dismiss and hand focus back to the toggle so the
    // surrounding tab order continues normally and no open menu is orphaned.
    if (key === 'Escape' || key === 'Tab') {
      return { action: 'close', restoreFocus: true, preventDefault: true };
    }

    if (key === 'Home') {
      return { action: 'focus', focusIndex: 0, preventDefault: true };
    }
    if (key === 'End') {
      return { action: 'focus', focusIndex: itemCount - 1, preventDefault: true };
    }

    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const step = key === 'ArrowDown' ? 1 : -1;
      // From "no active item", ArrowDown lands on the first entry and ArrowUp
      // on the last, then both wrap.
      const base = activeIndex < 0 ? (step === 1 ? -1 : 0) : activeIndex;
      const next = ((base + step) % itemCount + itemCount) % itemCount;
      return { action: 'focus', focusIndex: next, preventDefault: true };
    }

    return none;
  }

  const helpers = {
    normalizeCaptureMode,
    getCaptureModeSources,
    normalizeMutedSources,
    resolveRecordingMuteSummary,
    isAllActiveRecordingSourcesMuted,
    getRecordingSourceStatusText,
    isNoAudioRecorded,
    getSourceMuteButtonView,
    resolveRecordModeMenuKeyAction,
    getRecordButtonAction,
    getRecordingPresenceView,
    shouldShowDiscardRecordingControl,
    isStartRecordingResultDiscarded,
    shouldIssueCompensatingCancelAfterStart,
    resolveCompensatingCancelOutcome,
    isRecordingStopInProgressError,
    isRecordingCancelFinalizedError,
    isRecordingDiscardIncompleteError,
    canHydratedRendererStopRecording,
  };

  if (typeof module === 'object' && module.exports) {
    module.exports = helpers;
  }

  root.recordingStateHelpers = helpers;
})(typeof globalThis !== 'undefined' ? globalThis : this);
