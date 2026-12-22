// One recording from preflight and countdown to stop, discard and transcription.

/** Capture-time engine/language/model. Stop and finalize use this, not live Settings. */
let activeRecordingTranscriptionSelection = null;
let activeRecordingAudioOnly = false;
let parakeetPreRecordModalOpen = false;
let parakeetPreRecordCheckInFlight = false;
/** Bumped to invalidate an in-flight startRecording() when Discard wins during starting/countdown. */
let startRecordingEpoch = 0;
/** Set when the user confirms Discard during starting/countdown/preflight. */
let discardRequestedForStart = false;
const UNSAVED_RECORDING_HINT = 'AvaNevis checks whether its audio can be recovered and offers that here.';
let currentAudioFile = null;
let currentRecordingDurationSeconds = 0;

async function runRecordingPreflightChecks({ micId, desktopId, captureMode }) {
  const report = await window.electronAPI.runRecordingPreflight({
    micId: toOpaqueDeviceId(micId),
    loopbackId: toOpaqueDeviceId(desktopId),
    captureMode,
  });

  report.errors.forEach((message) => addLog(`Preflight error: ${message}`, 'error'));
  report.warnings.forEach((message) => addLog(`Preflight warning: ${message}`, 'warning'));

  if (!report.canStart) {
    if (handleMacOSPermissionFailure(report.permissionStatus)) {
      return false;
    }

    alert(report.errorMessage || 'Recording checks failed.');
    return false;
  }

  if (report.warningMessage) {
    return confirm(report.warningMessage);
  }

  return true;
}

function promptParakeetBeforeRecording(status) {
  const modal = document.getElementById('parakeet-pre-record-modal');
  const titleEl = document.getElementById('parakeet-pre-record-title');
  const descEl = document.getElementById('parakeet-pre-record-description');
  const setupBtn = document.getElementById('parakeet-pre-record-setup-btn');
  const audioOnlyBtn = document.getElementById('parakeet-pre-record-audio-only-btn');
  const cancelBtn = document.getElementById('parakeet-pre-record-cancel-btn');
  if (!modal || !audioOnlyBtn || !cancelBtn) {
    return Promise.resolve({ decision: 'record-audio-only', focusRepair: false });
  }

  const isStoreBuild = Boolean(
    typeof cachedDistributionMode !== 'undefined'
    && cachedDistributionMode
    && cachedDistributionMode.isStoreBuild,
  );
  const promptView = typeof buildPreRecordParakeetPrompt === 'function'
    ? buildPreRecordParakeetPrompt(status, { isStoreBuild })
    : {
      title: 'Parakeet v3 isn’t set up',
      description: 'Record audio now and transcribe it later from History after setting up Parakeet v3. Nothing downloads automatically.',
      setupLabel: 'Set up Parakeet',
      recordAudioOnlyLabel: 'Record audio only',
      showSetupAction: true,
      focusRepair: Boolean(status && status.status === 'repair-required'),
    };

  if (titleEl) titleEl.textContent = promptView.title;
  if (descEl) descEl.textContent = promptView.description;
  audioOnlyBtn.textContent = promptView.recordAudioOnlyLabel || 'Record audio only';
  if (setupBtn) {
    setupBtn.textContent = promptView.setupLabel || 'Set up Parakeet';
    setupBtn.hidden = promptView.showSetupAction === false;
  }

  const triggerEl = document.activeElement;
  const background = [...document.body.children].filter((el) => el !== modal && !el.inert);
  background.forEach((el) => { el.inert = true; });
  parakeetPreRecordModalOpen = true;
  modal.classList.remove('hidden');

  const getFocusableButtons = () => [cancelBtn, audioOnlyBtn, setupBtn]
    .filter((btn) => btn && !btn.hidden && !btn.disabled);

  const initialFocus = (setupBtn && !setupBtn.hidden && !setupBtn.disabled)
    ? setupBtn
    : audioOnlyBtn;
  initialFocus?.focus();

  return new Promise((resolve) => {
    let settled = false;
    const finish = (decision, { restoreFocus = true } = {}) => {
      if (settled) return;
      settled = true;
      parakeetPreRecordModalOpen = false;
      modal.classList.add('hidden');
      background.forEach((el) => { el.inert = false; });
      modal.removeEventListener('keydown', onKeydown);
      modal.removeEventListener('click', onBackdropClick);
      cancelBtn.removeEventListener('click', onCancel);
      audioOnlyBtn.removeEventListener('click', onAudioOnly);
      if (setupBtn) setupBtn.removeEventListener('click', onSetup);
      if (restoreFocus && triggerEl && triggerEl.isConnected && typeof triggerEl.focus === 'function' && !triggerEl.disabled) {
        triggerEl.focus();
      }
      resolve({ decision, focusRepair: Boolean(promptView.focusRepair) });
    };

    const onCancel = () => finish('cancel', { restoreFocus: true });
    const onAudioOnly = () => finish('record-audio-only', { restoreFocus: false });
    const onSetup = () => finish('setup', { restoreFocus: false });
    const onBackdropClick = (event) => {
      if (event.target === modal) {
        finish('cancel', { restoreFocus: true });
      }
    };
    const onKeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish('cancel', { restoreFocus: true });
        return;
      }
      if (event.key === 'Tab') {
        const focusables = getFocusableButtons();
        if (!focusables.length) return;
        const idx = focusables.indexOf(document.activeElement);
        if (event.shiftKey) {
          if (idx <= 0) {
            event.preventDefault();
            focusables[focusables.length - 1].focus();
          }
        } else if (idx === -1 || idx >= focusables.length - 1) {
          event.preventDefault();
          focusables[0].focus();
        }
      }
    };

    modal.addEventListener('keydown', onKeydown);
    modal.addEventListener('click', onBackdropClick);
    cancelBtn.addEventListener('click', onCancel);
    audioOnlyBtn.addEventListener('click', onAudioOnly);
    if (setupBtn) setupBtn.addEventListener('click', onSetup);
  });
}

// Start recording with retry logic
async function startRecording(requestedCaptureMode = 'mic-and-desktop') {
  if (parakeetPreRecordModalOpen || parakeetPreRecordCheckInFlight) {
    return;
  }
  // Normalize once at the renderer boundary so every downstream consumer
  // (device validation, preflight, start IPC, status copy, visualizer) sees the
  // same explicit closed value. Main normalizes and validates again.
  const captureMode = normalizeCaptureMode(requestedCaptureMode);
  const { includeMic, includeDesktop } = getCaptureModeSources(captureMode);
  const micId = micSelect.value;
  const desktopId = desktopSelect.value;

  if (!validateStartSources({ includeMic, includeDesktop, micId, desktopId })) return;

  // Check Parakeet readiness before leaving idle. If Parakeet is not ready,
  // offer Settings setup or recording audio only without auto-downloading.
  let currentParakeetStatus = getParakeetRecordStatus();
  if (
    (!currentParakeetStatus || !currentParakeetStatus.status || currentParakeetStatus.status === 'unknown')
    && typeof window.electronAPI?.getTranscriptionEngineStatus === 'function'
  ) {
    parakeetPreRecordCheckInFlight = true;
    try {
      // A failed or slow check leaves the status unknown and never blocks recording.
      const fetched = await readPreRecordParakeetStatus(() => (
        window.electronAPI.getTranscriptionEngineStatus(buildParakeetIpcOptions({ includeStorage: false }))
      ));
      if (fetched) {
        parakeetEngineStatus = fetched;
        if (typeof updateHomeAiAddonCTA === 'function') {
          updateHomeAiAddonCTA(aiAddonStatusSnapshot);
        }
        if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
          refreshCurrentMeetingAudioOnlyUI();
        }
      }
    } finally {
      parakeetPreRecordCheckInFlight = false;
    }
    if (recordingState !== 'idle') {
      return;
    }
    currentParakeetStatus = getParakeetRecordStatus();
  }

  let recordAudioOnly = false;
  if (
    typeof shouldShowPreRecordParakeetPrompt === 'function'
    && shouldShowPreRecordParakeetPrompt(currentParakeetStatus)
  ) {
    const { decision, focusRepair } = await promptParakeetBeforeRecording(currentParakeetStatus);
    if (decision === 'setup') {
      openSettingsAtTranscription({ focusRepair });
      return;
    }
    if (decision !== 'record-audio-only' || recordingState !== 'idle') {
      return;
    }
    recordAudioOnly = true;
  }

  activeCaptureMode = captureMode;
  activeRecordingTag = selectedRecordingTag;
  activeRecordingAudioOnly = recordAudioOnly;

  // Transition synchronously out of 'idle' before any await (including stopping
  // Test mic) so double-clicks or concurrent Test mic starts cannot re-enter.
  setRecordingState('starting');

  const startAttempt = createStartAttempt();
  const { isCurrentStartAttempt, startWasDiscarded, setIdleIfCurrentStart } = startAttempt;

  try {
    if (typeof stopMicPreflight === 'function') {
      await stopMicPreflight();
    }
    if (startWasDiscarded()) {
      addLog('Recording discarded during startup checks.', 'warning');
      setIdleIfCurrentStart();
      return;
    }
    const preflightPassed = await runRecordingPreflightChecks({ micId, desktopId, captureMode });
    if (startWasDiscarded()) {
      addLog('Recording discarded during startup checks.', 'warning');
      setIdleIfCurrentStart();
      return;
    }
    if (!preflightPassed) {
      addLog('Recording cancelled by preflight checks.', 'warning');
      setIdleIfCurrentStart();
      return;
    }
  } catch (error) {
    if (startWasDiscarded()) {
      setIdleIfCurrentStart();
      return;
    }
    console.error('Preflight checks failed:', error);
    addLog(`Preflight checks failed: ${error.message}`, 'error');
    setIdleIfCurrentStart();
    return;
  }

  if (!snapshotStartSelection()) {
    setIdleIfCurrentStart();
    return;
  }

  // Try up to 2 times with exponential backoff
  const maxAttempts = 2;
  let attempt = 0;

  while (attempt < maxAttempts) {
    attempt++;

    try {
      if (startWasDiscarded()) {
        addLog('Recording discarded before start.', 'warning');
        setIdleIfCurrentStart();
        return;
      }

      if (attempt > 1) {
        addLog(`Retrying recording (attempt ${attempt}/${maxAttempts})…`);
        // Wait a moment before retrying
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (startWasDiscarded()) {
          setIdleIfCurrentStart();
          return;
        }
      } else {
        addLog('Starting recording…');
      }

      // Start countdown in parallel with backend initialization
      resetActiveRecordingMuteState();
      setRecordingState('countdown');

      const { promise: countdownPromise, cancel: cancelCountdown } = startCountdown();
      const recordingPromise = window.electronAPI.startRecording({
        micId: toOpaqueDeviceId(micId),
        loopbackId: toOpaqueDeviceId(desktopId),
        captureMode,
        isFirstRecording: isFirstRecording && attempt === 1, // Only use first-recording timeout on first attempt
        transcriptionSelection: activeRecordingTranscriptionSelection,
        audioOnly: recordAudioOnly,
        isLastAttempt: attempt >= maxAttempts,
      });

      const recordingResult = await recordingPromise;

      if (isStartRecordingResultDiscarded({
        discardRequested: discardRequestedForStart,
        startEpoch: startAttempt.epoch,
        currentEpoch: startRecordingEpoch,
        result: recordingResult,
      })) {
        cancelCountdown();
        await finishDiscardedStart(recordingResult, startAttempt);
        return;
      }

      if (recordingResult?.code === 'RECORDER_BUSY') {
        cancelCountdown();
        addLog('Recording start ignored because the recorder is already busy.', 'warning');
        setIdleIfCurrentStart();
        return;
      }

      if (recordingResult?.code === 'QUIT_IN_PROGRESS') {
        cancelCountdown();
        addLog('Recording did not start because the app is quitting.', 'warning');
        setIdleIfCurrentStart();
        return;
      }

      if (recordingResult?.success === false) {
        cancelCountdown();
        if (recordingResult.sessionId != null) {
          activeRecordingSessionId = recordingResult.sessionId;
        }
        throw new Error(recordingResult.message || 'Recording failed to start.');
      }

      // Bind session ID before countdown so stale events from a prior attempt are ignored.
      if (recordingResult?.sessionId != null) {
        activeRecordingSessionId = recordingResult.sessionId;
      }

      const countdownResult = await countdownPromise;
      if (shouldAbortStartAfterCountdown({
        discardRequested: startWasDiscarded(),
        countdownResult,
      })) {
        await discardStartAfterCountdown(recordingResult, startAttempt);
        return;
      }

      if (!isCurrentStartAttempt()) {
        return;
      }

      showRecordingStarted(recordingResult, captureMode);
      return; // Success! Exit the retry loop

    } catch (error) {
      console.error(`Failed to start recording (attempt ${attempt}):`, error);
      if (isCurrentStartAttempt()) {
        cancelActiveCountdown();
      }

      if (startWasDiscarded()) {
        setIdleIfCurrentStart();
        return;
      }

      if (attempt >= maxAttempts) {
        reportStartFailure(error, maxAttempts);
        setIdleIfCurrentStart();
        return; // Give up
      } else {
        // Try again
        addLog(`Attempt ${attempt} failed. Retrying…`, 'warning');
      }
    }
  }
}

/** Whether the devices that the capture mode needs are selected. Tells the user when one is not. */
function validateStartSources({ includeMic, includeDesktop, micId, desktopId }) {
  if (includeMic && !micId) {
    alert('Please select a microphone');
    return false;
  }

  if (includeDesktop && !desktopId) {
    alert('Please select a desktop audio source');
    return false;
  }

  if (includeDesktop && !includeMic && isDesktopCaptureDisabledSelection(desktopId)) {
    alert('Please select a desktop audio source for a desktop-only recording.');
    return false;
  }
  return true;
}

/** The identity of one start. Its checks read the epoch and the discard request at the moment they are called. */
function createStartAttempt() {
  const epoch = ++startRecordingEpoch;
  discardRequestedForStart = false;
  const isCurrentStartAttempt = () => epoch === startRecordingEpoch;
  const startWasDiscarded = () => (
    discardRequestedForStart || !isCurrentStartAttempt()
  );
  // Stale start continuations must not touch shared UI (countdown / session
  // owned by a newer Start B). Main scopes cancel by generation; mirror that.
  const setIdleIfCurrentStart = () => {
    if (isCurrentStartAttempt()) {
      activeRecordingTag = null;
      activeRecordingAudioOnly = false;
      setRecordingState('idle');
    }
  };
  return { epoch, isCurrentStartAttempt, startWasDiscarded, setIdleIfCurrentStart };
}

/** Keeps the engine and language for this recording. False when they do not go together. */
function snapshotStartSelection() {
  activeRecordingTranscriptionSelection = snapshotTranscriptionSelection();
  const selectionCheck = isSupportedTranscriptionLanguage(
    activeRecordingTranscriptionSelection.language,
    activeRecordingTranscriptionSelection.engine,
  )
    ? { ok: true }
    : { ok: false };
  if (!selectionCheck.ok) {
    reportUnsupportedTranscriptionSelection(selectionCheck);
  }
  return selectionCheck.ok;
}

/** Main answered a start that was discarded meanwhile: a recorder that runs now has to be cancelled. */
async function finishDiscardedStart(recordingResult, { epoch, isCurrentStartAttempt, setIdleIfCurrentStart }) {
  // Compensating cancel: Cancel may have won while main was still idle
  // (gate wait), then start later returned success — including when a newer
  // Start B reset discardRequestedForStart (use stale epoch).
  if (shouldIssueCompensatingCancelAfterStart({
    discardRequested: discardRequestedForStart,
    startEpoch: epoch,
    currentEpoch: startRecordingEpoch,
    result: recordingResult,
  })) {
    try {
      const cancelResult = await window.electronAPI.cancelRecording({
        sessionId: recordingResult.sessionId,
      });
      const cancelOutcome = resolveCompensatingCancelOutcome(cancelResult);
      if (!cancelOutcome.ok) {
        if (!isCurrentStartAttempt()) {
          return;
        }
        addLog(
          `Could not confirm cancel after a discarded start: ${cancelOutcome.message}`,
          'error',
        );
        setTranscriptMessage(cancelOutcome.message, true);
        currentAudioFile = null;
        currentRecordingDurationSeconds = 0;
        setRecordingState('cancelling');
        startRecordingPresencePoll();
        return;
      }
    } catch (error) {
      if (!isCurrentStartAttempt()) {
        return;
      }
      addLog(
        `Could not confirm cancel after a discarded start: ${error.message}`,
        'error',
      );
      setTranscriptMessage(
        error.message || 'Could not confirm that the recording was cancelled.',
        true,
      );
      currentAudioFile = null;
      currentRecordingDurationSeconds = 0;
      if (isRecordingStopInProgressError(error)) {
        setRecordingState('stopping');
        startRecordingPresencePoll();
        return;
      }
      setRecordingState('cancelling');
      startRecordingPresencePoll();
      return;
    }
  }
  if (!isCurrentStartAttempt()) {
    return;
  }
  addLog('Recording cancelled during startup.', 'warning');
  currentAudioFile = null;
  currentRecordingDurationSeconds = 0;
  setIdleIfCurrentStart();
}

async function discardStartAfterCountdown(recordingResult, { isCurrentStartAttempt, setIdleIfCurrentStart }) {
  // Only cancel/tear down UI for this attempt — never a newer Start B.
  if (isCurrentStartAttempt()) {
    addLog('Recording discarded during countdown.', 'warning');
    try {
      await window.electronAPI.cancelRecording({
        sessionId: recordingResult.sessionId,
      });
    } catch (_) {
      // Main may already be idle / cancelling.
    }
    currentAudioFile = null;
    currentRecordingDurationSeconds = 0;
    setIdleIfCurrentStart();
  }
}

function showRecordingStarted(recordingResult, captureMode) {
  // After first successful recording, set flag to false
  if (isFirstRecording) {
    isFirstRecording = false;
    saveSettings({ hasRecordedBefore: true });
  }

  recordingStartTime = Number(recordingResult.startedAt) || Date.now();
  if (recordingResult?.desktopDegraded) {
    activeDesktopDegraded = true;
    activeRecordingMutedSources = { ...activeRecordingMutedSources, desktop: false };
  }
  setRecordingState('recording');

  // Update UI
  startTimer();
  audioVisualizer.start(captureMode);
  syncSourceMuteControlsUI();

  // Clear previous session meeting pointer; Activity shows queue rows.
  currentRecordingMeeting = null;
  currentRecordingDurationSeconds = 0;
  addLog('Recording started!');
  if (recordingResult?.desktopFailedToStart) {
    setTranscriptMessage('Desktop audio could not be started. This recording has only your microphone.', true);
  }
}

function reportStartFailure(error, maxAttempts) {
  // All attempts failed
  const errorMsg = error.message || 'Unknown error';
  addLog(`Recording failed after ${maxAttempts} attempts: ${errorMsg}`, 'error');

  // Show helpful error dialog
  const shouldCheckPermissions = errorMsg.toLowerCase().includes('permission') ||
                                  errorMsg.toLowerCase().includes('access') ||
                                  errorMsg.toLowerCase().includes('device');

  if (shouldCheckPermissions) {
    const hostFamily = inferRendererHostFamily(navigator.platform);
    const guidance = getRecordingPermissionFailureGuidance(hostFamily);

    if (guidance.kind === 'macos-settings') {
      const shouldOpenSettings = confirm(guidance.confirmMessage);
      if (shouldOpenSettings) {
        window.electronAPI.openSystemSettings(guidance.openSettings);
      }
    } else {
      alert(guidance.alertMessage);
    }
  } else {
    if (errorMsg.toLowerCase().includes('desktop audio failed to start')) {
      addLog(`Desktop audio startup details: ${errorMsg}`, 'error');
    }
    alert(
      `Recording failed: ${errorMsg}\n\n` +
      'Try refreshing your audio devices or restarting the app.'
    );
  }
}

// Countdown function
function startCountdown() {
  let interval = null;
  let settled = false;
  let resolveCountdown = null;

  const promise = new Promise((resolve) => {
    resolveCountdown = resolve;
    countdownValue = 3;
    updateButtonUI();

    interval = setInterval(() => {
      countdownValue -= 1;

      if (countdownValue > 0) {
        updateButtonUI();
      } else {
        settled = true;
        clearInterval(interval);
        interval = null;
        activeCountdownCancel = null;
        resolve({ cancelled: false });
      }
    }, 1000);
  });

  const cancel = () => {
    if (interval) {
      clearInterval(interval);
      interval = null;
    }
    if (!settled) {
      settled = true;
      if (typeof resolveCountdown === 'function') {
        resolveCountdown({ cancelled: true });
      }
    }
    activeCountdownCancel = null;
  };

  activeCountdownCancel = cancel;
  return { promise, cancel };
}

// Stop recording and auto-transcribe
async function stopRecording() {
  try {
    addLog('Stopping recording…');

    // Immediately update UI to show we're stopping
    if (Number.isFinite(recordingStartTime)) {
      frozenPresenceElapsedText = formatElapsedDuration((Date.now() - recordingStartTime) / 1000);
    }
    setRecordingState('stopping');
    stopTimer(); // Stop timer immediately
    audioVisualizer.stop();

    const result = await window.electronAPI.stopRecording();
    // Only a stop that returned has used up the choice. One that threw can be retried and still needs it.
    const recordAudioOnly = Boolean(activeRecordingAudioOnly || result?.audioOnly);
    activeRecordingAudioOnly = false;
    if (result?.transcriptionSelection) {
      activeRecordingTranscriptionSelection = result.transcriptionSelection;
    }

    // Quit-cancel recovery already persisted this recording into History.
    // Do not run the normal transcribe-and-save path on the same stop result.
    if (result?.alreadyPersistedForQuit) {
      addLog('Recording was already saved during quit cancel. Open History to continue.', 'warning');
      setTranscriptMessage('Recording finished and saved. Open History to continue.', false);
      setRecordingState('idle');
      loadMeetingHistory({ scan: true }).catch((error) => {
        console.warn('Could not refresh history after quit-persisted stop:', error);
      });
      return;
    }

    if (result?.success === false) {
      // Windows/macOS may still return a recoverable audioPath/outputPath after a processing failure.
      if (result.audioPath) {
        currentAudioFile = result.audioPath;
        currentRecordingDurationSeconds = Number(result.duration || 0);
        addLog(`Recording saved with errors: ${currentAudioFile}`, 'warning');
        setTranscriptMessage(`The recording was saved, but with errors: ${result.message || result.code}`, true);
        addLog(recordAudioOnly
          ? 'Saving recovered recording (audio only)…'
          : 'Starting transcription for recovered recording…');
        await transcribeAudio({
          stopErrorNote: result.message || result.code || 'Recording saved with processing errors.',
          transcriptionSelection: activeRecordingTranscriptionSelection,
          skipTranscription: recordAudioOnly,
        });
        return;
      }
      reportUnsavedRecording(result.message || result.code);
      setRecordingState('idle');
      return;
    }

    // Store the audio file path for transcription
    if (result.audioPath) {
      currentAudioFile = result.audioPath;
      currentRecordingDurationSeconds = Number(result.duration || 0);
      addLog(`Recording saved: ${currentAudioFile}`);
      if (result.endReason) {
        setTranscriptMessage('Desktop audio was lost, so the recording ended early. It was saved.', true);
      }
      if (result.desktopDiagnostics) {
        const diag = result.desktopDiagnostics;
        addLog(
          `Desktop capture diagnostics: type=${diag.captureType || 'unknown'}, ` +
          `backend=${diag.helperCaptureBackend || 'unknown'}, ` +
          `chunks=${diag.bufferChunks || 0}, samples=${diag.bufferSamples || 0}, ` +
          `peak=${Number(diag.peakLevel || 0).toFixed(6)}, ` +
          `helperBytes=${diag.helperBytes || 0}, helperScreenFrames=${diag.helperScreenFrames || 0}`,
          (diag.bufferSamples || 0) > 0 ? 'info' : 'warning'
        );
      }

      // Auto-transcribe unless the user chose Record audio only.
      addLog(recordAudioOnly ? 'Saving recording (audio only)…' : 'Starting transcription…');
      await transcribeAudio({
        transcriptionSelection: activeRecordingTranscriptionSelection,
        skipTranscription: recordAudioOnly,
      });
    } else {
      addLog('Warning: Recording stopped but no audio file path returned', 'warning');
      reportUnsavedRecording('No audio file was found.');
      setRecordingState('idle');
    }

  } catch (error) {
    console.error('Failed to stop recording:', error);
    stopTimer();
    audioVisualizer.stop();
    await showStateAfterFailedCommand('stopping');
    if (recordingState === 'recording') {
      setTranscriptMessage(`The recording could not be stopped and is still running. Try again. ${getShortReason(error.message)}`, true);
    } else {
      reportUnsavedRecording(error.message);
    }
  }
}

/** The first line of an error, short enough for a message: the recorder may add its whole log to it. */
function getShortReason(reason) {
  const line = stripIpcErrorPrefix(reason).split('\n')[0].slice(0, 200).replace(/[\s:.]+$/, '');
  return line ? `${line}.` : '';
}

function reportUnsavedRecording(reason) {
  setTranscriptMessage(['The recording could not be saved.', getShortReason(reason), UNSAVED_RECORDING_HINT].filter(Boolean).join(' '), true);
}

async function discardRecording() {
  if (!shouldShowDiscardRecordingControl(recordingState)) {
    return;
  }

  const confirmed = window.confirm(
    'Cancel this recording? The audio will not be saved.',
  );
  if (!confirmed) {
    return;
  }

  try {
    addLog('Cancelling recording…');
    discardRequestedForStart = true;
    startRecordingEpoch += 1;
    cancelActiveCountdown();
    if (Number.isFinite(recordingStartTime)) {
      frozenPresenceElapsedText = formatElapsedDuration((Date.now() - recordingStartTime) / 1000);
    }
    setRecordingState('cancelling');
    stopTimer();
    if (audioVisualizer) {
      audioVisualizer.stop();
    }

    const result = await window.electronAPI.cancelRecording({
      sessionId: activeRecordingSessionId,
    });
    if (result?.cancelled === true && result?.success !== false) {
      addLog('Recording cancelled. Nothing was saved.', 'warning');
      setTranscriptMessage('Recording cancelled. Nothing was saved.', false);
      currentAudioFile = null;
      currentRecordingDurationSeconds = 0;
      activeRecordingTranscriptionSelection = null;
      activeRecordingTag = null;
      activeRecordingAudioOnly = false;
      setRecordingState('idle');
      return;
    }

    addLog('Cancel finished without a confirmation from the recorder.', 'warning');
    activeRecordingAudioOnly = false;
    await showStateAfterFailedCommand('cancelling');
  } catch (error) {
    console.error('Failed to discard recording:', error);
    addLog(`Cancel failed: ${error.message}`, 'error');
    if (isRecordingStopInProgressError(error)) {
      setTranscriptMessage('Recording is already stopping and cannot be cancelled.', true);
      // First-wins: stop owns the UI — move to stopping and poll until idle.
      if (Number.isFinite(recordingStartTime)) {
        frozenPresenceElapsedText = formatElapsedDuration((Date.now() - recordingStartTime) / 1000);
      }
      setRecordingState('stopping');
      startRecordingPresencePoll();
      return;
    }
    if (isRecordingCancelFinalizedError(error)) {
      // Stop-vs-cancel race saved audio instead of discarding — surface it and refresh History.
      const result = error && error.result;
      const audioPath = result && (result.audioPath || result.outputPath);
      setTranscriptMessage(
        'Cancel could not discard the recording because a file was already saved. Check History.',
        true,
      );
      if (audioPath) {
        currentAudioFile = audioPath;
        currentRecordingDurationSeconds = Number(result.duration || 0);
      }
      setRecordingState('idle');
      loadMeetingHistory({ scan: true }).catch((historyError) => {
        console.warn('Could not refresh history after cancel-finalized race:', historyError);
      });
      return;
    }
    stopTimer();
    if (audioVisualizer) {
      audioVisualizer.stop();
    }
    await showStateAfterFailedCommand('cancelling');
  }
}

// Enqueue transcription after stop. PR2: unlock Start as soon as pending persist
// succeeds; main owns the composite job and Activity is driven by queue-state.
async function transcribeAudio(options = {}) {
  // The selection captured when recording started (Parakeet v3, Decision T1).
  const capturedSelection = options.transcriptionSelection
    || activeRecordingTranscriptionSelection
    || snapshotTranscriptionSelection();
  const language = capturedSelection?.language || 'auto';
  const capturedEngine = capturedSelection?.engine || 'parakeet';
  const modelSize = capturedEngine === 'qwen3-asr'
    ? (capturedSelection?.modelId === 'qwen3-asr-1.7b' ? 'Qwen3-ASR 1.7B' : 'Qwen3-ASR 0.6B')
    : 'Parakeet v3';
  const stopErrorNote = typeof options.stopErrorNote === 'string' ? options.stopErrorNote : '';

  const selection = isSupportedTranscriptionLanguage(language, capturedEngine) ? { ok: true } : { ok: false };
  if (!selection.ok) {
    reportUnsupportedTranscriptionSelection(selection);
    activeRecordingTranscriptionSelection = null;
    setRecordingState('idle');
    return;
  }

  if (!currentAudioFile) {
    addLog('Error: No audio file to transcribe', 'error');
    setTranscriptMessage('No audio file available for transcription.', true);
    activeRecordingTranscriptionSelection = null;
    setRecordingState('idle');
    return;
  }

  try {
    const capturedTag = activeRecordingTag;
    const skipTranscription = options.skipTranscription === true;
    addLog(skipTranscription
      ? 'Saving recording (audio only)…'
      : `Saving recording and queuing transcription (${language}, ${modelSize})…`);
    addLog(`File: ${currentAudioFile}`);

    const result = await window.electronAPI.finalizeRecordingTranscription({
      audioPath: currentAudioFile,
      duration: currentRecordingDurationSeconds || 0,
      language,
      modelSize,
      ...(capturedTag ? { tag: capturedTag } : {}),
      transcriptionErrorNote: stopErrorNote,
      transcriptionSelection: capturedSelection || null,
      ...(skipTranscription ? { skipTranscription: true } : {}),
    });
    if (!result || result.success !== false || result.meeting || result.pendingMeeting) {
      activeRecordingTag = null;
      selectedRecordingTag = null;
      renderRecordingTagControl();
    }

    if (result && result.success === false) {
      throw Object.assign(new Error(result.error || 'Could not save recording.'), {
        code: result.code || 'TRANSCRIPTION_FAILED',
        meeting: result.meeting || result.pendingMeeting || null,
      });
    }

    const meeting = result && result.meeting;
    const savedAudioOnly = Boolean(skipTranscription || (result && result.audioOnly));
    if (meeting && meeting.audioPath) {
      currentAudioFile = meeting.audioPath;
    }
    if (meeting && meeting.id) {
      currentRecordingMeeting = meeting;
      if (savedAudioOnly) {
        addLog('Audio saved to History without a transcript.');
        setTranscriptMessage('Audio saved to History without a transcript.', false);
      } else {
        addLog(`Queued transcription for ${meeting.title || meeting.id}`);
      }
      // Merge locally so History/Activity update without blocking Start on list-meetings.
      const existingIdx = meetings.findIndex((entry) => meetingIdsEqual(entry.id, meeting.id));
      if (existingIdx >= 0) {
        meetings[existingIdx] = { ...meetings[existingIdx], ...meeting };
      } else {
        meetings = [meeting, ...meetings];
      }
      renderMeetingList();
      renderActivityList();
    } else {
      addLog(savedAudioOnly
        ? 'Audio saved to History without a transcript.'
        : 'Recording saved; transcription queued.');
    }

    // Unlock Start immediately after pending persist; refresh History in the background.
    setRecordingState('idle');
    void loadMeetingHistory().catch((historyError) => {
      console.warn('Background history refresh after enqueue failed:', historyError);
    });
  } catch (error) {
    console.error('Failed to enqueue transcription:', error);

    if (error && (
      error.code === 'UNSUPPORTED_LANGUAGE'
      || error.code === 'UNSUPPORTED_MODEL'
      || error.code === 'PARAKEET_UNSUPPORTED_LANGUAGE'
      || error.code === 'WHISPER_RETIRED'
    )) {
      // Stale/policy-skewed selection rejected by main: show the supported-
      // selection explanation instead of a generic enqueue failure.
      reportUnsupportedTranscriptionSelection({ message: error.message });
      try {
        await loadMeetingHistory();
      } catch (historyError) {
        console.warn('Could not refresh history after enqueue failure:', historyError);
      }
      setRecordingState('idle');
      return;
    }

    addLog(`Error: ${error.message}`, 'error');

    if (error && error.code === 'PENDING_MEETING_PERSIST_FAILED') {
      setTranscriptMessage(
        `Recording was saved on disk, but could not be added to History yet. Scanning for it now. ${error.message}`,
        true,
      );
      loadMeetingHistory({ scan: true }).catch((scanError) => {
        console.warn('Could not scan recordings after pending persist failure:', scanError);
      });
      setRecordingState('idle');
      return;
    }

    setTranscriptMessage(`The recording could not be queued for transcription. ${getShortReason(error.message)}`, true);
    if (error && error.meeting) {
      currentRecordingMeeting = error.meeting;
    }
    try {
      await loadMeetingHistory();
    } catch (historyError) {
      console.warn('Could not refresh history after enqueue failure:', historyError);
    }
    setRecordingState('idle');
  } finally {
    activeRecordingTranscriptionSelection = null;
  }
}

function setupRecordingProgressEvents() {
  // Listen for progress updates
  registerCleanup(window.electronAPI.onRecordingProgress((data) => {
    const message = typeof data === 'string' ? data : data && data.message;
    if (!message) {
      return;
    }

    addLog(message);

    // Update status + button honesty during post-processing (stopping state)
    if (recordingState === 'stopping') {
      lastStopProgressMessage = message;
      statusText.textContent = message;
      const textEl = recordBtn && recordBtn.querySelector('.button-text');
      if (textEl) {
        textEl.textContent = getRecordButtonLabel('stopping', message);
      }
    }
  }));

  if (typeof window.electronAPI.onAppQuitProgress === 'function') {
  registerCleanup(window.electronAPI.onAppQuitProgress((payload) => {
    // Quit cancellation reopens recording admission; the cancelled payload
    // carries no log message by design.
    if (payload && payload.code === 'QUIT_CANCELLED') {
      rendererQuitCommitted = false;
      updateButtonUI();
      updateControlsState();
      if (typeof syncSourceMuteControlsUI === 'function') {
        syncSourceMuteControlsUI();
      }
      return;
    }
    rendererQuitCommitted = true;
    if (closeSummaryLanguageConfirmation) closeSummaryLanguageConfirmation(null);
      updateButtonUI();
      updateControlsState();
      if (typeof syncSourceMuteControlsUI === 'function') {
        syncSourceMuteControlsUI();
      }
      const message = typeof payload === 'string' ? payload : payload && payload.message;
      if (!message) {
        return;
      }
      addLog(message);
      if (recordingState === 'idle' || recordingState === 'stopping') {
        statusText.textContent = message;
      }
    }));
  }

  if (typeof window.electronAPI.onRecordingSavedDuringQuit === 'function') {
    registerCleanup(window.electronAPI.onRecordingSavedDuringQuit((payload) => {
      const message = payload && payload.message
        ? payload.message
        : 'Recording saved during quit attempt. Open History to continue.';
      addLog(message, 'warning');
      stopTimer();
      if (audioVisualizer) {
        audioVisualizer.stop();
      }
      setTranscriptMessage(message, false);
      if (payload?.alert) {
        showRecordingAlert(message, 'warning');
      }
      setRecordingState('idle');
      loadMeetingHistory({ scan: true }).catch((error) => {
        console.warn('Could not refresh history after quit-saved recording:', error);
      });
    }));
  }

  registerCleanup(window.electronAPI.onRecordingInitProgress((progress) => {
    if (progress.stage === 'started') {
      return;
    }

    // Show detailed progress during recording initialization
    addLog(progress.message);
    statusText.textContent = progress.message;
  }));
}

/** Levels, mutes, warnings and failures of the running recording. */
function setupCaptureEvents() {
  registerCleanup(window.electronAPI.onAudioLevels((levels) => {
    if (levels?.sessionId != null && activeRecordingSessionId != null && levels.sessionId !== activeRecordingSessionId) {
      return;
    }
    if (pausedWarningShown && recordingState === 'recording') {
      setPausedWarning(false);
      syncSourceMuteControlsUI();
    }
    if (audioVisualizer && recordingState === 'recording') {
      audioVisualizer.updateLevels(levels);
    }
  }));

  if (typeof window.electronAPI.onRecordingMuteStateChanged === 'function') {
    registerCleanup(window.electronAPI.onRecordingMuteStateChanged((payload) => {
      if (payload?.sessionId != null && activeRecordingSessionId != null && payload.sessionId !== activeRecordingSessionId) {
        return;
      }
      if (recordingState !== 'recording' && recordingState !== 'countdown') {
        return;
      }
      applyAuthoritativeMuteState(payload?.mutedSources, {
        ...(typeof payload?.desktopDegraded === 'boolean' ? { desktopDegraded: payload.desktopDegraded } : {}),
      });
    }));
  }

  // FIX 3 & 4: Listen for recording warnings (heartbeat lost)
  registerCleanup(window.electronAPI.onRecordingWarning((warning) => {
    if (warning?.sessionId != null && activeRecordingSessionId != null && warning.sessionId !== activeRecordingSessionId) {
      console.warn('Ignoring stale recording warning:', warning);
      return;
    }
    console.error('Recording warning:', warning);
    addLog(`⚠️ ${warning.message}`, warning.level === 'error' ? 'error' : 'warning');

    if (warning.help) {
      addLog(warning.help, 'warning');
    }
    // Main marks the few warnings that the user has to see at once, and each only once.
    if (warning.alert) {
      showRecordingAlert([warning.message, warning.help].filter(Boolean).join(' '), 'warning');
    }

    if (
      warning?.code
      && LATE_DESKTOP_FAILURE_WARNING_CODES.has(warning.code)
      && (recordingState === 'recording' || recordingState === 'countdown')
    ) {
      activeDesktopDegraded = true;
      activeRecordingMutedSources = { ...activeRecordingMutedSources, desktop: false };
      syncSourceMuteControlsUI();
    }

    if (warning.type === 'heartbeat_lost') {
      if (recordingState === 'recording') {
        setPausedWarning(true);
      }
    } else if (warning.code === 'DESKTOP_ONLY_SOURCE_LOST' && recordingState === 'recording') {
      statusText.textContent = 'Desktop audio was lost. Saving the recording…';
    } else if (recordingState === 'initializing' || recordingState === 'countdown') {
      statusText.textContent = warning.message;
    }
  }));

  registerCleanup(window.electronAPI.onRecordingFailed((failure) => {
    if (failure?.sessionId != null && activeRecordingSessionId != null && failure.sessionId !== activeRecordingSessionId) {
      console.warn('Ignoring stale recording failure:', failure);
      return;
    }

    if (recordingState === 'stopping' || recordingState === 'cancelling') {
      console.warn('Ignoring recording failure during stop/cancel flow:', failure);
      return;
    }

    console.error('Recording failed:', failure);
    if (failure.help) {
      addLog(failure.help, 'warning');
    }

    stopTimer();
    if (audioVisualizer) {
      audioVisualizer.stop();
    }
    setTranscriptMessage(
      failure.code === 'RECORDING_HISTORY_SAVE_FAILED' ? failure.message : `Recording failed: ${failure.message}`,
      true,
    );
    setRecordingState('idle');
    if (failure.code === 'RECORDING_HISTORY_SAVE_FAILED') {
      loadMeetingHistory({ scan: true }).catch((error) => {
        console.warn('Could not look for the recording that was not added to History:', error);
      });
    }
  }));
}
