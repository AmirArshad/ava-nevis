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
/** From a click on Discard until its answer is known, so that a second click does nothing. */
let discardDecisionPending = false;
let discardQuestionOpen = false;
/** The start, by startRecordingEpoch, whose stop runs in stopRecording and tells the outcome itself. */
let runningStopEpoch = null;
const UNSAVED_RECORDING_HINT = 'AvaNevis checks whether its audio can be recovered and offers that here.';
const NOTHING_RECORDED = 'Recording stopped before it started. Nothing was saved.';
const DISCARDED = 'Recording discarded. Nothing was saved.';
const COUNTDOWN_SECONDS = 3;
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

  const promptView = buildPreRecordParakeetPrompt(status);

  if (titleEl) titleEl.textContent = promptView.title;
  if (descEl) descEl.textContent = promptView.description;
  audioOnlyBtn.textContent = promptView.recordAudioOnlyLabel;
  if (setupBtn) {
    setupBtn.textContent = promptView.setupLabel;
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
      resolve({ decision, focusRepair: promptView.focusRepair, engine: promptView.engine });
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
  if (parakeetPreRecordModalOpen || parakeetPreRecordCheckInFlight || recordingReminderOpen) {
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

  // Check the chosen engine before leaving idle. If it is not ready,
  // offer Settings setup or recording audio only without auto-downloading.
  let currentParakeetStatus = getParakeetRecordStatus();
  if (
    (!currentParakeetStatus || !currentParakeetStatus.status || currentParakeetStatus.status === 'unknown')
    && typeof window.electronAPI?.getTranscriptionEngineStatus === 'function'
  ) {
    parakeetPreRecordCheckInFlight = true;
    try {
      // A failed or slow check leaves the status unknown and never blocks recording.
      const isQwen = normalizeActiveEngine(transcriptionEnginePreferences.activeEngine) === ENGINE_QWEN3_ASR;
      const fetched = await readPreRecordParakeetStatus(() => (isQwen
        ? refreshQwen3AsrEngineStatus({ includeStorage: false, allowWhileBusy: qwenEngineStatus === null })
        : window.electronAPI.getTranscriptionEngineStatus(buildParakeetIpcOptions({ includeStorage: false }))
      ));
      if (fetched) {
        if (!isQwen) parakeetEngineStatus = fetched;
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
  /** What had the focus before the question about the engine. */
  let startControl = null;
  if (
    typeof shouldShowPreRecordParakeetPrompt === 'function'
    && shouldShowPreRecordParakeetPrompt(currentParakeetStatus)
  ) {
    startControl = document.activeElement;
    const { decision, focusRepair, engine } = await promptParakeetBeforeRecording(currentParakeetStatus);
    if (decision === 'setup') {
      openSettingsAtTranscription({ focusRepair, engine });
      return;
    }
    if (decision !== 'record-audio-only' || recordingState !== 'idle') {
      return;
    }
    recordAudioOnly = true;
  }

  // The last question. Nothing of the start has begun before its answer.
  if (!hasSeenRecordingReminder() && !await askRecordingReminder(startControl)) return;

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
      // A failed attempt named its session. This attempt gets a new one in main.
      activeRecordingSessionId = null;
      resetActiveRecordingMuteState();
      setRecordingState('countdown');

      const cancelCountdown = startCountdown();
      // Answers when the recorder keeps audio, which is at the end of the countdown or later.
      const recordingResult = await window.electronAPI.startRecording({
        micId: toOpaqueDeviceId(micId),
        loopbackId: toOpaqueDeviceId(desktopId),
        captureMode,
        isFirstRecording: isFirstRecording && attempt === 1, // Only use first-recording timeout on first attempt
        transcriptionSelection: activeRecordingTranscriptionSelection,
        audioOnly: recordAudioOnly,
        isLastAttempt: attempt >= maxAttempts,
        countdownMs: COUNTDOWN_SECONDS * 1000,
      });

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

      if (recordingResult?.sessionId != null) {
        activeRecordingSessionId = recordingResult.sessionId;
      }
      cancelCountdown();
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
        // Try again. The failed attempt named its session, and the next one gets another in main:
        // a Discard from here on must not be held to the old one.
        activeRecordingSessionId = null;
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
          `Couldn’t confirm discard during startup: ${cancelOutcome.message}`,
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
        `Couldn’t confirm discard during startup: ${error.message}`,
        'error',
      );
      setTranscriptMessage(
        error.message || 'Couldn’t confirm that the recording was discarded.',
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
  addLog('Recording discarded during startup.', 'warning');
  currentAudioFile = null;
  currentRecordingDurationSeconds = 0;
  setIdleIfCurrentStart();
  // Without a request to discard, main ended the start by itself, for example for a quit.
  showRecordingOutcome({ title: discardRequestedForStart ? DISCARDED : NOTHING_RECORDED });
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

/** Counts down on the screen and returns what ends it. Main decides when the recording begins. */
function startCountdown() {
  countdownValue = COUNTDOWN_SECONDS;
  updateButtonUI();

  const interval = setInterval(() => {
    countdownValue -= 1;
    updateButtonUI();
    if (countdownValue <= 0) {
      clearInterval(interval);
    }
  }, 1000);

  activeCountdownCancel = () => {
    clearInterval(interval);
    activeCountdownCancel = null;
  };
  return activeCountdownCancel;
}

// Stop recording and auto-transcribe
async function stopRecording() {
  const epoch = startRecordingEpoch;
  runningStopEpoch = epoch;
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
    if (result?.alreadyPersistedForQuit && epoch !== startRecordingEpoch) {
      // The page heard of the save before this answer came, and the next recording has begun.
      return;
    }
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
      setRecordingState('idle');
      if (savedByMainEpoch !== epoch) {
        void showRecordingSavedByMain({ ...result, endedEarly: Boolean(result.endReason) });
      }
      return;
    }

    if (result?.cancelled) {
      addLog(NOTHING_RECORDED, 'warning');
      setRecordingState('idle');
      showRecordingOutcome({ title: NOTHING_RECORDED });
      return;
    }

    if (result?.success === false) {
      // Windows/macOS may still return a recoverable audioPath/outputPath after a processing failure.
      if (result.audioPath) {
        currentAudioFile = result.audioPath;
        currentRecordingDurationSeconds = Number(result.duration || 0);
        addLog(`Recording stopped with errors: ${currentAudioFile}`, 'warning');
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
      if (result.code === 'RECORDING_HISTORY_SAVE_FAILED') {
        // It had ended by itself before this stop. Its audio is a finished file that a scan adds.
        setTranscriptMessage(result.message, true);
        setRecordingState('idle');
        lookForUnsavedRecording().catch((error) => {
          console.warn('Could not look for the recording that was not added to History:', error);
        });
        return;
      }
      const reason = result.message || result.code;
      if (typeof reportStorageFailure === 'function' && epoch === startRecordingEpoch && reportStorageFailure(result, describeUnsavedRecording(reason))) return;
      reportUnsavedRecording(reason, window.recordingOutcomeHelpers.describeFailureReason(result.code), epoch);
      setRecordingState('idle');
      return;
    }

    // Store the audio file path for transcription
    if (result.audioPath) {
      currentAudioFile = result.audioPath;
      currentRecordingDurationSeconds = Number(result.duration || 0);
      addLog(`Recording stopped: ${currentAudioFile}`);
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
        endReason: result.endReason,
      });
    } else {
      addLog('Warning: Recording stopped but no audio file path returned', 'warning');
      reportUnsavedRecording('No audio file was found.', 'No audio file was found.', epoch);
      setRecordingState('idle');
    }

  } catch (error) {
    console.error('Failed to stop recording:', error);
    stopTimer();
    audioVisualizer.stop();
    await showStateAfterFailedCommand('stopping');
    if (recordingState === 'recording') {
      setTranscriptMessage(`The recording could not be stopped and is still running. Try again. ${getShortReason(error.message)}`, true);
    } else if (recordingState === 'idle') {
      reportUnsavedRecording(error.message, '', epoch);
    } else {
      // Main is still busy with it. The outcome comes when that is over.
      setTranscriptMessage(describeUnsavedRecording(error.message), true);
    }
  } finally {
    // An older stop can be answered while a newer one runs.
    if (runningStopEpoch === epoch) runningStopEpoch = null;
  }
}

/** The first line of an error without its code, short enough for a message: the recorder may add its whole log to it. */
function getShortReason(reason) {
  const line = stripIpcErrorPrefix(reason).split('\n')[0].replace(/\s*\([A-Z][A-Z_]+\)\s*$/, '').slice(0, 200).replace(/[\s:.]+$/, '');
  return line ? `${line}.` : '';
}

function describeUnsavedRecording(reason) {
  return ['The recording could not be saved.', getShortReason(reason), UNSAVED_RECORDING_HINT].filter(Boolean).join(' ');
}

/** `reason` is the text of the recorder, for the log. `plainReason` is what the user reads, or '' when none is known. */
function reportUnsavedRecording(reason, plainReason, epoch) {
  const words = ['The recording could not be saved.', plainReason, UNSAVED_RECORDING_HINT].filter(Boolean).join(' ');
  reportFailedRecording(words, describeUnsavedRecording(reason), epoch);
}

/**
 * Scans for a recording that was not added to History. The scan starts the resume, which stores the
 * chosen engine; asking for the resume again waits for that, so that the list then shows Retry.
 */
async function lookForUnsavedRecording() {
  const epoch = startRecordingEpoch;
  const outcome = await loadMeetingHistory({ scan: true });
  if (outcome?.scanFailed) reportFailedLookForRecording(epoch);
  await window.electronAPI.resumePendingTranscriptions();
  await loadMeetingHistory();
}

/** What main says about the recorder now, or null when it does not answer. */
async function readMainRecordingState() {
  try {
    return (await window.electronAPI.getRecordingState()) || null;
  } catch (error) {
    console.warn('Could not read the recording state for a discard:', error);
    return null;
  }
}

/** Closes the discard question with "Keep recording", and no question of another feature. */
function closeDiscardQuestion() {
  if (discardQuestionOpen) closeQuestionDialog();
}

async function askToDiscardRecording() {
  discardQuestionOpen = true;
  try {
    return await showQuestionDialog({
      title: 'Discard this recording?',
      message: 'The audio will be deleted. It cannot be recovered.',
      actions: [
        { id: 'keep', label: 'Keep recording', kind: 'secondary' },
        { id: 'discard', label: 'Discard recording', kind: 'danger' },
      ],
      cancelId: 'keep',
      focusId: 'keep',
    }) === 'discard';
  } finally {
    discardQuestionOpen = false;
  }
}

/**
 * True when the recording may be thrown away now. The page runs on while the question is open, so
 * the recording can end meanwhile. Then it is saved as usual, whatever the answer was.
 */
async function confirmDiscardRecording(isSameRecording) {
  if (recordingState !== 'recording') {
    // The countdown on the screen can lag behind the recorder, so main says whether audio is kept.
    const mainState = await readMainRecordingState();
    if (mainState?.state === 'idle' || mainState?.state === 'starting') return isSameRecording();
    if (!isSameRecording()) return false;
  }
  if (!await askToDiscardRecording()) return false;

  const mainState = await readMainRecordingState();
  if (!mainState && isSameRecording()) {
    setTranscriptMessage('Couldn’t check if the recording is still running, so it wasn’t discarded. Try again.', true);
    return false;
  }
  const runsInMain = mainState?.state === 'recording'
    ? activeRecordingSessionId == null || mainState.sessionId === activeRecordingSessionId
    // A start that is tried again: main has no recorder yet, or one that keeps no audio.
    : recordingState !== 'recording' && ['idle', 'starting'].includes(mainState?.state);
  if (runsInMain && isSameRecording()) return true;
  addLog('The recording ended before it could be discarded.', 'warning');
  // Its own outcome follows and takes the place of this line.
  if (isSameRecording()) showRecordingOutcome({ title: 'The recording ended before it could be discarded.' });
  return false;
}

/** The recorder did not confirm the discard. `recordingState` is already what main says about it. */
function reportUnconfirmedDiscard(reason) {
  const shortReason = getShortReason(reason);
  const withReason = (...parts) => parts.filter(Boolean).join(' ');
  if (recordingState === 'recording') {
    setTranscriptMessage(withReason('Couldn’t discard the recording. It is still running. Try again.', shortReason), true);
    return;
  }
  const unconfirmed = 'Couldn’t confirm that the recording was discarded.';
  if (recordingState !== 'idle') {
    // Main is still busy with it. The poll tells the outcome when that is over.
    setTranscriptMessage(withReason(unconfirmed, shortReason), true);
    return;
  }
  const hint = 'If the audio was not discarded, AvaNevis will offer to recover it.';
  reportFailedRecording(`${unconfirmed} ${hint}`, withReason(unconfirmed, shortReason, hint));
}

async function discardRecording() {
  if (discardDecisionPending || !shouldShowDiscardRecordingControl(recordingState)) {
    return;
  }

  const epoch = startRecordingEpoch;
  const sessionId = activeRecordingSessionId;
  const isSameRecording = () => (
    epoch === startRecordingEpoch
    && (sessionId == null || sessionId === activeRecordingSessionId)
    && shouldShowDiscardRecordingControl(recordingState)
  );
  discardDecisionPending = true;
  try {
    if (!await confirmDiscardRecording(isSameRecording) || !isSameRecording()) {
      return;
    }
  } finally {
    discardDecisionPending = false;
  }

  try {
    addLog('Discarding recording…');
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
      currentAudioFile = null;
      currentRecordingDurationSeconds = 0;
      activeRecordingTranscriptionSelection = null;
      activeRecordingTag = null;
      activeRecordingAudioOnly = false;
      setRecordingState('idle');
      setTranscriptMessage(DISCARDED, false);
      return;
    }

    activeRecordingAudioOnly = false;
    await showStateAfterFailedCommand('cancelling');
    reportUnconfirmedDiscard(result?.message || result?.error || '');
  } catch (error) {
    console.error('Failed to discard recording:', error);
    addLog(`Discard failed: ${error.message}`, 'error');
    if (isRecordingStopInProgressError(error)) {
      setTranscriptMessage('The recording is already stopping and cannot be discarded.', true);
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
        'The recording had already ended, so it couldn’t be discarded. AvaNevis is saving it.',
        true,
      );
      if (audioPath) {
        currentAudioFile = audioPath;
        currentRecordingDurationSeconds = Number(result.duration || 0);
      }
      setRecordingState('idle');
      const endedEpoch = startRecordingEpoch;
      loadMeetingHistory({ scan: true }).then(({ scanFailed }) => {
        if (scanFailed) reportFailedLookForRecording(endedEpoch);
      }).catch((historyError) => {
        console.warn('Could not refresh history after cancel-finalized race:', historyError);
      });
      return;
    }
    stopTimer();
    if (audioVisualizer) {
      audioVisualizer.stop();
    }
    await showStateAfterFailedCommand('cancelling');
    if (isRecordingDiscardIncompleteError(error)) {
      // The recorder words this one for the user. It names the folder.
      const message = stripIpcErrorPrefix(error.message);
      if (recordingState === 'idle') reportFailedRecording(message, message);
      else setTranscriptMessage(message, true);
    } else {
      reportUnconfirmedDiscard(error.message);
    }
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
  const { endReason } = options;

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
      clearInFlightQueueHistoryRefresh();
      renderMeetingList();
      renderActivityList();
    } else {
      // Without the recording it is not known whether it is in History, so nothing says "saved".
      setTranscriptMessage('AvaNevis couldn’t confirm that the recording was added to History. Looking for it now.', true);
      setRecordingState('idle');
      lookForUnsavedRecording().catch((scanError) => {
        console.warn('Could not look for a recording that was not confirmed:', scanError);
      });
      return;
    }

    // Unlock Start immediately after pending persist; refresh History in the background.
    setRecordingState('idle');
    showStoppedRecording(meeting, {
      endReason,
      stopErrorNote,
      transcript: window.recordingOutcomeHelpers.resolveTranscriptOutcome({
        meeting, enqueued: result.enqueued === true, audioOnly: savedAudioOnly, request: capturedSelection,
      }),
    });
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
        'Recording was saved on disk, but could not be added to History yet. Scanning for it now.',
        true,
      );
      lookForUnsavedRecording().catch((scanError) => {
        console.warn('Could not scan recordings after pending persist failure:', scanError);
      });
      setRecordingState('idle');
      return;
    }

    const notQueued = 'The recording could not be queued for transcription.';
    const isInHistory = Boolean(error?.meeting?.id) && error.code !== 'TRANSCRIPTION_DELETED';
    if (isInHistory) setTranscriptMessage(`${notQueued} ${getShortReason(error.message)}`, true);
    else reportFailedRecording(notQueued, `${notQueued} ${getShortReason(error.message)}`);
    if (error && error.meeting) {
      currentRecordingMeeting = error.meeting;
    }
    try {
      await loadMeetingHistory();
    } catch (historyError) {
      console.warn('Could not refresh history after enqueue failure:', historyError);
    }
    setRecordingState('idle');
    if (isInHistory) {
      showStoppedRecording(error.meeting, {
        endReason,
        transcript: error.code === 'TRANSCRIPTION_ALREADY_IN_FLIGHT' ? null : { state: 'not-queued' },
      });
    }
  } finally {
    activeRecordingTranscriptionSelection = null;
  }
}

/** The outcome of a stop, once the recording is in History. */
function showStoppedRecording(meeting, { endReason = '', stopErrorNote = '', transcript = null }) {
  showSavedRecording(meeting, {
    endedEarly: Boolean(endReason), endReason, hasErrors: Boolean(stopErrorNote), durationSeconds: currentRecordingDurationSeconds, transcript,
  });
  if (stopErrorNote) {
    setTranscriptMessage(`Something went wrong while saving the recording: ${getShortReason(stopErrorNote)}`, true);
  } else if (endReason) {
    const reasonShown = window.recordingOutcomeHelpers.END_REASONS.has(endReason);
    alertRecordingEndedEarly(reasonShown
      ? 'Desktop audio was lost, so the recording ended early. It was saved.'
      : 'The recording ended early. It was saved.', { reasonShown: true });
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
    closeDiscardQuestion();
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
      const isOlder = payload?.sessionId != null && activeRecordingSessionId != null && payload.sessionId !== activeRecordingSessionId;
      if (recordingState === 'starting' || recordingState === 'countdown' || (isOlder && recordingState !== 'idle')) {
        // An older recording: the one on the screen has not begun yet, or it goes on.
        if (payload?.alert) showRecordingAlert(message, 'warning');
        void loadMeetingHistory({ scan: true });
        return;
      }
      stopTimer();
      if (audioVisualizer) {
        audioVisualizer.stop();
      }
      // Main marks the recordings that ended by themselves.
      const endedEarly = payload?.alert === true;
      const endReason = getRecordingEndReason();
      if (endedEarly) alertRecordingEndedEarly(message, { reasonShown: window.recordingOutcomeHelpers.END_REASONS.has(endReason) });
      void showRecordingSavedByMain({ audioPath: payload?.audioPath, duration: payload?.duration, endedEarly, endReason });
      setRecordingState('idle');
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
      audioVisualizer.updateLevels(noteArrivingAudio(levels));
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

    if (warning.type === 'disk_space' && typeof takeDiskSpaceWarning === 'function') takeDiskSpaceWarning(warning);

    if (warning.type === 'heartbeat_lost') {
      if (recordingState === 'recording') {
        setPausedWarning(true);
      }
    } else if (warning.code === 'DESKTOP_ONLY_SOURCE_LOST' && recordingState === 'recording') {
      recordingEndReason = { epoch: startRecordingEpoch, code: warning.code };
      statusText.textContent = 'Desktop audio was lost. Saving the recording…';
      closeDiscardQuestion();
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
    // That recording is a finished file, which the look below adds to History.
    const isKept = failure.code === 'RECORDING_HISTORY_SAVE_FAILED';
    const message = isKept ? failure.message : `Recording failed: ${failure.message}`;
    if (typeof reportStorageFailure === 'function' && isRunningRecording(failure.sessionId) && reportStorageFailure(failure, message)) return;
    if (isKept) {
      setTranscriptMessage(message, true);
    } else {
      const reason = window.recordingOutcomeHelpers.describeFailureReason(failure.code, getRecordingEndReason());
      reportFailedRecording(['Recording failed.', reason].filter(Boolean).join(' '), message);
    }
    setRecordingState('idle');
    if (isKept) {
      lookForUnsavedRecording().catch((error) => {
        console.warn('Could not look for the recording that was not added to History:', error);
      });
    }
  }));
}
