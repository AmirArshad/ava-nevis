// One recording from preflight and countdown to stop, discard and transcription.

/** Capture-time engine/language/model. Stop and finalize use this, not live Settings. */
let activeRecordingTranscriptionSelection = null;
let activeRecordingAudioOnly = false;
let parakeetPreRecordModalOpen = false;
let parakeetPreRecordCheckInFlight = false;
/** From the first check of a start until it leaves idle or is given up. Another question would come over its own. */
let startQuestionsOpen = false;
/** Bumped to invalidate an in-flight startRecording() when Discard wins during starting/countdown. */
let startRecordingEpoch = 0;
/** Set when the user confirms Discard during starting/countdown/preflight. */
let discardRequestedForStart = false;
/** From a click on Discard until its answer is known, so that a second click does nothing. */
let discardDecisionPending = false;
let discardQuestionOpen = false;
/** The start, by startRecordingEpoch, whose stop runs in stopRecording and tells the outcome itself. */
let runningStopEpoch = null;
const UNSAVED_RECORDING_HINT = 'AvaNevis will check whether the audio can be recovered. If it can, you’ll see Recover here.';
const UNSAVED_RECORDING = ['The recording could not be saved.', UNSAVED_RECORDING_HINT];
const NOTHING_RECORDED = 'Recording stopped before it started. Nothing was saved.';
const DISCARDED = 'Recording discarded. Nothing was saved.';
const COUNTDOWN_SECONDS = 3;
/** The start, by startRecordingEpoch, whose recorder has lost its only source. Main saves it, and nothing is recorded. */
let captureEndedEpoch = null;
/** The session that lost its only source before main answered its start. */
let sessionLostBeforeStarted = null;
let currentAudioFile = null;
let currentRecordingDurationSeconds = 0;

/** What the lists show: the IDs, and for an ID that is only a place in the list also the name of the device there. */
function readStartDevices() {
  const devices = { micId: micSelect.value, desktopId: desktopSelect.value };
  if (isPlaceInDeviceList(devices.micId)) devices.micDevice = readShownDevice('mic');
  if (isPlaceInDeviceList(devices.desktopId)) devices.desktopDevice = readShownDevice('desktop');
  return devices;
}

/** The devices of a start as main takes them. */
function getDeviceRequest(devices) {
  return {
    micId: toOpaqueDeviceId(devices.micId),
    loopbackId: toOpaqueDeviceId(devices.desktopId),
    ...(devices.micDevice && { micDevice: devices.micDevice }),
    ...(devices.desktopDevice && { loopbackDevice: devices.desktopDevice }),
  };
}

/**
 * Reads the devices again and lets main check them. Main uses one reading for both, so a start does not wait longer
 * for the first; when it is late or fails, the start goes on without it. `devices` then holds what main has checked,
 * and that is recorded. Null when a device is gone.
 */
async function askRecordingPreflight(devices, startWasDiscarded) {
  const ask = () => window.electronAPI.runRecordingPreflight({
    ...getDeviceRequest(devices),
    captureMode: devices.captureMode,
  });
  const refreshed = refreshDevicesBeforeStart();
  const asked = ask();
  await Promise.race([refreshed, asked]);
  if (startWasDiscarded() || !takeShownDevices(devices)) return asked;
  asked.catch(() => {}); // It was about a device that has another ID now, or is gone.
  return validateStartSources({ ...getCaptureModeSources(devices.captureMode), ...devices }) ? ask() : null;
}

/** Puts the devices that the lists show now into `devices`. Tells whether one has changed. */
function takeShownDevices(devices) {
  dropDeviceListOfStart();
  const { micId, desktopId } = devices;
  Object.assign(devices, readStartDevices());
  return devices.micId !== micId || devices.desktopId !== desktopId;
}

/**
 * The wait before a second attempt. Devices that come or go can be why the first one failed, so `devices` gets the IDs
 * that they have after it. False when the start is over: it was discarded, or a device is gone.
 */
async function waitForSecondAttempt(devices, startWasDiscarded) {
  countdownValue = 0; // "Still starting…"
  updateButtonUI();
  await new Promise((resolve) => { setTimeout(resolve, 1000); });
  if (startWasDiscarded()) return false;
  await Promise.race([refreshDevicesBeforeStart(), new Promise((resolve) => { setTimeout(resolve, RETRY_DEVICE_LIST_MS); })]);
  if (startWasDiscarded()) return false;
  takeShownDevices(devices);
  return validateStartSources({ ...getCaptureModeSources(devices.captureMode), ...devices });
}

async function runRecordingPreflightChecks(devices, startWasDiscarded) {
  const report = await askRecordingPreflight(devices, startWasDiscarded);
  if (!report || startWasDiscarded()) return false;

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
      askWaitingRecoveryQuestion();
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
      if (event.key === 'Enter' && event.repeat) {
        // The key that pressed Start is still held. It answers nothing.
        event.preventDefault();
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
  const readSources = () => ({ includeMic, includeDesktop, micId: micSelect.value, desktopId: desktopSelect.value });
  if (!validateStartSources(readSources())) return;

  let recordAudioOnly = false;
  startQuestionsOpen = true;
  try {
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
        const { engine } = getTranscriptionModel();
        const readStatus = {
          [ENGINE_QWEN3_ASR]: () => refreshQwen3AsrEngineStatus({ includeStorage: false, allowWhileBusy: qwenEngineStatus === null }),
          [ENGINE_TINYASR]: refreshTinyAsrEngineStatus,
        }[engine] || (() => window.electronAPI.getTranscriptionEngineStatus(buildParakeetIpcOptions({ includeStorage: false })));
        const fetched = await readPreRecordParakeetStatus(readStatus);
        if (fetched) {
          if (engine === ENGINE_PARAKEET) parakeetEngineStatus = fetched;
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

    /** What had the focus before the question about the engine. */
    let startControl = null;
    if (
      typeof shouldShowPreRecordParakeetPrompt === 'function'
      && shouldShowPreRecordParakeetPrompt(currentParakeetStatus)
    ) {
      startControl = document.activeElement;
      const { decision, focusRepair, engine } = await promptParakeetBeforeRecording(currentParakeetStatus);
      if (decision === 'setup') {
        if (engine === ENGINE_TINYASR) void offerTinyAsrModel(currentParakeetStatus.modelId, { language: currentParakeetStatus.languageLabel });
        else openSettingsAtTranscription({ focusRepair, engine });
        return;
      }
      if (decision !== 'record-audio-only' || recordingState !== 'idle') {
        return;
      }
      recordAudioOnly = true;
    }

    // The last question. Nothing of the start has begun before its answer.
    if (!hasSeenRecordingReminder() && !await askRecordingReminder(startControl)) return;

    // The lists could be changed while the start waited for a check or an answer.
    if (!validateStartSources(readSources())) return;

    activeCaptureMode = captureMode;
    activeRecordingTag = selectedRecordingTag;
    activeRecordingAudioOnly = recordAudioOnly;

    // Transition synchronously out of 'idle' before any await (including stopping
    // Test mic) so double-clicks or concurrent Test mic starts cannot re-enter.
    setRecordingState('starting');
  } finally {
    startQuestionsOpen = false;
    askWaitingRecoveryQuestion();
  }

  const startAttempt = createStartAttempt();
  const { isCurrentStartAttempt, startWasDiscarded, setIdleIfCurrentStart } = startAttempt;
  /** What is recorded. The lists are locked from here on, and only the checks change it. */
  const devices = { ...readStartDevices(), captureMode };

  try {
    if (typeof stopMicPreflight === 'function') {
      await stopMicPreflight();
    }
    if (startWasDiscarded()) {
      addLog('Recording discarded during startup checks.', 'warning');
      setIdleIfCurrentStart();
      return;
    }
    const preflightPassed = await runRecordingPreflightChecks(devices, startWasDiscarded);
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
    alert(window.recordingOutcomeHelpers.describeStartFailure(error, inferRendererHostFamily(navigator.platform)).message);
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
        if (!await waitForSecondAttempt(devices, startWasDiscarded)) {
          setIdleIfCurrentStart();
          return;
        }
      } else {
        addLog('Starting recording…');
      }

      // Start countdown in parallel with backend initialization
      // A failed attempt named its session. This attempt gets a new one in main.
      activeRecordingSessionId = null;
      sessionLostBeforeStarted = null;
      resetActiveRecordingMuteState();
      setRecordingState('countdown');

      const cancelCountdown = startCountdown();
      // Answers when the recorder keeps audio, which is at the end of the countdown or later.
      const recordingResult = await window.electronAPI.startRecording({
        ...getDeviceRequest(devices),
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
        // The whole answer goes with it: its code of the cause decides what the user is told.
        throw Object.assign(new Error(recordingResult.message || 'Recording failed to start.'), { startFailure: recordingResult });
      }

      if (recordingResult?.sessionId != null) {
        activeRecordingSessionId = recordingResult.sessionId;
        tellMainRecordingTag();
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
    alert(missingDevices.has('mic') ? DEVICE_CHOICES.mic.missing : 'Select a microphone.');
    return false;
  }

  if (includeDesktop && !desktopId) {
    alert(missingDevices.has('desktop') ? DEVICE_CHOICES.desktop.missing : 'Select a desktop audio source.');
    return false;
  }

  if (includeDesktop && !includeMic && isDesktopCaptureDisabledSelection(desktopId)) {
    alert('Select a desktop audio source to record desktop only.');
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
      if (!startWasDiscarded()) returnRecordLanguage();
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
        const told = withPlainReason(cancelResult?.message || cancelResult?.error || '', 'Couldn’t confirm that the recording was discarded.');
        setTranscriptMessage(told.words, true, told.details);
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
      const told = withPlainReason(error, 'Couldn’t confirm that the recording was discarded.');
      setTranscriptMessage(told.words, true, told.details);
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
  const hasEnded = sessionLostBeforeStarted !== null && sessionLostBeforeStarted === recordingResult.sessionId;
  if (hasEnded) captureEndedEpoch = startRecordingEpoch;
  setRecordingState('recording');

  // Update UI
  if (hasEnded) {
    showSourceLost();
  } else {
    startTimer();
    audioVisualizer.start(captureMode);
  }
  syncSourceMuteControlsUI();

  // Clear previous session meeting pointer; Activity shows queue rows.
  currentRecordingMeeting = null;
  currentRecordingDurationSeconds = 0;
  addLog('Recording started.');
  if (recordingResult?.desktopFailedToStart) {
    setTranscriptMessage('Desktop audio could not be started. This recording has only your microphone.', true);
  }
}

function reportStartFailure(error, maxAttempts) {
  // All attempts failed. The recorder's own text is for the log only.
  addLog(`Recording failed after ${maxAttempts} attempts: ${error.message || 'Unknown error'}`, 'error');

  const hostFamily = inferRendererHostFamily(navigator.platform);
  const { message, needsPermission } = window.recordingOutcomeHelpers.describeStartFailure(error.startFailure || error, hostFamily);
  const guidance = needsPermission ? getRecordingPermissionFailureGuidance(hostFamily) : null;
  if (guidance?.kind !== 'macos-settings') {
    alert(message);
  } else if (confirm(`${message}\n\nOpen System Settings now?`)) {
    window.electronAPI.openSystemSettings(guidance.openSettings);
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
    if (!isCaptureEnded()) freezePresenceClock();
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
      addLog('Recording was already saved during quit cancel. Open Library to continue.', 'warning');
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
          stopError: result,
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
      const told = withPlainReason(result, ...UNSAVED_RECORDING);
      if (typeof reportStorageFailure === 'function' && epoch === startRecordingEpoch && reportStorageFailure(result, [told.words, told.details].filter(Boolean).join(' '))) return;
      reportUnsavedRecording(result, epoch);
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
      reportUnsavedRecording({ code: 'RECORDING_STOP_NO_AUDIO' }, epoch);
      setRecordingState('idle');
    }

  } catch (error) {
    console.error('Failed to stop recording:', error);
    stopTimer();
    audioVisualizer.stop();
    await showStateAfterFailedCommand('stopping');
    if (recordingState === 'recording') {
      const told = withPlainReason(error, 'The recording could not be stopped and is still running. Try again.');
      setTranscriptMessage(told.words, true, told.details);
    } else if (recordingState === 'idle') {
      reportUnsavedRecording(error, epoch);
    } else {
      // Main is still busy with it. The outcome comes when that is over.
      const told = withPlainReason(error, ...UNSAVED_RECORDING);
      setTranscriptMessage(told.words, true, told.details);
    }
  } finally {
    // An older stop can be answered while a newer one runs.
    if (runningStopEpoch === epoch) runningStopEpoch = null;
  }
}

/**
 * What a person reads about a failure: `sentence`, the plain reason when one is known, then what comes
 * `after` it. The raw text is the details, which go to the log and behind "Details".
 */
function withPlainReason(failure, sentence, ...after) {
  const { reason, details } = window.recordingOutcomeHelpers.describeRecordingReason(failure);
  return { words: [sentence, reason, ...after].filter(Boolean).join(' '), reason, details: details === sentence ? '' : details };
}

function reportUnsavedRecording(failure, epoch) {
  const { words, details } = withPlainReason(failure, ...UNSAVED_RECORDING);
  reportFailedRecording(words, details, epoch);
}

/**
 * Scans for a recording that was not added to History. The scan starts the resume, which stores the
 * chosen engine; asking for the resume again waits for that, so that the list then shows Retry.
 */
async function lookForUnsavedRecording() {
  const epoch = startRecordingEpoch;
  await lookForRecording(epoch, { whenAdded: async () => {
    await window.electronAPI.resumePendingTranscriptions();
    await loadMeetingHistory();
  } });
}

/** The audio is saved, but the request to transcribe it was refused before the recording came into History. */
function lookForRefusedRecording() {
  lookForUnsavedRecording().catch((error) => {
    console.warn('Could not look for the recording whose transcription was refused:', error);
  });
}

/**
 * The only source was lost and main saves the recording. The state stays `recording` until main says how that went,
 * because a failure during `stopping` is left to the stop that a person asked for, and here nobody did. Stop can still
 * be pressed: it asks main for the result.
 */
function showCaptureEnded() {
  captureEndedEpoch = startRecordingEpoch;
  freezePresenceClock();
  stopTimer();
  audioVisualizer?.stop();
  stopAskingTimeLeft();
  showRecordingTimeLeft(null);
  closeDiscardQuestion();
  updateDiscardRecordingButtonVisibility();
  syncSourceMuteControlsUI();
  updateRecordingPresenceUI();
  renderActivityList();
  updateButtonUI();
}

function showSourceLost() {
  recordingEndReason = { epoch: startRecordingEpoch, code: 'DESKTOP_ONLY_SOURCE_LOST' };
  showCaptureEnded();
}

/** True while the page still waits for the end of a recording that records nothing any more. */
function isCaptureEnded() {
  return recordingState === 'recording' && captureEndedEpoch === startRecordingEpoch;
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
function reportUnconfirmedDiscard(failure) {
  if (recordingState === 'idle') {
    const { words, details } = withPlainReason(failure, 'Couldn’t confirm that the recording was discarded.', 'If the audio was not discarded, AvaNevis will offer to recover it.');
    reportFailedRecording(words, details);
    return;
  }
  // Still running, or main is still busy with it, and then the poll tells the outcome when that is over.
  const { words, details } = withPlainReason(failure, recordingState === 'recording'
    ? 'Couldn’t discard the recording. It is still running. Try again.'
    : 'Couldn’t confirm that the recording was discarded.');
  setTranscriptMessage(words, true, details);
}

async function discardRecording() {
  if (discardDecisionPending || isCaptureEnded() || !shouldShowDiscardRecordingControl(recordingState)) {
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
    freezePresenceClock();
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
      freezePresenceClock();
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
      lookForRecording(startRecordingEpoch).catch((historyError) => {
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
      if (recordingState === 'idle') reportFailedRecording(message);
      else setTranscriptMessage(message, true);
    } else {
      reportUnconfirmedDiscard(error);
    }
  }
}

// Enqueue transcription after stop. PR2: unlock Start as soon as pending persist
// succeeds; main owns the composite job and Activity is driven by queue-state.
async function transcribeAudio(options = {}) {
  // The selection captured when recording started (Parakeet v3, Decision T1).
  const capturedSelection = options.transcriptionSelection
    || activeRecordingTranscriptionSelection
    || snapshotTranscriptionSelection(getRunningRecordLanguage());
  const language = capturedSelection?.language || 'auto';
  const capturedEngine = capturedSelection?.engine || 'parakeet';
  const modelSize = capturedEngine === ENGINE_PARAKEET ? 'Parakeet v3' : window.languageModelHelpers.getModelName(capturedSelection.modelId);
  const stopErrorNote = typeof options.stopErrorNote === 'string' ? options.stopErrorNote : '';
  const { endReason, stopError = null } = options;

  const selection = isSupportedTranscriptionLanguage(language, capturedEngine) ? { ok: true } : { ok: false };
  if (!selection.ok) {
    reportUnsupportedTranscriptionSelection(selection);
    activeRecordingTranscriptionSelection = null;
    setRecordingState('idle');
    if (currentAudioFile) lookForRefusedRecording();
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
      takeRecordingTag();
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
        addLog('Audio saved to Library without a transcript.');
      } else {
        addLog(`Queued transcription for ${meeting.title || meeting.id}`);
        recordingView.fresh.add(String(meeting.id));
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
      setTranscriptMessage('AvaNevis couldn’t confirm that the recording was added to Library. Looking for it now.', true);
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
      stopError,
      transcript: window.recordingOutcomeHelpers.resolveTranscriptOutcome({
        meeting, enqueued: result.enqueued === true, audioOnly: savedAudioOnly, request: capturedSelection,
      }),
    });
    void loadMeetingHistory().catch((historyError) => {
      console.warn('Background history refresh after enqueue failed:', historyError);
    });
  } catch (error) {
    console.error('Failed to enqueue transcription:', error);
    const hasSavedMeeting = Boolean(error?.meeting?.id);

    if (error && (
      error.code === 'UNSUPPORTED_LANGUAGE'
      || error.code === 'UNSUPPORTED_MODEL'
      || error.code === 'PARAKEET_UNSUPPORTED_LANGUAGE'
      || error.code === 'WHISPER_RETIRED'
    )) {
      // Stale/policy-skewed selection rejected by main: show the supported-
      // selection explanation instead of a generic enqueue failure.
      reportUnsupportedTranscriptionSelection({ message: error.message });
      if (!hasSavedMeeting) {
        setRecordingState('idle');
        lookForRefusedRecording();
        return;
      }
      try {
        await loadMeetingHistory();
      } catch (historyError) {
        console.warn('Could not refresh history after enqueue failure:', historyError);
      }
      setRecordingState('idle');
      return;
    }

    addLog(`Error: ${error.message}`, 'error');

    if (!hasSavedMeeting && (error?.code === 'PENDING_MEETING_PERSIST_FAILED' || error?.code === 'ENOSPC')) {
      const notAdded = withPlainReason(
        error,
        'Recording was saved on disk, but could not be added to Library yet.',
        'Scanning for it now.',
      );
      setTranscriptMessage(notAdded.words, true, notAdded.details);
      lookForUnsavedRecording().catch((scanError) => {
        console.warn('Could not scan recordings after pending persist failure:', scanError);
      });
      setRecordingState('idle');
      return;
    }

    const told = withPlainReason(error, 'The recording could not be queued for transcription.');
    const isInHistory = hasSavedMeeting && error.code !== 'TRANSCRIPTION_DELETED';
    if (isInHistory) setTranscriptMessage(told.words, true, told.details);
    else reportFailedRecording(told.words, told.details);
    if (!hasSavedMeeting) {
      // Main threw, and its error arrives without a code. The audio is a finished file.
      setRecordingState('idle');
      lookForRefusedRecording();
      return;
    }
    currentRecordingMeeting = error.meeting;
    try {
      await loadMeetingHistory();
    } catch (historyError) {
      console.warn('Could not refresh history after enqueue failure:', historyError);
    }
    setRecordingState('idle');
    if (isInHistory) {
      showStoppedRecording(error.meeting, {
        endReason,
        stopError,
        transcript: error.code === 'TRANSCRIPTION_ALREADY_IN_FLIGHT' ? null : { state: 'not-queued' },
      });
    }
  } finally {
    activeRecordingTranscriptionSelection = null;
  }
}

/** The outcome of a stop, once the recording is in History. */
function showStoppedRecording(meeting, { endReason = '', stopError = null, transcript = null }) {
  const problem = stopError ? withPlainReason(stopError, 'Something went wrong while saving the recording.') : null;
  showSavedRecording(meeting, {
    endedEarly: Boolean(endReason), endReason, hasErrors: Boolean(problem), errorReason: problem?.reason, durationSeconds: currentRecordingDurationSeconds, transcript,
  });
  if (problem) {
    // The line says it. A message only when the line is not in sight.
    addLog([problem.words, problem.details].filter(Boolean).join(' '), 'error');
    if (!isRecordScreenShown()) showRecordingFailure(problem.words, problem.details);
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
    if (recordingState === 'stopping' && !data?.logOnly) {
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
        : 'Recording saved during quit attempt. Open Library to continue.';
      addLog(message, 'warning');
      if (isStartingRecording() || isOlderRecording(payload?.sessionId)) {
        // An older recording: the one on the screen has not begun yet, goes on, or has a line of its own.
        if (payload?.alert) showRecordingAlert(message, 'warning');
        loadMeetingHistory({ scan: true }).then(() => markRecordingSavedByMainAsNew(payload?.audioPath))
          .catch((error) => console.warn('Could not refresh history after a recording that main saved:', error));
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
      void showRecordingSavedByMain({ audioPath: payload?.audioPath, duration: payload?.duration, savedTag: payload?.savedTag, endedEarly, endReason });
      setRecordingState('idle');
    }));
  }

  registerCleanup(window.electronAPI.onRecordingInitProgress((progress) => {
    if (progress.stage === 'started') {
      return;
    }

    // Show detailed progress during recording initialization
    addLog(progress.message);
    if (isStartingRecording()) statusText.textContent = progress.message;
  }));
}

function isStartingRecording() {
  return recordingState === 'starting' || recordingState === 'countdown';
}

/** Whether main speaks of a recording before the one that is starting. It must not end or change that start. */
function isBeforeThisStart(sessionId) {
  return isStartingRecording() && isOlderRecording(sessionId);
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
    if (audioVisualizer && recordingState === 'recording' && !isCaptureEnded()) {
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
    if (isBeforeThisStart(warning?.sessionId)) {
      addLog(`From the recording before: ${warning.message}`, 'warning');
      return;
    }
    console.error('Recording warning:', warning);
    addLog(`⚠️ ${warning.message}`, warning.level === 'error' ? 'error' : 'warning');

    if (warning.help) {
      addLog(warning.help, 'warning');
    }
    // Main marks the few warnings that the user has to see at once, and each only once.
    if (warning.alert) {
      showRecordingAlert(window.recordingOutcomeHelpers.describeRecordingWarning(warning, LATE_DESKTOP_FAILURE_WARNING_CODES), 'warning');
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
      showSourceLost();
    } else if (warning.code === 'DESKTOP_ONLY_SOURCE_LOST' && recordingState === 'countdown') {
      // Main sends it at once, and its answer to the start can come after it.
      sessionLostBeforeStarted = warning.sessionId ?? null;
    } else if (warning.level !== 'error' && (recordingState === 'initializing' || recordingState === 'countdown')) {
      // An error is told by the failed start itself, in plain words.
      statusText.textContent = window.recordingOutcomeHelpers.describeRecordingWarning(warning, LATE_DESKTOP_FAILURE_WARNING_CODES);
    }
  }));

  registerCleanup(window.electronAPI.onRecordingFailed((failure) => {
    if (failure?.sessionId != null && activeRecordingSessionId != null && failure.sessionId !== activeRecordingSessionId) {
      console.warn('Ignoring stale recording failure:', failure);
      return;
    }
    if (isBeforeThisStart(failure?.sessionId)) {
      addLog(`From the recording before: ${failure.message}`, 'warning');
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
      const reason = window.recordingOutcomeHelpers.describeFailureReason(failure, getRecordingEndReason());
      reportFailedRecording(['Recording failed.', reason].filter(Boolean).join(' '), window.errorMessageHelpers.removePrivatePaths(failure.message));
    }
    setRecordingState('idle');
    if (isKept) {
      lookForUnsavedRecording().catch((error) => {
        console.warn('Could not look for the recording that was not added to History:', error);
      });
    }
  }));
}
