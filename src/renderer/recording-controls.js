// The Record button, mute, the recording mode menu, the timer and the recording state.

const micVisualizerTrackEl = document.getElementById('mic-visualizer-track');
const desktopVisualizerTrackEl = document.getElementById('desktop-visualizer-track');
const micWaveformCanvas = document.getElementById('mic-waveform');
const desktopWaveformCanvas = document.getElementById('desktop-waveform');
const timer = document.getElementById('timer');
const recordingPresenceEl = document.getElementById('recording-presence');
const recordingPresenceLabel = document.getElementById('recording-presence-label');
const recordingPresenceTime = document.getElementById('recording-presence-time');
const muteToggleInFlight = { mic: false, desktop: false };
let timerInterval = null;
let recordingPresencePollTimer = null;
let recordingHydrationFailed = false; // Prior capture probe failed; next success logs recovery
let pausedWarningShown = false; // The heartbeat was lost and no levels have come since
let hydratedCaptureState = false; // ensureRecordingHydration ran to completion; false allows retry

function handleMacOSPermissionFailure(permissionStatus) {
  const missingMicrophone = permissionStatus?.missingMicrophone;
  const missingScreenRecording = permissionStatus?.missingScreenRecording;
  const missingDesktopAudio = permissionStatus?.missingDesktopAudio;

  if (!missingMicrophone && !missingScreenRecording && !missingDesktopAudio) {
    return false;
  }

  const needsNewerMacOS = permissionStatus?.desktopAudioNeedsNewerMacOS;
  if (missingDesktopAudio && !missingMicrophone && !missingScreenRecording) {
    alert(needsNewerMacOS
      ? 'Recording did not start. Recording desktop audio needs macOS 13 or later.\n\nUpdate macOS, or record the microphone only.'
      : 'Recording did not start. The part of AvaNevis that records desktop audio is missing or does not work on this Mac.\n\n'
        + 'Reinstall AvaNevis, or record the microphone only.');
    return true;
  }

  let message = 'Recording cannot start until macOS permissions are granted.\n\n';

  if (missingMicrophone) {
    message += '- Grant Microphone access in System Settings > Privacy & Security > Microphone\n';
  }

  if (missingScreenRecording) {
    message += '- Grant Screen Recording access in System Settings > Privacy & Security > Screen Recording\n';
    message += '- Restart AvaNevis after granting Screen Recording access\n';
  }

  if (missingDesktopAudio) {
    message += needsNewerMacOS
      ? '- Update macOS to record desktop audio (macOS 13 or later is needed), or record the microphone only\n'
      : '- Reinstall AvaNevis, or record the microphone only\n';
  }

  message += '\nOpen System Settings now?';

  const shouldOpenSettings = confirm(message);
  if (shouldOpenSettings && permissionStatus.settingsTarget) {
    window.electronAPI.openSystemSettings(permissionStatus.settingsTarget);
  }

  return true;
}

// Handle record button click
function handleRecordButtonClick() {
  switch (getRecordButtonAction(recordingState)) {
    case 'start':
      if (!isRecordingCommandAdmitted('start')) {
        return;
      }
      startRecording(typeof getDefaultCaptureMode === 'function' ? getDefaultCaptureMode() : 'mic-and-desktop');
      break;
    case 'stop':
      if (!isRecordingCommandAdmitted('stop')) {
        return;
      }
      stopRecording();
      break;
    default:
      break;
  }
}

// Set recording state and update UI
function cancelActiveCountdown() {
  if (typeof activeCountdownCancel === 'function') {
    activeCountdownCancel();
    activeCountdownCancel = null;
  }
}

function resetActiveRecordingMuteState() {
  activeRecordingMutedSources = { mic: false, desktop: false };
  activeDesktopDegraded = false;
  muteToggleInFlight.mic = false;
  muteToggleInFlight.desktop = false;
}

function applySourceMuteButtonView(button, trackEl, canvasEl, view) {
  if (button) {
    button.disabled = view.disabled;
    button.setAttribute('aria-pressed', String(view.pressed));
    button.setAttribute('aria-label', view.ariaLabel);
    button.title = view.title;
    if (button.classList && typeof button.classList.toggle === 'function') {
      button.classList.toggle('is-muted', view.pressed);
      button.classList.toggle('is-pending', Boolean(view.pending));
      button.classList.toggle('is-unavailable', view.tone === 'unavailable');
    }
    const actionLabel = typeof button.querySelector === 'function'
      ? button.querySelector('.track-mute-action')
      : null;
    if (actionLabel && typeof view.label === 'string') {
      actionLabel.textContent = view.label;
    }
    const unmutedIcon = typeof button.querySelector === 'function'
      ? button.querySelector('.icon-unmuted')
      : null;
    const mutedIcon = typeof button.querySelector === 'function'
      ? button.querySelector('.icon-muted')
      : null;
    const setIconHidden = (iconEl, hidden) => {
      if (!iconEl) return;
      if (typeof iconEl.toggleAttribute === 'function') {
        iconEl.toggleAttribute('hidden', Boolean(hidden));
      } else if (typeof iconEl.setAttribute === 'function' && typeof iconEl.removeAttribute === 'function') {
        if (hidden) iconEl.setAttribute('hidden', '');
        else iconEl.removeAttribute('hidden');
      } else {
        iconEl.hidden = Boolean(hidden);
      }
    };
    setIconHidden(unmutedIcon, view.pressed);
    setIconHidden(mutedIcon, !view.pressed);
  }
  if (trackEl && trackEl.classList && typeof trackEl.classList.toggle === 'function') {
    trackEl.classList.toggle('is-muted', view.pressed);
  }
  // Only a new label: a screen reader can read one again that is written again.
  if (canvasEl && typeof canvasEl.setAttribute === 'function' && canvasEl.getAttribute?.('aria-label') !== view.canvasAriaLabel) {
    canvasEl.setAttribute('aria-label', view.canvasAriaLabel);
  }
}

function syncSourceMuteControlsUI() {
  // First, because no text calls the microphone recorded or live while it is shown as lost.
  if (typeof refreshSourceLoss === 'function') refreshSourceLoss();
  const lostSources = typeof getLostSources === 'function' ? getLostSources() : { desktopDegraded: activeDesktopDegraded };
  const { includeMic, includeDesktop } = getCaptureModeSources(activeCaptureMode);
  const isCapturingNow = recordingState === 'recording' && !isCaptureEnded();
  const canToggle = isCapturingNow
    && Number.isInteger(activeRecordingSessionId)
    && !rendererQuitCommitted;

  const micAvailable = includeMic;
  const desktopAvailable = includeDesktop && !activeDesktopDegraded;

  const micView = getSourceMuteButtonView({
    source: 'mic',
    muted: activeRecordingMutedSources.mic,
    available: micAvailable,
    disabled: !canToggle || muteToggleInFlight.mic,
    pending: Boolean(canToggle && muteToggleInFlight.mic),
    lost: lostSources.micLost,
  });
  const desktopView = getSourceMuteButtonView({
    source: 'desktop',
    muted: activeRecordingMutedSources.desktop,
    available: desktopAvailable,
    disabled: !canToggle || muteToggleInFlight.desktop,
    pending: Boolean(canToggle && muteToggleInFlight.desktop),
  });

  applySourceMuteButtonView(micMuteBtn, micVisualizerTrackEl, micWaveformCanvas, micView);
  applySourceMuteButtonView(desktopMuteBtn, desktopVisualizerTrackEl, desktopWaveformCanvas, desktopView);

  if (audioVisualizer && typeof audioVisualizer.setSourceMuted === 'function' && isCapturingNow) {
    audioVisualizer.setSourceMuted('mic', micView.pressed);
    audioVisualizer.setSourceMuted('desktop', desktopView.pressed);
  }

  if (isCapturingNow) {
    if (statusText) {
      statusText.textContent = getRecordingSourceStatusText(
        activeCaptureMode,
        activeRecordingMutedSources,
        lostSources,
      );
    }
    if (statusIndicator && statusIndicator.classList) {
      const allMuted = isAllActiveRecordingSourcesMuted(
        activeCaptureMode,
        activeRecordingMutedSources,
        { desktopDegraded: activeDesktopDegraded },
      );
      if (allMuted) {
        statusIndicator.classList.add('muted');
      } else {
        statusIndicator.classList.remove('muted');
      }
    }
  }

  updateRecordingPresenceUI();
}

function applyAuthoritativeMuteState(mutedSources, { desktopDegraded } = {}) {
  const normalized = normalizeMutedSources(mutedSources);
  if (typeof desktopDegraded === 'boolean') {
    activeDesktopDegraded = desktopDegraded;
  }
  activeRecordingMutedSources = {
    mic: normalized.mic,
    desktop: activeDesktopDegraded ? false : normalized.desktop,
  };
  syncSourceMuteControlsUI();
}

async function toggleRecordingSourceMute(source) {
  if (source !== 'mic' && source !== 'desktop') {
    return;
  }
  if (
    recordingState !== 'recording'
    || !Number.isInteger(activeRecordingSessionId)
    || rendererQuitCommitted
    || muteToggleInFlight[source]
    || typeof window.electronAPI?.setRecordingSourceMute !== 'function'
  ) {
    return;
  }

  const { includeMic, includeDesktop } = getCaptureModeSources(activeCaptureMode);
  const available = source === 'mic' ? includeMic : (includeDesktop && !activeDesktopDegraded);
  if (!available) {
    return;
  }

  const sessionId = activeRecordingSessionId;
  const nextMuted = !activeRecordingMutedSources[source];
  muteToggleInFlight[source] = true;
  syncSourceMuteControlsUI();

  try {
    const result = await window.electronAPI.setRecordingSourceMute({
      sessionId,
      source,
      muted: nextMuted,
    });
    if (activeRecordingSessionId !== sessionId || recordingState !== 'recording') {
      return;
    }
    if (result && result.success) {
      muteToggleInFlight[source] = false;
      applyAuthoritativeMuteState(
        result.mutedSources || { ...activeRecordingMutedSources, [source]: nextMuted },
      );
      return;
    }

    if (result?.code === 'RECORDING_SOURCE_UNAVAILABLE' && source === 'desktop') {
      activeDesktopDegraded = true;
      activeRecordingMutedSources = { ...activeRecordingMutedSources, desktop: false };
    }
    tellMuteFailed(source, nextMuted, result?.message || '');
  } catch (error) {
    if (activeRecordingSessionId !== sessionId || recordingState !== 'recording') {
      return;
    }
    tellMuteFailed(source, nextMuted, stripIpcErrorPrefix(String(error?.message || error)));
  } finally {
    if (activeRecordingSessionId === sessionId && muteToggleInFlight[source]) {
      muteToggleInFlight[source] = false;
      syncSourceMuteControlsUI();
    }
  }
}

/** Main refused a mute or did not answer. The button jumps back, and that alone could be missed. */
function tellMuteFailed(source, muted, reason) {
  const name = source === 'mic' ? 'The microphone' : 'Desktop audio';
  if (source === 'desktop' && activeDesktopDegraded) {
    setTranscriptMessage('Desktop audio is no longer being recorded.', true, reason);
    return;
  }
  setTranscriptMessage(muted
    ? `${name} could not be muted and may still be recorded. Try again.`
    : `${name} could not be unmuted and may still be silent. Try again.`, true, reason);
}

function setPausedWarning(shown) {
  pausedWarningShown = shown;
  statusIndicator.style.backgroundColor = shown ? 'var(--warn)' : '';
  if (shown) {
    statusText.textContent = 'Warning: Recording may be paused';
    statusIndicator.classList.remove('no-audio');
  }
}

function setRecordingState(state) {
  const previousState = recordingState;
  if (pausedWarningShown) {
    setPausedWarning(false);
  }
  // Record and Stop must stay in reach.
  if (!['idle', 'initializing'].includes(state) && typeof hideModelUpdateWindow === 'function') hideModelUpdateWindow();
  if (state === 'idle') {
    cancelActiveCountdown();
    activeRecordingSessionId = null;
    recordingStartTime = null;
    frozenPresenceElapsedText = null;
    resetActiveRecordingMuteState();
    stopTimer();
    stopRecordingPresencePoll();
    if (timer) {
      timer.textContent = '00:00';
    }
  }

  recordingState = state;
  updateButtonUI();
  updateControlsState();
  syncSourceMuteControlsUI();
  if (!shouldShowDiscardRecordingControl(state)) {
    closeDiscardQuestion();
  }
  if (typeof renderUpdateUi === 'function') {
    renderUpdateUi();
  }
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  if (typeof notifyRecordingStateChange === 'function') {
    notifyRecordingStateChange(state, previousState);
  }

  // Capture returned to idle: re-query so a deferred once-per-launch prompt can claim.
  if (shouldRequeryRecoveryAfterCaptureIdle(previousState, state)) {
    void queryRecordingRecoveryState();
  }
}

function updateRecordingPresenceUI(elapsedTextOverride = null) {
  if (!recordingPresenceEl) {
    return;
  }

  const shownState = isCaptureEnded() ? 'stopping' : recordingState;
  let elapsedText = elapsedTextOverride;
  if (elapsedText == null) {
    if (shownState === 'stopping' || shownState === 'cancelling') {
      // Prefer a frozen clock; omit the time entirely when startedAt is unknown
      // so hydration does not invent a cosmetic 00:00.
      elapsedText = frozenPresenceElapsedText || null;
    } else if (recordingState === 'recording' && Number.isFinite(recordingStartTime)) {
      elapsedText = formatElapsedDuration(getRecordingElapsedMs() / 1000);
    } else if (recordingState === 'recording') {
      elapsedText = '00:00';
    } else {
      elapsedText = null;
    }
  }

  const view = getRecordingPresenceView(
    shownState,
    elapsedText,
    activeRecordingMutedSources,
    activeCaptureMode,
    typeof getLostSources === 'function' ? getLostSources() : { desktopDegraded: activeDesktopDegraded },
  );
  recordingPresenceEl.hidden = !view.visible;
  recordingPresenceEl.classList.remove('recording', 'recording-muted', 'is-all-muted', 'no-audio', 'stopping', 'cancelling');
  if (view.modifier) {
    recordingPresenceEl.classList.add(view.modifier);
  }
  if (view.modifier === 'recording-muted') {
    recordingPresenceEl.classList.add('is-all-muted');
  }
  // It is a live region, and this runs every second.
  if (recordingPresenceLabel && recordingPresenceLabel.textContent !== view.label) {
    recordingPresenceLabel.textContent = view.label;
  }
  if (recordingPresenceTime) {
    if (view.timeText) {
      recordingPresenceTime.hidden = false;
      recordingPresenceTime.textContent = view.timeText;
    } else {
      recordingPresenceTime.hidden = true;
    }
  }

  updateRecordingRecoveryBanner();
  applyRecoveryPromptView();
}

// Update button appearance based on state
function updateDiscardRecordingButtonVisibility() {
  if (!discardRecordingBtn) {
    return;
  }
  const show = shouldShowDiscardRecordingControl(recordingState) && !isCaptureEnded();
  discardRecordingBtn.hidden = !show;
  discardRecordingBtn.disabled = !show;
}

function updateButtonUI() {
  const button = recordBtn;
  const icon = button.querySelector('.button-icon');
  const text = button.querySelector('.button-text');

  // Remove all state classes
  button.className = 'record-button';

  switch (recordingState) {
    case 'initializing':
      button.classList.add('processing');
      button.disabled = true;
      icon.textContent = '';
      text.textContent = getRecordButtonLabel('initializing') || 'Starting…';
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = 'Starting…';
      break;

    case 'starting':
      button.classList.add('processing');
      button.disabled = true;
      icon.textContent = '';
      text.textContent = getRecordButtonLabel('starting') || 'Starting…';
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = 'Running checks…';
      break;

    case 'idle':
      button.classList.add('idle');
      button.disabled = false;
      icon.textContent = '▶';
      text.textContent = getRecordButtonLabel('idle');
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = getIdleStatusPillText(transcriptionQueueState);
      break;

    case 'recording': {
      button.classList.add('recording');
      button.disabled = false;
      icon.textContent = '■';
      text.textContent = getRecordButtonLabel('recording');
      if (typeof isCaptureEnded === 'function' && isCaptureEnded()) {
        statusIndicator.classList.remove('recording');
        statusIndicator.classList.remove('muted');
        statusText.textContent = 'Desktop audio was lost. Saving the recording…';
        break;
      }
      statusIndicator.classList.add('recording');
      const mutedSources = typeof activeRecordingMutedSources === 'object' && activeRecordingMutedSources
        ? activeRecordingMutedSources
        : { mic: false, desktop: false };
      const desktopDegraded = typeof activeDesktopDegraded === 'boolean' ? activeDesktopDegraded : false;
      const allMuted = typeof isAllActiveRecordingSourcesMuted === 'function'
        ? isAllActiveRecordingSourcesMuted(activeCaptureMode, mutedSources, { desktopDegraded })
        : false;
      if (allMuted) {
        statusIndicator.classList.add('muted');
      } else {
        statusIndicator.classList.remove('muted');
      }
      statusText.textContent = getRecordingSourceStatusText(
        activeCaptureMode,
        mutedSources,
        typeof getLostSources === 'function' ? getLostSources() : { desktopDegraded },
      );
      lastStopProgressMessage = '';
      break;
    }

    case 'stopping':
      button.classList.add('processing');
      button.disabled = true;
      icon.textContent = '';
      text.textContent = getRecordButtonLabel('stopping', lastStopProgressMessage);
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = lastStopProgressMessage || 'Saving recording…';
      break;

    case 'cancelling':
      button.classList.add('processing');
      button.disabled = true;
      icon.textContent = '';
      text.textContent = 'Discarding…';
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = 'Discarding recording…';
      break;

    case 'countdown':
      button.classList.add('processing'); // Use processing style (grey)
      button.disabled = true;
      icon.textContent = '';
      // The recorder can be slower than the countdown. Nothing is recorded until it has begun.
      text.textContent = countdownValue > 0 ? `Starting in ${countdownValue}...` : 'Still starting…';
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = countdownValue > 0 ? 'Preparing…' : 'Still starting…';
      break;

    default:
      // Legacy `transcribing` must not block Start (PR2 unlock).
      button.classList.add('idle');
      button.disabled = false;
      icon.textContent = '▶';
      text.textContent = getRecordButtonLabel('idle');
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = getIdleStatusPillText(transcriptionQueueState);
      break;
  }

  updateDiscardRecordingButtonVisibility();
  if (!recordingHydrated || rendererQuitCommitted) {
    button.disabled = true;
  }
}

function getRecordModeMenuItems() {
  if (!recordModeMenu) {
    return [];
  }
  return [...recordModeMenu.querySelectorAll('[role="menuitem"]')];
}

function openRecordModeMenu() {
  if (!recordModeToggle || !recordModeMenu || recordModeToggle.disabled) {
    return;
  }
  recordModeMenu.hidden = false;
  recordModeToggle.setAttribute('aria-expanded', 'true');
  getRecordModeMenuItems()[0]?.focus();
}

/**
 * Close the record-source menu. `restoreFocus` returns focus to the disclosure
 * button for keyboard/activation dismissals; it is skipped for click-away and
 * blur so we never steal focus from wherever the user actually went.
 */
function closeRecordModeMenu({ restoreFocus = false } = {}) {
  if (!recordModeToggle || !recordModeMenu || recordModeMenu.hidden) {
    return;
  }
  recordModeMenu.hidden = true;
  recordModeToggle.setAttribute('aria-expanded', 'false');
  if (restoreFocus && !recordModeToggle.disabled) {
    recordModeToggle.focus();
  }
}

// Update other controls based on state
function updateControlsState() {
  const isBusy = recordingState !== 'idle' && recordingState !== 'initializing';
  const lifecycleBlocked = !recordingHydrated || rendererQuitCommitted;

  micSelect.disabled = isBusy || isInitializing || lifecycleBlocked;
  const setupMicSelect = document.getElementById('onboarding-mic-select');
  if (setupMicSelect) setupMicSelect.disabled = micSelect.disabled;
  desktopSelect.disabled = isBusy || isInitializing || lifecycleBlocked;
  // Until Stop the running recording can still take another language.
  languageSelect.disabled = (isBusy && !canChangeRunningLanguage()) || isInitializing || lifecycleBlocked;
  refreshBtn.disabled = isBusy || isInitializing || lifecycleBlocked;
  if (recordModeToggle) {
    recordModeToggle.disabled = isBusy || isInitializing || lifecycleBlocked;
    if (recordModeToggle.disabled) {
      // Never leave an actionable menu open once the lifecycle leaves idle.
      closeRecordModeMenu({ restoreFocus: false });
    }
  }
  if (typeof updateMicPreflightControlsVisibility === 'function') {
    updateMicPreflightControlsVisibility();
  }
}

/** When the page learned the start of the running recording: its length then, and a clock that nobody can set. */
let recordingClock = null;

/** How long the recording runs. A computer clock that is set meanwhile does not change it. */
function getRecordingElapsedMs() {
  if (!Number.isFinite(recordingStartTime)) return 0;
  if (recordingClock?.startedAt !== recordingStartTime) {
    recordingClock = { startedAt: recordingStartTime, elapsedMs: Math.max(0, Date.now() - recordingStartTime), at: performance.now() };
  }
  return recordingClock.elapsedMs + performance.now() - recordingClock.at;
}

/** The length that stays in sight while the recording is saved or discarded. */
function freezePresenceClock() {
  if (Number.isFinite(recordingStartTime)) frozenPresenceElapsedText = formatElapsedDuration(getRecordingElapsedMs() / 1000);
}

// Timer functions
function startTimer() {
  stopTimer();
  const renderElapsed = () => {
    const elapsedText = formatElapsedDuration(getRecordingElapsedMs() / 1000);
    if (timer) {
      timer.textContent = elapsedText;
    }
    if (recordingState === 'recording') {
      updateRecordingPresenceUI(elapsedText);
    }
  };
  renderElapsed();
  timerInterval = setInterval(renderElapsed, 1000);
}

function stopTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

function stopRecordingPresencePoll() {
  if (recordingPresencePollTimer) {
    clearInterval(recordingPresencePollTimer);
    recordingPresencePollTimer = null;
  }
}

const HYDRATION_RETRY_MS = 5000;

// Runs the shipped init hydration composition: one-shot guard, capture probe,
// recovery discovery (never gating), admission flag, and control refresh.
async function ensureRecordingHydration() {
  if (hydratedCaptureState) {
    return;
  }
  hydratedCaptureState = true;
  try {
    if (!audioVisualizer) {
      audioVisualizer = new AudioVisualizer();
    }
    setupEventListeners();
    setupRecordingRecoveryUi();
    const captureHydrated = await hydrateRecordingStateFromMain();
    try {
      await queryRecordingRecoveryState();
    } catch (recoveryError) {
      // Recovery discovery must never gate capture: recording controls stay
      // driven by the authoritative capture probe alone. Recovery retries
      // through its banner/refresh path.
      console.error('Failed to query recording recovery state:', recoveryError);
      addLog(`Could not check for interrupted recordings: ${recoveryError.message}`, 'warning');
    }
    if (!captureHydrated) {
      hydratedCaptureState = false;
      if (!recordingHydrationFailed) {
        addLog('Could not confirm whether a recording is in progress. Recording stays unavailable until the state can be confirmed.', 'error');
      }
      recordingHydrationFailed = true;
      setTimeout(() => { void ensureRecordingHydration(); }, HYDRATION_RETRY_MS);
      if (typeof statusText !== 'undefined' && statusText) {
        statusText.textContent = 'Recording state not known. Restart AvaNevis.';
      }
      return;
    }
    recordingHydrated = true;
    if (recordingHydrationFailed) {
      recordingHydrationFailed = false;
      addLog('Recording state confirmed. Ready to record.');
    }
    updateButtonUI();
    updateControlsState();
    // The engine can be known already, and then nothing else draws this line soon.
    if (typeof renderNextStopHint === 'function') renderNextStopHint();
    // The recording can have ended while the window was loaded again.
    if (recordingState === 'idle') endUsedRecordLanguage();
  } catch (hydrateError) {
    console.error('Failed to hydrate recording state:', hydrateError);
    hydratedCaptureState = false;
  }
}

async function hydrateRecordingStateFromMain() {
  if (!window.electronAPI?.getRecordingState) {
    return false;
  }

  let mainState;
  try {
    mainState = await window.electronAPI.getRecordingState();
  } catch (error) {
    console.error('Failed to hydrate recording state from main:', error);
    return false;
  }

  if (!mainState || mainState.state === 'idle') {
    return true;
  }

  if (mainState.state === 'recording' && canHydratedRendererStopRecording(mainState)) {
    showRecordingFromMain(mainState);
    addLog('Resumed an in-progress recording after window reload.');
    return true;
  }

  if (mainState.state === 'starting' || mainState.state === 'stopping' || mainState.state === 'cancelling') {
    activeRecordingSessionId = Number.isInteger(mainState.sessionId) ? mainState.sessionId : null;
    recordingStartTime = Number.isFinite(mainState.startedAt) ? mainState.startedAt : null;
    if (mainState.state !== 'starting') freezePresenceClock();
    activeCaptureMode = normalizeCaptureMode(mainState.captureMode);
    setRecordingState(mainState.state);
    startRecordingPresencePoll();
    return true;
  }

  return true;
}

/** Shows a recording that main reports, for a window that did not start it or had lost sight of it. */
function showRecordingFromMain(mainState) {
  captureEndedEpoch = null;
  activeRecordingSessionId = mainState.sessionId;
  recordingStartTime = Number(mainState.startedAt) || Date.now();
  frozenPresenceElapsedText = null;
  // Main owns the authoritative capture mode; without it a hydrated renderer
  // would show a dead meter and "mic + system audio" for a single-source run.
  activeCaptureMode = normalizeCaptureMode(mainState.captureMode);
  activeRecordingMutedSources = normalizeMutedSources(mainState.mutedSources);
  activeDesktopDegraded = Boolean(mainState.desktopDegraded);
  if (mainState.desktopFailed) desktopProblemSessionId = mainState.sessionId;
  setRecordingState('recording');
  takeRunningRecordLanguage(mainState.transcriptionSelection);
  startTimer();
  if (audioVisualizer) {
    audioVisualizer.start(activeCaptureMode);
  }
  syncSourceMuteControlsUI();
}

/**
 * After a stop or cancel that failed: the recorder may still run, so main decides what is shown.
 * While main is busy or does not answer, the screen keeps `busyState` and asks again.
 */
async function showStateAfterFailedCommand(busyState) {
  let mainState = null;
  try {
    mainState = await window.electronAPI.getRecordingState();
  } catch (error) {
    console.warn('Could not read the recording state after a failed command:', error);
  }
  if (mainState?.state === 'idle') {
    setRecordingState('idle');
    return;
  }
  if (mainState?.state === 'recording') {
    showRecordingFromMain(mainState);
    return;
  }
  setRecordingState(['stopping', 'cancelling'].includes(mainState?.state) ? mainState.state : busyState);
  startRecordingPresencePoll();
}

function startRecordingPresencePoll() {
  stopRecordingPresencePoll();
  // While main does not answer, one question waits. More would all be answered at once.
  let waiting = false;
  const timer = setInterval(async () => {
    if (waiting) {
      return;
    }
    if (!window.electronAPI?.getRecordingState) {
      stopRecordingPresencePoll();
      return;
    }
    if (
      recordingState !== 'starting'
      && recordingState !== 'stopping'
      && recordingState !== 'cancelling'
    ) {
      stopRecordingPresencePoll();
      return;
    }

    let mainState;
    waiting = true;
    try {
      mainState = await window.electronAPI.getRecordingState();
    } catch (error) {
      console.warn('Recording state poll failed:', error);
      return;
    } finally {
      waiting = false;
    }

    if (!mainState || recordingPresencePollTimer !== timer) {
      return;
    }

    if (mainState.state === 'recording') {
      stopRecordingPresencePoll();
      showRecordingFromMain(mainState);
      addLog('The recording is active.');
      return;
    }

    if (mainState.state === 'idle' && (recordingState === 'stopping' || recordingState === 'cancelling')) {
      const wasCancelling = recordingState === 'cancelling';
      stopRecordingPresencePoll();
      setRecordingState('idle');
      if (wasCancelling) {
        // Main also becomes idle when the recorder was killed before it could discard anything.
        const message = 'Recording ended. If the audio was not discarded, AvaNevis will offer to recover it.';
        addLog(message, 'warning');
        setTranscriptMessage(message, false);
        return;
      }
      addLog('The recording has finished. Refreshing Library…');
      try {
        await lookForRecording(startRecordingEpoch, { audioKept: false });
      } catch (error) {
        console.warn('History refresh after hydrated stop failed:', error);
      }
      return;
    }

    if (mainState.state === 'idle' && recordingState === 'starting') {
      stopRecordingPresencePoll();
      setRecordingState('idle');
    }
  }, 1000);
  recordingPresencePollTimer = timer;
}

function getDefaultCaptureMode() {
  if (typeof normalizeSettingsPreferences === 'function') {
    return normalizeSettingsPreferences(loadSettings()).defaultCaptureMode;
  }
  return 'mic-and-desktop';
}

/** The record button, its capture mode menu and the discard button. */
function setupRecordButtonListeners() {
  ensureRecordCardLines();
  recordBtn.addEventListener('click', handleRecordButtonClick);
  if (recordModeToggle && recordModeMenu) {
    recordModeToggle.addEventListener('click', () => {
      if (recordingState !== 'idle') return;
      if (recordModeMenu.hidden) {
        openRecordModeMenu();
      } else {
        closeRecordModeMenu({ restoreFocus: true });
      }
    });

    // Escape must work with focus on the toggle too, not only inside the menu.
    recordModeToggle.addEventListener('keydown', (event) => {
      if (recordModeMenu.hidden) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRecordModeMenu({ restoreFocus: true });
      }
    });

    recordModeMenu.addEventListener('click', (event) => {
      const mode = event.target?.closest?.('[data-capture-mode]')?.dataset?.captureMode;
      if (!mode) return;
      // Lifecycle guard: a menu left open by a state change must never start a
      // recording. The toggle is also disabled and the menu force-closed by
      // updateControlsState() for every non-idle state.
      if (recordingState !== 'idle') {
        closeRecordModeMenu({ restoreFocus: true });
        return;
      }
      closeRecordModeMenu({ restoreFocus: true });
      void startRecording(mode);
    });

    recordModeMenu.addEventListener('keydown', (event) => {
      const items = getRecordModeMenuItems();
      const decision = resolveRecordModeMenuKeyAction({
        key: event.key,
        itemCount: items.length,
        activeIndex: items.indexOf(document.activeElement),
        isOpen: !recordModeMenu.hidden,
      });

      if (decision.preventDefault) {
        event.preventDefault();
      }
      if (decision.action === 'close') {
        closeRecordModeMenu({ restoreFocus: decision.restoreFocus });
      } else if (decision.action === 'focus') {
        items[decision.focusIndex]?.focus();
      }
    });

    // Dismiss on any outside interaction, and whenever focus leaves the split
    // control entirely (click-away, window blur, programmatic focus moves).
    document.addEventListener('pointerdown', (event) => {
      if (recordModeMenu.hidden) return;
      if (recordModeMenu.contains(event.target) || recordModeToggle.contains(event.target)) {
        return;
      }
      closeRecordModeMenu({ restoreFocus: false });
    });
    document.addEventListener('focusin', (event) => {
      if (recordModeMenu.hidden) return;
      if (recordModeMenu.contains(event.target) || recordModeToggle.contains(event.target)) {
        return;
      }
      closeRecordModeMenu({ restoreFocus: false });
    });
    window.addEventListener('blur', () => closeRecordModeMenu({ restoreFocus: false }));
  }
  if (discardRecordingBtn) {
    discardRecordingBtn.addEventListener('click', () => {
      void discardRecording();
    });
  }
}

function setupSourceMuteButtons() {
  if (micMuteBtn) {
    micMuteBtn.addEventListener('click', () => {
      void toggleRecordingSourceMute('mic');
    });
  }

  if (desktopMuteBtn) {
    desktopMuteBtn.addEventListener('click', () => {
      void toggleRecordingSourceMute('desktop');
    });
  }
}
