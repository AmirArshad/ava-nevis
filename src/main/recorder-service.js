'use strict';

/**
 * Recorder lifecycle service for the AvaNevis main process.
 *
 * Owns recording mutable state (pythonProcess, stop/heartbeat/power-save) and
 * registers run-recording-preflight / start-recording / stop-recording.
 * Quit-during-recording helpers are exported for the composition-root
 * before-quit handler. Handler bodies are moved verbatim; deps are injected.
 */

const { createCaptureRecovery } = require('./recorder/capture-recovery');
const { createQuitDuringRecording } = require('./recorder/quit-during-recording');
const { createRecorderIpc } = require('./recorder/recorder-ipc');
const { createRecoveredRecordings } = require('./recorder/recovered-recordings');
const { createStopCancel } = require('./recorder/stop-cancel');

const CAPTURE_MODES = new Set([
  'mic-and-desktop',
  'mic-only',
  'desktop-only',
]);
const DEFAULT_CAPTURE_MODE = 'mic-and-desktop';
const LATE_DESKTOP_FAILURE_WARNING_CODES = new Set([
  'DESKTOP_RECORDING_FAILED',
  'DESKTOP_MONITOR_VANISHED',
  'DESKTOP_SPOOL_FAILED',
  'DESKTOP_AUDIO_FAILED',
  'DESKTOP_AUDIO_RESOURCE_EXHAUSTED',
]);

function normalizeCaptureMode(captureMode) {
  const normalized = captureMode === undefined ? DEFAULT_CAPTURE_MODE : captureMode;
  return CAPTURE_MODES.has(normalized) ? normalized : null;
}

/**
 * Placeholder passed to a recorder for a source this capture mode did not
 * request. Recorders never probe, open, or validate an unrequested source, but
 * argv is still positional and `--mic`/`--loopback` are `type=int` on Windows
 * and macOS — an empty selection would abort the child inside argparse with a
 * stderr-only failure instead of structured stdout JSON. Keeping the real id
 * out of argv also means an unrequested device id never reaches the child.
 */
function unrequestedDeviceIdPlaceholder(platform) {
  return platform === 'linux' ? 'none' : '-1';
}

/**
 * Resolve the argv device ids for one capture mode.
 *
 * A requested source must carry a real, non-empty selection; an unrequested
 * source is replaced by the platform placeholder so its id never reaches the
 * recorder child. Returns `{ micArg, loopbackArg }` on success, or
 * `{ error: { code, message } }` for a missing requested selection.
 */
function resolveRecorderDeviceArgs({ micId, loopbackId, captureMode, platform }) {
  const placeholder = unrequestedDeviceIdPlaceholder(platform);
  const includeMic = captureMode !== 'desktop-only';
  const includeDesktop = captureMode !== 'mic-only';
  const asArg = (value) => (value === undefined || value === null ? '' : String(value));

  const micArg = includeMic ? asArg(micId) : placeholder;
  const loopbackArg = includeDesktop ? asArg(loopbackId) : placeholder;

  if (includeMic && micArg === '') {
    return {
      error: {
        code: 'MISSING_MICROPHONE_SELECTION',
        message: 'Select a microphone before starting this recording.',
      },
    };
  }

  if (includeDesktop && loopbackArg === '') {
    return {
      error: {
        code: 'MISSING_DESKTOP_SELECTION',
        message: 'Select a desktop audio source before starting this recording.',
      },
    };
  }

  return { micArg, loopbackArg };
}

const {
  buildQuitRecordingDialogOptions,
  getRecorderModule,
  getRecordingStopTimeout,
  parseRecordingStopResult,
} = require('../main-process-helpers');

/**
 * @param {object} deps
 * @param {Function} deps.getRecordingsDir - Required for successful stop-result parsing.
 */
function createRecorderService(deps) {
  const {
    app,
    path,
    fs,
    dialog,
    powerSaveBlocker,
    pythonConfig,
    spawnTrackedPython,
    sendToRenderer,
    assertTrustedRendererSender,
    getMainWindow,
    setIsQuitting,
    getAllowImmediateQuit,
    setAllowImmediateQuit,
    getQuitWorkflowPromise,
    setQuitWorkflowPromise,
    hasInFlightAiWork = () => false,
    drainAiWorkBeforeQuit = async () => {},
    isQuitCommitted = () => false,
    isRecordingsScanInProgress = () => false,
    clearQuitCommitted = () => {},
    validateSelectedDevices,
    checkDiskSpace,
    checkAudioOutputSupport,
    getMacOSPermissionStatus,
    addMeetingToHistory,
    formatDurationForTranscript,
    getRecordingsDir,
    signalProcessTree = (proc, signal) => proc.kill(signal),
    getRecordingStopTimeoutMs = getRecordingStopTimeout,
    onCaptureStateChanged = () => {},
    notifyRecordingSafety = () => {},
    diskSpaceCheckIntervalMs = 5 * 60 * 1000,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    recordingStartupTimeoutMs = null,
    recordingCancelSettleGraceMs = 2000,
    // How long a recorder that is not ready in time may take to discard before it is killed.
    startupCancelGraceMs = 5000,
    recordingsMaintenanceGate = null,
    getBackendModuleArgs = null,
    collectPythonProcessOutput = null,
    scanRecordings = null,
    listMeetings = null,
    stageTranscriptionRequest = null,
    excludeIncompleteTranscription = null,
    resolveRecorderModule = getRecorderModule,
    terminateProcessBestEffort = async (proc) => {
      try {
        signalProcessTree(proc, 'SIGTERM');
      } catch (_) {
        try {
          proc.kill('SIGTERM');
        } catch (__) {
          // Best-effort.
        }
      }
    },
    resolveRecoveryCandidateTimeoutMsFn = null,
    // Target options for new transcription work, including the default
    // Parakeet adapter (GPU only when its runtime is ready; H-1).
    getTranscriptionTargetOptions = null,
  } = deps;

  if (typeof getRecordingsDir !== 'function') {
    throw new Error('createRecorderService requires getRecordingsDir');
  }

  // Single shared recording lifecycle state — never copy these lets into main.js.
  const recorderState = { pythonProcess: null,
    recordingStartTime: null,
    powerSaveId: null,
    recordingHeartbeat: null,
    lastLevelUpdate: null,
    heartbeatLostWarningActive: false,
    recordingStopPromise: null,
    recordingCancelPromise: null,
    stopCommandSent: false,
    cancelCommandSent: false,
    retireActiveCancelAttempt: null,
    /** Settles an in-flight start-recording Promise when cancel wins during starting. */
    activeStartupCancelSettle: null,
    /**
     * Monotonic cancel generation for start attempts.
     * Each start snapshots the value before admission; cancel bumps it so a discarded
     * waiter cannot spawn even if a later Start clears other renderer state.
     */
    startupCancelGeneration: 0,
    recordingSessionCounter: 0,
    activeRecordingSessionId: null,
    publishedCaptureState: {
      state: 'idle',
      sessionId: null,
      startedAt: null,
      captureMode: DEFAULT_CAPTURE_MODE,
      mutedSources: { mic: false, desktop: false },
      desktopDegraded: false,
    },
    /** Capture mode of the in-flight/active recording (main-process authority). */
    activeCaptureMode: DEFAULT_CAPTURE_MODE,
    activeMutedSources: { mic: false, desktop: false },
    pendingMuteAcks: { mic: 0, desktop: 0 },
    activeDesktopDegraded: false,
    activeCaptureTranscriptionRequest: null,
    // The user chose to keep this capture without transcribing it. Lives exactly as long as the request.
    activeCaptureAudioOnly: false,
    // Last structured result seen by the live stdout listener (not only stop buffer).
    lastLiveRecorderResult: null,
    // Suppress unexpected_exit UI after a stop-timeout force-kill (renderer already failed).
    suppressUnexpectedExitAfterStopTimeout: false,
    // In-flight quit-cancel persist; stop IPC awaits this before returning so the
    // alreadyPersistedForQuit flag is visible (avoids double transcribe/save).
    quitStopRecoveryPromise: null,
    diskSpaceMonitor: null,
    lastEmittedDiskSpaceLevel: null,

    // Interrupted-capture recovery (Task 10). Process-owned; push is invalidation only.
    recoveryStatus: 'idle', // idle|discovering|available|recovering|error
    /** @type {Array<object>} */
    recoveryInternalCandidates: [],
    /** @type {Array<object>} */
    recoveryFailed: [],
    recoveryActiveCandidateIndex: null,
    recoveryPromptClaimed: false,
    recoveryActionPromise: null,
    recoveryProcess: null,
    recoveryScanImportPending: false,
    /** Recovered audio whose capture-time request is not staged or excluded yet. */
    pendingRecoveredSelections: [],
    recoveryProgressMessage: null,
    recoveryLastBatchSize: 0,
    recoveryLastSuccessCount: 0 };
  // Audio paths persisted by quit-cancel recovery; stop IPC should not re-save/transcribe.
  const quitPersistedAudioPaths = new Set();

  /** A system notification for a recording event, only when the user is not looking at the window. */
  function notifyWhenAway({ title, body }) {
    const mainWindow = getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed?.() && mainWindow.isFocused?.()) {
      return;
    }
    try {
      notifyRecordingSafety({ title, body });
    } catch (error) {
      console.warn('Recording safety notification failed:', error?.message || error);
    }
  }

  function diskSpaceLevelSeverity(level) {
    if (level === 'critical') {
      return 2;
    }
    if (level === 'warning') {
      return 1;
    }
    return 0;
  }

  function stopDiskSpaceMonitor() {
    if (recorderState.diskSpaceMonitor) {
      clearIntervalFn(recorderState.diskSpaceMonitor);
      recorderState.diskSpaceMonitor = null;
    }
    recorderState.lastEmittedDiskSpaceLevel = null;
  }

  async function evaluateDiskSpaceDuringRecording(sessionId) {
    if (
      recorderState.publishedCaptureState.state !== 'recording'
      || recorderState.activeRecordingSessionId !== sessionId
    ) {
      return;
    }

    let result;
    try {
      result = await checkDiskSpace();
    } catch (error) {
      console.warn('Recording disk-space check failed:', error?.message || error);
      return;
    }

    if (
      recorderState.publishedCaptureState.state !== 'recording'
      || recorderState.activeRecordingSessionId !== sessionId
    ) {
      return;
    }

    const level = result?.level || null;
    const nextSeverity = diskSpaceLevelSeverity(level);
    const previousSeverity = diskSpaceLevelSeverity(recorderState.lastEmittedDiskSpaceLevel);
    if (nextSeverity <= previousSeverity) {
      return;
    }

    recorderState.lastEmittedDiskSpaceLevel = level;
    const message = result.warning
      || (level === 'critical'
        ? 'Less than 2 GB is available. Long recordings may run out of space.'
        : 'Less than 10 GB is available. Long recordings may run out of space.');
    const payload = {
      type: 'disk_space',
      level,
      code: level === 'critical' ? 'DISK_SPACE_CRITICAL' : 'DISK_SPACE_LOW',
      message,
      availableBytes: result.availableBytes,
      availableGB: result.availableGB,
      sessionId,
    };

    sendToRenderer('recording-warning', payload);
    sendToRenderer('recording-progress', message);

    try {
      notifyRecordingSafety({
        title: level === 'critical'
          ? 'AvaNevis disk space is critically low'
          : 'AvaNevis disk space is running low',
        body: message,
      });
    } catch (error) {
      console.warn('Recording safety notification failed:', error?.message || error);
    }
  }

  function startDiskSpaceMonitor(sessionId) {
    stopDiskSpaceMonitor();
    const intervalMs = Number.isFinite(diskSpaceCheckIntervalMs) && diskSpaceCheckIntervalMs > 0
      ? diskSpaceCheckIntervalMs
      : 5 * 60 * 1000;
    recorderState.diskSpaceMonitor = setIntervalFn(() => {
      evaluateDiskSpaceDuringRecording(sessionId).catch((error) => {
        console.warn('Recording disk-space monitor error:', error?.message || error);
      });
    }, intervalMs);
  }

  function publishCaptureState(state, sessionId = recorderState.activeRecordingSessionId, startedAt = recorderState.recordingStartTime) {
    const previousState = recorderState.publishedCaptureState.state;
    const isIdle = state === 'idle';
    recorderState.publishedCaptureState = {
      state,
      sessionId: Number.isInteger(sessionId) ? sessionId : null,
      startedAt: Number.isFinite(startedAt) ? startedAt : null,
      // Authoritative capture mode so a reloaded/hydrated renderer restores
      // source-accurate status copy and visualizer tracks instead of assuming
      // the two-source default. Idle carries the default.
      captureMode: isIdle ? DEFAULT_CAPTURE_MODE : recorderState.activeCaptureMode,
      mutedSources: isIdle
        ? { mic: false, desktop: false }
        : {
          mic: Boolean(recorderState.activeMutedSources.mic),
          desktop: Boolean(recorderState.activeMutedSources.desktop),
        },
      desktopDegraded: isIdle ? false : Boolean(recorderState.activeDesktopDegraded),
    };
    try {
      onCaptureStateChanged(getCaptureState());
    } catch (error) {
      console.warn('onCaptureStateChanged failed:', error?.message || error);
    }
    // When capture returns to idle, re-push recovery so a deferred prompt claim can fire.
    if (previousState !== 'idle' && state === 'idle' && recorderState.recoveryStatus === 'available') {
      publishRecoveryStateInvalidation();
    }
  }

  function getCaptureState() {
    return {
      ...recorderState.publishedCaptureState,
      mutedSources: { ...recorderState.publishedCaptureState.mutedSources },
    };
  }

  function sanitizeRecoveryMessage(message) {
    const text = String(message || '').trim() || 'Recovery failed';
    // Strip absolute paths (drive-letter, forward-slash Windows, UNC with spaces, POSIX)
    // and capture dirs.
    return text
      .replace(/[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*[^\\/:*?"<>|\r\n]*/g, '[path]')
      .replace(/[A-Za-z]:\/(?:[^\/\r\n]+\/)*[^\/\r\n]*/g, '[path]')
      .replace(/\\\\[^\\\r\n]+(?:\\[^\\\r\n]+)*/g, '[path]')
      .replace(/\/(?:[^\/\r\n]+\/)+[^\/:\r\n]*/g, '[path]')
      .replace(/[^\s/\\]+\.capture/gi, '[capture]')
      .slice(0, 240);
  }

  function toDisplayCandidate(candidate) {
    return {
      outputStem: candidate?.outputStem ?? null,
      startedAtIso: candidate?.startedAtIso ?? null,
      approxDurationSeconds: Number.isFinite(candidate?.approxDurationSeconds)
        ? candidate.approxDurationSeconds
        : null,
      approxBytes: Number.isFinite(candidate?.approxBytes) ? candidate.approxBytes : null,
      state: candidate?.state ?? null,
    };
  }

  function computeRecoveryTotals(candidates) {
    const list = Array.isArray(candidates) ? candidates : [];
    let approxBytes = null;
    let sawBytes = false;
    for (const item of list) {
      if (Number.isFinite(item?.approxBytes)) {
        approxBytes = (approxBytes || 0) + item.approxBytes;
        sawBytes = true;
      }
    }
    return { count: list.length, approxBytes: sawBytes ? approxBytes : null };
  }

  function clearRecordingRuntimeState(reason, options = {}) {
    const {
      expectedProcess = null,
      expectedSessionId = undefined,
      publishIdle = true,
    } = options;

    if (expectedProcess && recorderState.pythonProcess && recorderState.pythonProcess !== expectedProcess) {
      return false;
    }
    if (expectedSessionId !== undefined && recorderState.activeRecordingSessionId !== expectedSessionId) {
      return false;
    }

    if (recorderState.recordingHeartbeat) {
      clearInterval(recorderState.recordingHeartbeat);
      recorderState.recordingHeartbeat = null;
      console.log(`Recording heartbeat monitor stopped (${reason})`);
    }

    stopDiskSpaceMonitor();

    recorderState.pythonProcess = null;
    recorderState.recordingStartTime = null;
    recorderState.activeRecordingSessionId = null;
    recorderState.lastLevelUpdate = null;
    recorderState.heartbeatLostWarningActive = false;
    recorderState.lastLiveRecorderResult = null;
    recorderState.suppressUnexpectedExitAfterStopTimeout = false;
    disableRecordingPowerSaveBlocker(reason);
    resetStopWorkflowState();

    recorderState.activeCaptureTranscriptionRequest = null;
    recorderState.activeCaptureAudioOnly = false;
    recorderState.activeMutedSources = { mic: false, desktop: false };
    recorderState.pendingMuteAcks = { mic: 0, desktop: 0 };
    recorderState.activeDesktopDegraded = false;
    if (publishIdle) {
      recorderState.activeCaptureMode = DEFAULT_CAPTURE_MODE;
      publishCaptureState('idle', null, null);
    }
    return true;
  }

  function markQuitPersistedAudioPath(audioPath) {
    if (audioPath) {
      quitPersistedAudioPaths.add(String(audioPath));
    }
  }

  function consumeQuitPersistedFlag(result) {
    if (!result?.audioPath) {
      return result;
    }
    const key = String(result.audioPath);
    if (!quitPersistedAudioPaths.has(key)) {
      return result;
    }
    quitPersistedAudioPaths.delete(key);
    return {
      ...result,
      alreadyPersistedForQuit: true,
    };
  }

  function disableRecordingPowerSaveBlocker(reason = 'recording stopped') {
    if (recorderState.powerSaveId !== null) {
      powerSaveBlocker.stop(recorderState.powerSaveId);
      recorderState.powerSaveId = null;
      console.log(`Power save blocker disabled (${reason})`);
    }
  }

  function resetStopWorkflowState() {
    recorderState.recordingStopPromise = null;
    recorderState.recordingCancelPromise = null;
    recorderState.retireActiveCancelAttempt = null;
    recorderState.stopCommandSent = false;
    recorderState.cancelCommandSent = false;
  }

  function settleActiveStartupAsCancelled() {
    if (typeof recorderState.activeStartupCancelSettle === 'function') {
      const settle = recorderState.activeStartupCancelSettle;
      recorderState.activeStartupCancelSettle = null;
      try {
        settle();
      } catch (error) {
        console.warn('Failed to settle cancelled startup:', error?.message || error);
      }
    }
  }

  // The request of each recording that was stopped, until History holds it. Handing one out does not
  // remove it: the save it is for can fail.
  const capturedTranscriptionByAudioPath = new Map();

  function rememberCapturedTranscriptionRequest(audioPath, request) {
    if (!audioPath || !request || typeof request !== 'object') {
      return;
    }
    capturedTranscriptionByAudioPath.set(path.resolve(String(audioPath)), request);
  }

  function consumeCapturedTranscriptionRequest(audioPath) {
    if (!audioPath) {
      return null;
    }
    return capturedTranscriptionByAudioPath.get(path.resolve(String(audioPath))) || null;
  }

  /**
   * After a failed save the scan adds the recording to History without the engine and language that
   * the user chose. This stores them with it, so that a retry uses them.
   */
  async function storeRequestsOfUnsavedRecordings() {
    if (capturedTranscriptionByAudioPath.size === 0 || !listMeetings || !stageTranscriptionRequest) {
      return;
    }
    const meetings = await listMeetings();
    for (const [audioPath, request] of [...capturedTranscriptionByAudioPath]) {
      const meeting = meetings.find((item) => item?.audioPath && path.basename(item.audioPath) === path.basename(audioPath));
      if (!meeting) {
        continue;
      }
      // The scan writes engine "unknown" when it finds the waiting-for-transcription file of a failed save.
      const isTranscribed = meeting.transcriptionStatus === 'completed'
        && meeting.transcriptionResult?.engine !== 'unknown';
      // An audio-only recording waits for the user, and a stored request would queue it.
      if (!meeting.transcriptionRequest && !isTranscribed && !isCapturedAudioOnly(audioPath)) {
        const staged = await stageTranscriptionRequest(meeting.id, request);
        if (staged?.transcriptionRequest?.attemptId !== request.attemptId) {
          continue;
        }
      }
      capturedTranscriptionByAudioPath.delete(audioPath);
    }
  }

  // Paths of finished audio-only captures awaiting finalization. Consumed once finalizeRecordingTranscription
  // has saved the recording, so the set stays bounded and a failed save keeps the choice.
  const capturedAudioOnlyPaths = new Set();

  function isCapturedAudioOnly(audioPath) {
    return Boolean(audioPath) && capturedAudioOnlyPaths.has(path.resolve(String(audioPath)));
  }

  function consumeCapturedAudioOnly(audioPath) {
    if (!audioPath) {
      return false;
    }
    return capturedAudioOnlyPaths.delete(path.resolve(String(audioPath)));
  }

  // What main froze at start goes on every saved result: the request, and the audio-only choice.
  function attachCapturedTranscriptionSelection(parsed, selection, audioOnly = false) {
    if (
      !parsed
      || parsed.cancelled
      || !parsed.audioPath
      || (parsed.success !== true && parsed.success !== false)
    ) {
      return parsed;
    }
    const attached = {
      ...(selection && !parsed.transcriptionSelection ? { transcriptionSelection: selection } : {}),
      ...(audioOnly ? { audioOnly: true } : {}),
    };
    return Object.keys(attached).length > 0 ? { ...parsed, ...attached } : parsed;
  }

  function parseRecordingStopResultFromStdout(stdoutData, selection = null, audioOnly = false) {
    return attachCapturedTranscriptionSelection(parseRecordingStopResult(stdoutData, {
      existsSync: fs.existsSync,
      getRecordingsDir,
    }), selection, audioOnly);
  }

  async function promptForForcedQuit(quitState, stopError) {
    const options = buildQuitRecordingDialogOptions({
      quitState,
      stopErrorMessage: stopError?.message,
    });

    const quitPromptWindow = getMainWindow();
    if (quitPromptWindow && !quitPromptWindow.isDestroyed()) {
      return dialog.showMessageBox(quitPromptWindow, options);
    }

    return dialog.showMessageBox(options);
  }

  async function persistStoppedRecordingForQuit(recordingInfo) {
    return persistRecoveredRecording(recordingInfo, {
      title: 'Recording saved before quit',
      heading: 'Recording Saved Before Quit',
      body: [
        'Transcription was not completed because the app quit while recording was active.',
        'Open AvaNevis again to keep this recording in history.',
      ].join('\n'),
    });
  }

  async function persistRecoveredRecordingAfterUnexpectedExit(recordingInfo) {
    if (recordingInfo.endReason) {
      return persistRecoveredRecording(recordingInfo, {
        title: 'Recording ended early',
        heading: 'Recording Ended Early',
        body: [
          'Desktop audio was lost, so the recording ended early. The audio up to that moment was saved.',
          'Open History to continue with this recording.',
        ].join('\n'),
      });
    }
    return persistRecoveredRecording(recordingInfo, {
      title: 'Recording recovered after unexpected exit',
      heading: 'Recording Recovered After Unexpected Exit',
      body: [
        'The recorder exited unexpectedly, but the audio file was recovered.',
        'Open History to continue with this recording.',
      ].join('\n'),
    });
  }

  function getQuitInterceptInputs() {
    return {
      hasRecordingProcess: Boolean(recorderState.pythonProcess),
      recordingStartTime: recorderState.recordingStartTime,
      stopInProgress: Boolean(recorderState.recordingStopPromise),
      cancelInProgress: Boolean(recorderState.recordingCancelPromise),
    };
  }

  function forceKillRecordingOnShutdown() {
    if (recorderState.recordingHeartbeat) {
      clearInterval(recorderState.recordingHeartbeat);
      recorderState.recordingHeartbeat = null;
    }
    if (recorderState.pythonProcess) {
      try {
        signalProcessTree(recorderState.pythonProcess, 'SIGKILL');
      } catch (e) {
        // Process might already be dead, ignore
      }
    }
  }

  // Recovery and the saving of recovered recordings call each other, so one name is forwarded.
  const {
    mergeRecoveredSelections,
    stageRecoveredTranscriptionRequests,
    persistRecoveredRecording,
  } = createRecoveredRecordings({
    path, fs, addMeetingToHistory, formatDurationForTranscript, listMeetings, stageTranscriptionRequest,
    excludeIncompleteTranscription, recorderState,
    runCaptureRecoveryPython: (...args) => runCaptureRecoveryPython(...args),
  });

  const {
    discoverInterruptedCaptures,
    getRecordingRecoveryState,
    recoverInterruptedCaptures,
    deferRecordingRecovery,
    notifyScanImportSucceeded,
    publishRecoveryStateInvalidation,
    runCaptureRecoveryPython,
  } = createCaptureRecovery({
    pythonConfig, spawnTrackedPython, sendToRenderer, isQuitCommitted, getRecordingsDir,
    recordingsMaintenanceGate, getBackendModuleArgs, collectPythonProcessOutput, scanRecordings,
    terminateProcessBestEffort, resolveRecoveryCandidateTimeoutMsFn, recorderState, getCaptureState,
    sanitizeRecoveryMessage, toDisplayCandidate, computeRecoveryTotals, mergeRecoveredSelections,
    stageRecoveredTranscriptionRequests,
  });

  const {
    stopRecordingProcess,
    cancelRecordingProcess,
    waitForRecordingStop,
    waitForRecordingCancel,
  } = createStopCancel({
    getRecordingStopTimeoutMs, recordingCancelSettleGraceMs, terminateProcessBestEffort, recorderState,
    publishCaptureState, getCaptureState, clearRecordingRuntimeState, resetStopWorkflowState,
    settleActiveStartupAsCancelled, parseRecordingStopResultFromStdout,
  });

  const { handleQuitDuringRecording } = createQuitDuringRecording({
    app, sendToRenderer, setIsQuitting, getAllowImmediateQuit, setAllowImmediateQuit,
    getQuitWorkflowPromise, setQuitWorkflowPromise, hasInFlightAiWork, drainAiWorkBeforeQuit,
    clearQuitCommitted, recorderState, clearRecordingRuntimeState, markQuitPersistedAudioPath, notifyWhenAway,
    waitForRecordingStop, promptForForcedQuit, persistStoppedRecordingForQuit, forceKillRecordingOnShutdown,
  });

  const { registerIpc } = createRecorderIpc({
    LATE_DESKTOP_FAILURE_WARNING_CODES, normalizeCaptureMode, resolveRecorderDeviceArgs, app, path, fs,
    powerSaveBlocker, pythonConfig, spawnTrackedPython, sendToRenderer, assertTrustedRendererSender,
    getMainWindow, getQuitWorkflowPromise, isQuitCommitted, isRecordingsScanInProgress,
    validateSelectedDevices, checkDiskSpace, checkAudioOutputSupport, getMacOSPermissionStatus,
    recordingStartupTimeoutMs, startupCancelGraceMs, terminateProcessBestEffort, recordingsMaintenanceGate,
    resolveRecorderModule, notifyWhenAway,
    getTranscriptionTargetOptions, recorderState, startDiskSpaceMonitor, publishCaptureState,
    getCaptureState, discoverInterruptedCaptures, getRecordingRecoveryState, deferRecordingRecovery,
    recoverInterruptedCaptures, clearRecordingRuntimeState, consumeQuitPersistedFlag,
    rememberCapturedTranscriptionRequest, capturedAudioOnlyPaths, attachCapturedTranscriptionSelection,
    cancelRecordingProcess, waitForRecordingStop, waitForRecordingCancel,
    persistRecoveredRecordingAfterUnexpectedExit,
  });

  return {
    getQuitInterceptInputs,
    handleQuitDuringRecording,
    forceKillRecordingOnShutdown,
    clearRecordingRuntimeState,
    getCaptureState,
    stopRecordingProcess,
    cancelRecordingProcess,
    waitForRecordingStop,
    waitForRecordingCancel,
    parseRecordingStopResultFromStdout,
    discoverInterruptedCaptures,
    getRecordingRecoveryState,
    recoverInterruptedCaptures,
    deferRecordingRecovery,
    notifyScanImportSucceeded: () => {
      storeRequestsOfUnsavedRecordings().catch((error) => {
        console.warn('Could not store the transcription choice of a recovered recording:', error?.message || error);
      });
      notifyScanImportSucceeded();
    },
    consumeCapturedTranscriptionRequest,
    consumeCapturedAudioOnly,
    isCapturedAudioOnly,
    registerIpc,
  };
}

function registerRecorderService(ipcMain, deps) {
  const service = createRecorderService(deps);
  service.registerIpc(ipcMain);
  return service;
}

module.exports = { createRecorderService, registerRecorderService };
