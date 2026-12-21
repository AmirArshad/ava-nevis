'use strict';

/**
 * Recorder lifecycle service for the AvaNevis main process.
 *
 * Owns recording mutable state (pythonProcess, stop/heartbeat/power-save) and
 * registers run-recording-preflight / start-recording / stop-recording.
 * Quit-during-recording helpers are exported for the composition-root
 * before-quit handler. Handler bodies are moved verbatim; deps are injected.
 */

const os = require('os');
const { coerceIntegerDeviceId } = require('../main-process/device-id-helpers');
const {
  AUDIO_ONLY_TRANSCRIPTION_ERROR,
  buildTranscriptionPlaceholderMarkdown,
} = require('../main-process/transcription-placeholder');
const { resolveTranscriptionRequest } = require('./transcription-engine-resolver');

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
  buildRecordingPreflightReport,
  buildQuitRecordingDialogOptions,
  getRecorderCloseAction,
  getRecorderEventAction,
  getRecorderModule,
  getRecordingStopTimeout,
  parseRecordingStopResult,
  normalizeRecordingStopPayload,
  getRecorderResultAudioPath,
  resolveStopTimeoutAction,
  parseRecorderStdoutChunk,
  appendCappedSpawnLogBuffer,
  SPAWN_JSON_RESULT_BUFFER_MAX_CHARS,
  buildRecorderBusyResponse,
  isRecorderBusy,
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

  function buildRecoveryStateSnapshot({ claimPrompt = false } = {}) {
    const displayCandidates = recorderState.recoveryInternalCandidates.map(toDisplayCandidate);
    let totals = computeRecoveryTotals(displayCandidates);
    // Scan-import-only pending: keep a non-zero count so Dismiss cannot hide the banner.
    if (totals.count === 0 && recorderState.recoveryScanImportPending
        && (recorderState.recoveryLastSuccessCount > 0 || recorderState.pendingRecoveredSelections.length > 0)) {
      totals = {
        count: Math.max(recorderState.recoveryLastSuccessCount, recorderState.pendingRecoveredSelections.length),
        approxBytes: null,
      };
    }
    let promptEligible = false;
    const captureIdle = getCaptureState().state === 'idle';
    if (
      claimPrompt
      && captureIdle
      && recorderState.recoveryStatus === 'available'
      && (displayCandidates.length > 0 || recorderState.recoveryScanImportPending)
      && !recorderState.recoveryPromptClaimed
    ) {
      recorderState.recoveryPromptClaimed = true;
      promptEligible = true;
    }
    return {
      status: recorderState.recoveryStatus,
      candidates: displayCandidates,
      totals,
      activeCandidateIndex: recorderState.recoveryActiveCandidateIndex,
      failed: recorderState.recoveryFailed.map((entry) => ({
        candidateIndex: entry.candidateIndex,
        code: entry.code || 'RECOVERY_FAILED',
        message: sanitizeRecoveryMessage(entry.message),
      })),
      promptEligible,
      progressMessage: recorderState.recoveryProgressMessage,
      lastBatchSize: recorderState.recoveryLastBatchSize || null,
      lastSuccessCount: recorderState.recoveryLastSuccessCount || null,
      scanImportPending: Boolean(recorderState.recoveryScanImportPending),
    };
  }

  function publishRecoveryStateInvalidation() {
    try {
      sendToRenderer('recording-recovery-state-changed', {});
    } catch (error) {
      console.warn('Failed to push recovery invalidation:', error?.message || error);
    }
  }

  function setRecoveryStatus(nextStatus, { invalidate = true } = {}) {
    recorderState.recoveryStatus = nextStatus;
    if (invalidate) {
      publishRecoveryStateInvalidation();
    }
  }

  function resolveRecoveryCandidateTimeoutMs(candidate) {
    if (typeof resolveRecoveryCandidateTimeoutMsFn === 'function') {
      return resolveRecoveryCandidateTimeoutMsFn(candidate);
    }
    const BASE_MS = 15 * 60 * 1000;
    const PER_MINUTE_MS = 30 * 1000;
    const MAX_MS = 2 * 60 * 60 * 1000;
    const duration = Number(candidate?.approxDurationSeconds);
    if (Number.isFinite(duration) && duration > 0) {
      return Math.min(MAX_MS, BASE_MS + Math.ceil(duration / 60) * PER_MINUTE_MS);
    }
    const bytes = Number(candidate?.approxBytes);
    if (Number.isFinite(bytes) && bytes > 0) {
      // Rough stereo int16 @ 48 kHz ≈ 192 KiB/s.
      const approxSec = bytes / (48000 * 2 * 2);
      return Math.min(MAX_MS, BASE_MS + Math.ceil(approxSec / 60) * PER_MINUTE_MS);
    }
    return BASE_MS;
  }

  function runCaptureRecoveryPython(extraArgs, { timeoutMs = null, unrefTimeout = false } = {}) {
    if (typeof getBackendModuleArgs !== 'function' || typeof collectPythonProcessOutput !== 'function') {
      return Promise.reject(new Error('Capture recovery Python wiring is unavailable.'));
    }
    const recordingsDir = getRecordingsDir();
    const args = getBackendModuleArgs('audio.capture_recovery', [
      '--recordings-dir', recordingsDir,
      ...extraArgs,
    ]);
    const python = spawnTrackedPython(args, { cwd: pythonConfig.backendPath });
    recorderState.recoveryProcess = python;
    const processOutput = collectPythonProcessOutput(python, { jsonResult: true });

    return new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let timeoutHandle = null;
      const finish = (fn, value) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        fn(value);
      };

      python.on('close', (code) => {
        if (recorderState.recoveryProcess === python) {
          recorderState.recoveryProcess = null;
        }
        if (timedOut) {
          finish(reject, new Error('Capture recovery timed out.'));
          return;
        }
        try {
          processOutput.assertStdoutWithinLimit();
        } catch (error) {
          finish(reject, error);
          return;
        }
        const stdout = processOutput.getStdout().trim();
        try {
          const parsed = stdout ? JSON.parse(stdout) : null;
          finish(resolve, { code, result: parsed, stderr: processOutput.getStderr() });
        } catch (error) {
          finish(reject, new Error(`Failed to parse capture recovery output: ${error.message}`));
        }
      });
      python.on('error', (error) => {
        if (recorderState.recoveryProcess === python) {
          recorderState.recoveryProcess = null;
        }
        if (timedOut) {
          finish(reject, new Error('Capture recovery timed out.'));
          return;
        }
        finish(reject, error);
      });

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          void (async () => {
            try {
              await terminateProcessBestEffort(python);
            } catch (_) {
              // Best-effort terminate.
            }
            if (recorderState.recoveryProcess === python) {
              recorderState.recoveryProcess = null;
            }
            finish(reject, new Error('Capture recovery timed out.'));
          })();
        }, timeoutMs);
        // Background (fire-and-forget) discovery may unref so a hung child does not
        // pin process exit. Awaited recover/discover must keep the timer ref'd —
        // otherwise the event loop drains while the caller is still awaiting
        // (unit tests cancel; user-triggered recover would never time out).
        if (unrefTimeout) {
          timeoutHandle.unref?.();
        }
      }
    });
  }

  async function discoverInterruptedCaptures({ unrefTimeout = false } = {}) {
    if (recorderState.recoveryStatus === 'recovering') {
      return buildRecoveryStateSnapshot();
    }
    setRecoveryStatus('discovering');
    try {
      const { code, result } = await runCaptureRecoveryPython(['--list'], {
        timeoutMs: 60 * 1000,
        unrefTimeout,
      });
      if (code !== 0 || !result || result.success !== true) {
        throw new Error(
          (result && result.error)
            || `Discovery exited with code ${code}`,
        );
      }
      recorderState.pendingRecoveredSelections = mergeRecoveredSelections(recorderState.pendingRecoveredSelections,
        Array.isArray(result.handoffs) ? result.handoffs : []);
      const candidates = Array.isArray(result.candidates) ? result.candidates : [];
      recorderState.recoveryInternalCandidates = candidates
        .filter((item) => item && typeof item.captureDir === 'string' && item.captureDir)
        .map((item) => ({
          captureDir: item.captureDir,
          outputStem: item.outputStem ?? null,
          startedAtIso: item.startedAtIso ?? null,
          approxDurationSeconds: Number.isFinite(item.approxDurationSeconds)
            ? item.approxDurationSeconds
            : null,
          approxBytes: Number.isFinite(item.approxBytes) ? item.approxBytes : null,
          state: item.state ?? null,
          ...(item.transcriptionSelection && typeof item.transcriptionSelection === 'object'
            ? { transcriptionSelection: item.transcriptionSelection }
            : {}),
        }));
      recorderState.recoveryFailed = [];
      recorderState.recoveryActiveCandidateIndex = null;
      recorderState.recoveryProgressMessage = null;
      recorderState.recoveryScanImportPending = recorderState.pendingRecoveredSelections.length > 0;
      if (recorderState.recoveryInternalCandidates.length > 0 || recorderState.pendingRecoveredSelections.length > 0) {
        setRecoveryStatus('available');
      } else {
        setRecoveryStatus('idle');
      }
    } catch (error) {
      console.warn('Interrupted capture discovery failed:', error?.message || error);
      recorderState.recoveryInternalCandidates = [];
      recorderState.recoveryFailed = [{
        candidateIndex: null,
        code: 'DISCOVERY_FAILED',
        message: sanitizeRecoveryMessage(error?.message || 'Discovery failed'),
      }];
      recorderState.recoveryActiveCandidateIndex = null;
      recorderState.recoveryProgressMessage = null;
      setRecoveryStatus('error');
    }
    return buildRecoveryStateSnapshot();
  }

  function notifyScanImportSucceeded() {
    if (!recorderState.recoveryScanImportPending) {
      return;
    }
    recorderState.recoveryScanImportPending = false;
    if (
      recorderState.recoveryStatus === 'error'
      && recorderState.recoveryInternalCandidates.length === 0
      && recorderState.recoveryFailed.every((entry) => entry.code === 'SCAN_IMPORT_FAILED')
    ) {
      recorderState.recoveryFailed = [];
      setRecoveryStatus('idle');
      return;
    }
    if (recorderState.recoveryStatus === 'available' && recorderState.recoveryInternalCandidates.length === 0) {
      setRecoveryStatus('idle');
      return;
    }
    publishRecoveryStateInvalidation();
  }

  function getRecordingRecoveryState() {
    // First trusted query that observes available (while idle) claims the one-per-launch prompt.
    return buildRecoveryStateSnapshot({ claimPrompt: true });
  }

  function deferRecordingRecovery() {
    if (recorderState.recoveryStatus === 'error') {
      // Dismiss: error → available over unresolved work; banner stays visible.
      recorderState.recoveryFailed = [];
      recorderState.recoveryActiveCandidateIndex = null;
      recorderState.recoveryProgressMessage = null;
      if (recorderState.recoveryInternalCandidates.length > 0 || recorderState.recoveryScanImportPending) {
        setRecoveryStatus('available');
      } else {
        setRecoveryStatus('idle');
      }
      return buildRecoveryStateSnapshot();
    }

    if (recorderState.recoveryStatus === 'available') {
      // Later: stay available; consume prompt eligibility for this launch.
      recorderState.recoveryPromptClaimed = true;
      publishRecoveryStateInvalidation();
      return buildRecoveryStateSnapshot();
    }

    return buildRecoveryStateSnapshot();
  }

  async function recoverOneCapture(candidate) {
    const ffmpegPath = pythonConfig?.ffmpegPath || 'ffmpeg';
    try {
      const { code, result } = await runCaptureRecoveryPython([
        '--ffmpeg', ffmpegPath,
        '--recover', candidate.captureDir,
      ], {
        timeoutMs: resolveRecoveryCandidateTimeoutMs(candidate),
      });
      if (result?.success && Array.isArray(result.recovered) && result.recovered.length > 0) {
        return { ok: true, recovered: result.recovered[0] };
      }
      const failed = Array.isArray(result?.failed) && result.failed[0]
        ? result.failed[0]
        : { code: 'RECOVERY_FAILED', message: `Recovery exited with code ${code}` };
      return {
        ok: false,
        code: failed.code || 'RECOVERY_FAILED',
        message: failed.message || 'Recovery failed',
      };
    } catch (error) {
      const message = error?.message || 'Recovery failed';
      const timedOut = /timed out/i.test(message);
      return {
        ok: false,
        code: timedOut ? 'RECOVERY_TIMEOUT' : 'RECOVERY_FAILED',
        message,
      };
    }
  }

  async function runRecoveryBatch() {
    if (isQuitCommitted()) {
      return {
        success: false,
        code: 'QUIT_IN_PROGRESS',
        message: 'Cannot recover recordings while the app is quitting.',
      };
    }
    if (getCaptureState().state !== 'idle') {
      return {
        success: false,
        code: 'RECORDING_IN_PROGRESS',
        message: 'Cannot recover recordings while a recording is active.',
      };
    }
    if (!recordingsMaintenanceGate) {
      return {
        success: false,
        code: 'RECOVERY_UNAVAILABLE',
        message: 'Recordings maintenance gate is unavailable.',
      };
    }

    const admission = await recordingsMaintenanceGate.acquire('recovery', {
      waitForScanMs: recordingsMaintenanceGate.scanWaitMs || 5000,
    });
    if (!admission.ok) {
      return {
        success: false,
        code: admission.code || 'RECORDINGS_MAINTENANCE_IN_PROGRESS',
        message: admission.message || 'Recordings maintenance is in progress.',
      };
    }

    // Re-check after any scan wait.
    if (isQuitCommitted() || getCaptureState().state !== 'idle') {
      recordingsMaintenanceGate.release('recovery');
      return {
        success: false,
        code: getCaptureState().state !== 'idle' ? 'RECORDING_IN_PROGRESS' : 'QUIT_IN_PROGRESS',
        message: getCaptureState().state !== 'idle'
          ? 'Cannot recover recordings while a recording is active.'
          : 'Cannot recover recordings while the app is quitting.',
      };
    }

    const batch = recorderState.recoveryInternalCandidates.slice();
    if (batch.length === 0 && !recorderState.recoveryScanImportPending && recorderState.pendingRecoveredSelections.length === 0) {
      recordingsMaintenanceGate.release('recovery');
      setRecoveryStatus('idle');
      return { success: true, recovered: 0, failed: 0 };
    }

    setRecoveryStatus('recovering');
    recorderState.recoveryFailed = [];
    recorderState.recoveryActiveCandidateIndex = 0;
    recorderState.recoveryProgressMessage = null;
    recorderState.recoveryLastBatchSize = batch.length || recorderState.recoveryLastBatchSize || recorderState.recoveryLastSuccessCount || 0;
    if (batch.length > 0) {
      recorderState.recoveryLastSuccessCount = 0;
    }

    const unresolved = [];
    const recoveredItems = [];
    let heldOwner = 'recovery';
    try {
      for (let index = 0; index < batch.length; index += 1) {
        if (isQuitCommitted()) {
          for (let rest = index; rest < batch.length; rest += 1) {
            unresolved.push({
              candidate: batch[rest],
              code: 'QUIT_IN_PROGRESS',
              message: 'Recovery interrupted because the app is quitting.',
            });
          }
          break;
        }

        recorderState.recoveryActiveCandidateIndex = index;
        publishRecoveryStateInvalidation();
        const candidate = batch[index];
        try {
          // eslint-disable-next-line no-await-in-loop
          const outcome = await recoverOneCapture(candidate);
          if (outcome.ok && outcome.recovered) {
            const selection = outcome.recovered.transcriptionSelection || candidate.transcriptionSelection;
            recoveredItems.push(selection
              ? { ...outcome.recovered, transcriptionSelection: selection }
              : outcome.recovered);
          }
          if (!outcome.ok) {
            const failure = {
              candidate,
              code: outcome.code || 'RECOVERY_FAILED',
              message: outcome.message || 'Recovery failed',
            };
            unresolved.push(failure);
            recorderState.recoveryFailed.push({
              candidateIndex: index,
              code: failure.code,
              message: failure.message,
            });
            publishRecoveryStateInvalidation();
          }
        } catch (error) {
          const failure = {
            candidate,
            code: 'RECOVERY_FAILED',
            message: error?.message || 'Recovery failed',
          };
          unresolved.push(failure);
          recorderState.recoveryFailed.push({
            candidateIndex: index,
            code: failure.code,
            message: failure.message,
          });
          publishRecoveryStateInvalidation();
        }
      }

      const anySucceeded = unresolved.length < batch.length;
      const selectionsForScan = mergeRecoveredSelections(recorderState.pendingRecoveredSelections, recoveredItems);
      let scanOk = true;
      let selectionHookRan = false;
      if ((anySucceeded || recorderState.recoveryScanImportPending || selectionsForScan.length > 0) && typeof scanRecordings === 'function') {
        // Hand off recovery → scan without releasing to idle (blocks start).
        if (heldOwner === 'recovery' && recordingsMaintenanceGate.transfer('recovery', 'scan')) {
          heldOwner = 'scan';
        } else if (heldOwner === 'recovery') {
          recordingsMaintenanceGate.release('recovery');
          heldOwner = null;
          const scanAdmission = await recordingsMaintenanceGate.acquire('scan', {
            waitForScanMs: recordingsMaintenanceGate.scanWaitMs || 5000,
          });
          if (scanAdmission.ok) {
            heldOwner = 'scan';
          } else {
            scanOk = false;
            recorderState.recoveryScanImportPending = true;
          }
        }

        if (heldOwner === 'scan') {
          try {
            await scanRecordings({
              alreadyHoldingScan: true,
              beforeAutoResume: async () => {
                selectionHookRan = true;
                await stageRecoveredTranscriptionRequests(selectionsForScan);
              },
            });
            recorderState.pendingRecoveredSelections = [];
            recorderState.recoveryScanImportPending = false;
          } catch (error) {
            scanOk = false;
            recorderState.recoveryScanImportPending = true;
          }
        }
      } else if (selectionsForScan.length > 0) {
        scanOk = false;
        recorderState.recoveryScanImportPending = true;
      }
      if (!scanOk && !selectionHookRan) {
        recorderState.pendingRecoveredSelections = selectionsForScan;
      }

      if (unresolved.length === 0 && scanOk) {
        recorderState.recoveryInternalCandidates = [];
        recorderState.pendingRecoveredSelections = [];
        recorderState.recoveryFailed = [];
        recorderState.recoveryActiveCandidateIndex = null;
        recorderState.recoveryProgressMessage = null;
        recorderState.recoveryLastBatchSize = 0;
        recorderState.recoveryLastSuccessCount = 0;
        recorderState.recoveryScanImportPending = false;
        setRecoveryStatus('idle');
        return { success: true, recovered: batch.length, failed: 0 };
      }

      recorderState.recoveryLastSuccessCount = batch.length > 0
        ? batch.length - unresolved.length
        : recorderState.recoveryLastSuccessCount;
      recorderState.recoveryInternalCandidates = unresolved.map((entry) => entry.candidate);
      recorderState.recoveryFailed = unresolved.map((entry, index) => ({
        candidateIndex: index,
        code: entry.code || 'RECOVERY_FAILED',
        message: entry.message || 'Recovery failed',
      }));
      if (!scanOk) {
        recorderState.recoveryFailed.push({
          candidateIndex: null,
          code: 'SCAN_IMPORT_FAILED',
          message: 'Recovered audio still needs to be added to History.',
        });
      }
      recorderState.recoveryActiveCandidateIndex = null;
      recorderState.recoveryProgressMessage = null;
      setRecoveryStatus('error');
      const recoveredThisCall = batch.length > 0
        ? Math.max(0, batch.length - unresolved.length)
        : 0;
      return {
        success: false,
        recovered: recoveredThisCall,
        failed: unresolved.length || (scanOk ? 0 : 1),
      };
    } finally {
      if (heldOwner) {
        recordingsMaintenanceGate.release(heldOwner);
      }
      recorderState.recoveryProcess = null;
    }
  }

  function recoverInterruptedCaptures() {
    if (recorderState.recoveryActionPromise) {
      return recorderState.recoveryActionPromise;
    }

    const discoveryFailed = recorderState.recoveryStatus === 'error'
      && recorderState.recoveryFailed.some((entry) => entry.code === 'DISCOVERY_FAILED');
    if (discoveryFailed) {
      recorderState.recoveryActionPromise = discoverInterruptedCaptures().finally(() => {
        recorderState.recoveryActionPromise = null;
      });
      return recorderState.recoveryActionPromise;
    }

    // Retry from error already has candidates narrowed to unresolved failures.
    // Scan-import-only Retry keeps an empty candidate list with the pending flag.
    recorderState.recoveryActionPromise = runRecoveryBatch().finally(() => {
      recorderState.recoveryActionPromise = null;
    });
    return recorderState.recoveryActionPromise;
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
    const key = path.resolve(String(audioPath));
    const request = capturedTranscriptionByAudioPath.get(key) || null;
    if (request) {
      capturedTranscriptionByAudioPath.delete(key);
    }
    return request;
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

  function stopRecordingProcess() {
    if (recorderState.recordingCancelPromise || recorderState.cancelCommandSent) {
      return recorderState.recordingCancelPromise || Promise.resolve({ success: true, cancelled: true });
    }

    if (!recorderState.pythonProcess) {
      return Promise.resolve({ success: true });
    }

    if (recorderState.recordingStopPromise) {
      return recorderState.recordingStopPromise;
    }

    if (recorderState.recordingHeartbeat) {
      clearInterval(recorderState.recordingHeartbeat);
      recorderState.recordingHeartbeat = null;
      console.log('Recording heartbeat monitor stopped');
    }

    const currentProcess = recorderState.pythonProcess;
    let selectionSnapshot = recorderState.activeCaptureTranscriptionRequest;
    const audioOnlySnapshot = recorderState.activeCaptureAudioOnly;

    let sendFailed = false;
    const stopPromise = new Promise((resolve, reject) => {
      let stdoutData = '';
      let stderrData = '';
      let settled = false;

      const stdoutHandler = (data) => {
        stdoutData = appendCappedSpawnLogBuffer(stdoutData, data, SPAWN_JSON_RESULT_BUFFER_MAX_CHARS);
      };

      const stderrHandler = (data) => {
        const output = data.toString();
        stderrData = appendCappedSpawnLogBuffer(stderrData, output);
        console.log(`Python status: ${output}`);
      };

      const cleanupListeners = () => {
        currentProcess.stdout.removeListener('data', stdoutHandler);
        currentProcess.stderr.removeListener('data', stderrHandler);
        currentProcess.removeListener('close', closeHandler);
      };

      const finalizeState = () => {
        selectionSnapshot = recorderState.activeCaptureTranscriptionRequest || selectionSnapshot;
        if (recorderState.pythonProcess === currentProcess) {
          clearRecordingRuntimeState('recording completed', {
            expectedProcess: currentProcess,
          });
          return;
        }
        // Stale stop close after a newer session replaced pythonProcess — do not
        // wipe the new session's stop/cancel flags.
      };

      const closeHandler = (code) => {
        if (settled) {
          return;
        }

        settled = true;
        cleanupListeners();
        finalizeState();

        // Prefer a structured stdout result when present, including non-zero
        // exits where Windows may still emit audioPath from finally.
        try {
          const parsed = parseRecordingStopResultFromStdout(stdoutData, selectionSnapshot, audioOnlySnapshot);
          if (parsed) {
            resolve(parsed);
            return;
          }
        } catch (error) {
          if (code === 0) {
            reject(error);
            return;
          }
          // Fall through to exit-code rejection when stdout is unusable.
        }

        if (code === 0) {
          reject(new Error('Recording completed but output file not found.'));
          return;
        }

        reject(new Error(`Recording stopped with exit code ${code}: ${stderrData}`));
      };

      currentProcess.stdout.on('data', stdoutHandler);
      currentProcess.stderr.on('data', stderrHandler);
      currentProcess.once('close', closeHandler);

      try {
        if (recorderState.stopCommandSent) {
          return;
        }

        currentProcess.stdin.write('stop\n');
        recorderState.stopCommandSent = true;
        publishCaptureState('stopping');
      } catch (error) {
        settled = true;
        cleanupListeners();
        sendFailed = true;
        resetStopWorkflowState();
        reject(new Error(`Could not send stop command to recorder: ${error.message}`));
      }
    });

    // A stop that never reached the recorder is over: keeping its rejected promise would make every
    // retry fail the same way and hide the recorder's own exit.
    recorderState.recordingStopPromise = sendFailed ? null : stopPromise;
    return stopPromise;
  }

  function cancelRecordingProcess(expectedSessionId = null) {
    if (
      Number.isInteger(expectedSessionId)
      && recorderState.activeRecordingSessionId !== expectedSessionId
    ) {
      const error = new Error(
        'Recording session changed before cancel could run. (RECORDING_SESSION_MISMATCH)',
      );
      error.code = 'RECORDING_SESSION_MISMATCH';
      return Promise.reject(error);
    }

    if (recorderState.stopCommandSent || recorderState.recordingStopPromise) {
      const error = new Error(
        'Recording is already stopping and cannot be discarded. (RECORDING_STOP_IN_PROGRESS)',
      );
      error.code = 'RECORDING_STOP_IN_PROGRESS';
      return Promise.reject(error);
    }

    if (recorderState.recordingCancelPromise) {
      return recorderState.recordingCancelPromise;
    }

    // Bump before any early return so a start still waiting on maintenance
    // admission cannot spawn after Cancel reported success — including when a
    // later Start B begins before the gate releases (attempt-scoped via generation).
    recorderState.startupCancelGeneration += 1;

    const captureState = getCaptureState().state;
    if (captureState === 'idle' && !recorderState.activeStartupCancelSettle) {
      return Promise.resolve({ success: true, cancelled: true });
    }

    if (recorderState.recordingHeartbeat) {
      clearInterval(recorderState.recordingHeartbeat);
      recorderState.recordingHeartbeat = null;
      console.log('Recording heartbeat monitor stopped (cancel)');
    }

    publishCaptureState('cancelling');

    const currentProcess = recorderState.pythonProcess;
    if (!currentProcess) {
      settleActiveStartupAsCancelled();
      clearRecordingRuntimeState('cancel with no recorder process');
      return Promise.resolve({ success: true, cancelled: true });
    }

    let cancelAttemptPromise = null;
    cancelAttemptPromise = new Promise((resolve, reject) => {
      let stdoutData = '';
      let stderrData = '';
      let settled = false;

      const stdoutHandler = (data) => {
        stdoutData = appendCappedSpawnLogBuffer(stdoutData, data, SPAWN_JSON_RESULT_BUFFER_MAX_CHARS);
      };

      const stderrHandler = (data) => {
        const output = data.toString();
        stderrData = appendCappedSpawnLogBuffer(stderrData, output);
        console.log(`Python status: ${output}`);
      };

      const cleanupListeners = () => {
        currentProcess.stdout.removeListener('data', stdoutHandler);
        currentProcess.stderr.removeListener('data', stderrHandler);
        currentProcess.removeListener('close', closeHandler);
      };

      recorderState.retireActiveCancelAttempt = (error) => {
        if (settled || recorderState.recordingCancelPromise !== cancelAttemptPromise) {
          return false;
        }
        settled = true;
        cleanupListeners();
        recorderState.recordingCancelPromise = null;
        recorderState.retireActiveCancelAttempt = null;
        recorderState.cancelCommandSent = false;
        reject(error);
        return true;
      };

      const finalizeState = () => {
        if (recorderState.pythonProcess === currentProcess) {
          settleActiveStartupAsCancelled();
          clearRecordingRuntimeState('recording cancelled', {
            expectedProcess: currentProcess,
          });
          return;
        }
        // Stale cancel close after a newer session replaced pythonProcess — do not
        // settle a newer start's cancel callback or wipe stop/cancel flags.
      };

      const rejectCancel = (message, code = 'RECORDING_CANCEL_FAILED', extra = {}) => {
        const error = new Error(message);
        error.code = code;
        Object.assign(error, extra);
        reject(error);
      };

      const closeHandler = (code) => {
        if (settled) {
          return;
        }
        settled = true;
        recorderState.retireActiveCancelAttempt = null;
        cleanupListeners();
        finalizeState();

        try {
          const parsed = parseRecordingStopResultFromStdout(stdoutData);
          if (parsed?.cancelled === true && parsed?.success !== false) {
            resolve({ success: true, cancelled: true });
            return;
          }
          if (parsed?.success === false) {
            rejectCancel(
              parsed.message || 'Recording cancel failed.',
              parsed.code || 'RECORDING_CANCEL_FAILED',
              { result: parsed },
            );
            return;
          }
          if (parsed && getRecorderResultAudioPath(parsed)) {
            rejectCancel(
              'Recording cancel produced a saved audio file instead of discarding. (RECORDING_CANCEL_FINALIZED)',
              'RECORDING_CANCEL_FINALIZED',
              { result: parsed },
            );
            return;
          }
          if (parsed) {
            rejectCancel(
              'Recording cancel returned an unexpected result.',
              'RECORDING_CANCEL_UNEXPECTED_RESULT',
              { result: parsed },
            );
            return;
          }
        } catch (error) {
          // Stop-oriented parse errors (empty stdout / missing file) still mean
          // cancel did not confirm discard — do not surface as a successful stop.
          rejectCancel(
            `Recording cancel did not return a cancelled result (exit ${code}): ${
              error.message || stderrData || 'no recorder output'
            }`,
            'RECORDING_CANCEL_FAILED',
          );
          return;
        }

        rejectCancel(
          `Recording cancel did not return a cancelled result (exit ${code}): ${stderrData || 'no recorder output'}`,
        );
      };

      currentProcess.stdout.on('data', stdoutHandler);
      currentProcess.stderr.on('data', stderrHandler);
      currentProcess.once('close', closeHandler);

      try {
        if (recorderState.cancelCommandSent) {
          return;
        }
        currentProcess.stdin.write('cancel\n');
        recorderState.cancelCommandSent = true;
      } catch (writeError) {
        // Starting/hung child may not accept stdin — terminate. Do not claim
        // success unless the child emits a cancelled result (closeHandler).
        console.warn('Could not send cancel to recorder; terminating child:', writeError.message);
        recorderState.cancelCommandSent = true;
        Promise.resolve()
          .then(() => terminateProcessBestEffort(currentProcess))
          .catch(() => {
            try {
              currentProcess.kill();
            } catch (_) {
              // Ignore.
            }
          });
      }
    });

    recorderState.recordingCancelPromise = cancelAttemptPromise;

    return recorderState.recordingCancelPromise;
  }

  async function waitForRecordingStop({ forceKillOnTimeout, timeoutMessage }) {
    const stopPromise = stopRecordingProcess();
    const timeoutMs = getRecordingStopTimeoutMs(recorderState.recordingStartTime);

    let timeoutHandle;

    try {
      return await Promise.race([
        stopPromise,
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(new Error(timeoutMessage));
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      const timeoutAction = resolveStopTimeoutAction({
        forceKillOnTimeout,
        errorMessage: error.message,
        timeoutMessage,
        hasRecordingProcess: Boolean(recorderState.pythonProcess),
      });

      if (timeoutAction.shouldKillProcess && recorderState.pythonProcess) {
        try {
          // Keep recordingStopPromise set so the subsequent close is classified as
          // stop_in_progress (not unexpected_exit). Also arm an explicit suppress
          // flag in case close ordering clears the stop promise first.
          recorderState.suppressUnexpectedExitAfterStopTimeout = true;
          recorderState.pythonProcess.kill();
        } catch (killError) {
          console.warn('Failed to kill recorder after timeout:', killError.message);
        }
      }

      throw error;
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  /**
   * Cancel with the same wall-clock budget as stop. A hung discard (Swift helper
   * stop, spool close, slow rmtree) must not leave the app stuck in `cancelling`.
   * Force-killing a pre-tombstone child stays recoverable per the discard contract.
   */
  async function waitForRecordingCancel({ forceKillOnTimeout, timeoutMessage }) {
    const cancelPromise = cancelRecordingProcess();
    const timeoutMs = getRecordingStopTimeoutMs(recorderState.recordingStartTime);

    let timeoutHandle;

    try {
      return await Promise.race([
        cancelPromise,
        new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(new Error(timeoutMessage));
          }, timeoutMs);
        }),
      ]);
    } catch (error) {
      const timeoutAction = resolveStopTimeoutAction({
        forceKillOnTimeout,
        errorMessage: error.message,
        timeoutMessage,
        hasRecordingProcess: Boolean(recorderState.pythonProcess),
      });

      if (timeoutAction.shouldKillProcess && recorderState.pythonProcess) {
        try {
          await terminateProcessBestEffort(recorderState.pythonProcess);
        } catch (killError) {
          console.warn('Failed to kill recorder after cancel timeout:', killError.message);
          try {
            recorderState.pythonProcess.kill();
          } catch (_) {
            // Ignore.
          }
        }
      }

      // Prefer the cancel promise settlement when the child exits after kill;
      // otherwise surface the timeout (or the original stop-in-progress reject).
      if (recorderState.recordingCancelPromise && error.message === timeoutMessage) {
        try {
          return await Promise.race([
            recorderState.recordingCancelPromise,
            new Promise((_, reject) => {
              setTimeout(() => reject(error), recordingCancelSettleGraceMs);
            }),
          ]);
        } catch (_) {
          const timeoutError = new Error(timeoutMessage);
          timeoutError.code = 'RECORDING_CANCEL_TIMEOUT';
          if (typeof recorderState.retireActiveCancelAttempt === 'function') {
            recorderState.retireActiveCancelAttempt(timeoutError);
          }
          throw timeoutError;
        }
      }

      throw error;
    } finally {
      clearTimeout(timeoutHandle);
    }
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

  async function finishQuitAfterRecordingSaved(result) {
    if (result?.audioPath) {
      await persistStoppedRecordingForQuit(result);
      markQuitPersistedAudioPath(result.audioPath);
      sendToRenderer('recording-saved-during-quit', {
        audioPath: result.audioPath,
        duration: result.duration || 0,
        message: 'Recording saved during quit attempt. Open History to continue.',
      });
    }

    // Recording quit previously armed allowImmediateQuit and skipped AI drain.
    // Drain in-flight transcription/summary/GPU work before the final quit pass.
    if (hasInFlightAiWork()) {
      await drainAiWorkBeforeQuit();
    }

    setAllowImmediateQuit(true);
    setIsQuitting(true);
    app.quit();
  }

  async function recoverRecordingAfterQuitCanceled(outstandingStopPromise = null) {
    // Stop was already sent (or the recorder finished while the dialog was open).
    // Do not claim recording continues — await the outstanding stop and persist.
    sendToRenderer('recording-progress', {
      message: 'Quit cancelled. Finishing the recording that was already stopping…',
      code: 'QUIT_CANCELED_STOP_IN_PROGRESS',
    });

    const recoveryWork = (async () => {
      // Prefer a captured stop promise (may already be settled if the recorder
      // finished while the forced-quit dialog was open). Fall back to the live
      // promise, then to a fresh wait only if stop was never attached.
      let result;
      if (outstandingStopPromise) {
        result = await outstandingStopPromise;
      } else if (recorderState.recordingStopPromise) {
        result = await recorderState.recordingStopPromise;
      } else {
        result = await waitForRecordingStop({
          forceKillOnTimeout: false,
          timeoutMessage: 'Recorder stop is taking longer than expected after quit was cancelled.',
        });
      }

      if (result?.audioPath) {
        await persistStoppedRecordingForQuit(result);
        markQuitPersistedAudioPath(result.audioPath);
        sendToRenderer('recording-saved-during-quit', {
          audioPath: result.audioPath,
          duration: result.duration || 0,
          message: 'Recording finished and saved after quit was cancelled. Open History to continue.',
        });
        sendToRenderer('recording-progress', {
          message: 'Recording finished and saved. Open History to continue.',
          code: 'RECORDING_SAVED_AFTER_QUIT_CANCEL',
        });
        return;
      }

      sendToRenderer('recording-progress', {
        message: 'Recording stop finished but no audio file was found.',
        code: 'RECORDING_STOP_NO_AUDIO',
      });
    })();

    recorderState.quitStopRecoveryPromise = recoveryWork;
    try {
      await recoveryWork;
    } catch (recoverError) {
      console.warn('Post-quit-cancel recording recovery failed:', recoverError.message);
      sendToRenderer('recording-progress', {
        message: `Recording stop did not finish cleanly: ${recoverError.message}`,
        code: 'RECORDING_STOP_RECOVERY_FAILED',
      });
      sendToRenderer('recording-warning', {
        type: 'quit_cancel_stop_failed',
        code: 'QUIT_CANCEL_STOP_FAILED',
        message: 'Quit was cancelled, but the recorder had already been told to stop and did not finish saving. Check History after relaunch, or try Stop again if the recorder is still running.',
        level: 'warning',
      });
    } finally {
      if (recorderState.quitStopRecoveryPromise === recoveryWork) {
        recorderState.quitStopRecoveryPromise = null;
      }
    }
  }

  async function handleQuitDuringRecording(quitState) {
    if (getQuitWorkflowPromise()) {
      return getQuitWorkflowPromise();
    }

    setIsQuitting(false);

    setQuitWorkflowPromise((async () => {
      // Close renderer recording admission for the whole async recording-quit
      // path: this flow otherwise emits only recording-progress, never
      // app-quit-progress, leaving shortcuts/mouse Start admitted.
      sendToRenderer('app-quit-progress', {
        message: quitState.progressMessage || 'Stopping the recorder before quitting…',
        code: 'QUIT_RECORDING',
      });
      if (quitState.progressMessage) {
        sendToRenderer('recording-progress', quitState.progressMessage);
      }

      // Captured across the dialog so F7 still recovers if closeHandler clears
      // stopCommandSent / recordingStopPromise while the dialog is open.
      let stopWasAttempted = Boolean(recorderState.stopCommandSent || recorderState.recordingStopPromise);
      let outstandingStopPromise = recorderState.recordingStopPromise;

      try {
        const result = await waitForRecordingStop({
          forceKillOnTimeout: false,
          timeoutMessage: 'Recorder stop is taking longer than expected.',
        });

        await finishQuitAfterRecordingSaved(result);
        return;
      } catch (error) {
        // waitForRecordingStop always sends stop (or reuses an in-flight stop).
        stopWasAttempted = true;
        outstandingStopPromise = outstandingStopPromise || recorderState.recordingStopPromise;

        console.warn('Graceful quit stop failed:', error.message);
        const response = await promptForForcedQuit(quitState.state, error);

        if (response.response === 1) {
          if (hasInFlightAiWork()) {
            await drainAiWorkBeforeQuit();
          }
          // The armed before-quit pass re-checks recorder state. Retire the
          // process explicitly so a hung recorder cannot intercept forced quit
          // again and strand the app after the dialog closes.
          forceKillRecordingOnShutdown();
          clearRecordingRuntimeState('forced quit');
          setAllowImmediateQuit(true);
          setIsQuitting(true);
          app.quit();
          return;
        }

        setIsQuitting(false);

        // F1/F7: stop was already sent (or may have completed while the dialog
        // was open). Never claim "recording continues" in that case.
        if (stopWasAttempted) {
          await recoverRecordingAfterQuitCanceled(outstandingStopPromise);
          clearQuitCommitted();
          sendToRenderer('app-quit-progress', { code: 'QUIT_CANCELLED', message: '' });
          return;
        }

        clearQuitCommitted();
        sendToRenderer('app-quit-progress', { code: 'QUIT_CANCELLED', message: '' });
        const canceledMessage = quitState.state === 'stopping'
          ? 'Quit cancelled. Saving continues.'
          : 'Quit cancelled. Recording continues.';
        sendToRenderer('recording-progress', canceledMessage);
      }
    })());

    try {
      await getQuitWorkflowPromise();
    } finally {
      if (!getAllowImmediateQuit()) {
        setQuitWorkflowPromise(null);
      }
    }
  }

  async function persistRecoveredRecording(recordingInfo, {
    title = 'Recording saved before quit',
    heading = 'Recording Saved Before Quit',
    body = 'Transcription was not completed because the app quit while recording was active.\nOpen AvaNevis again to keep this recording in history.',
  } = {}) {
    const audioPath = recordingInfo.audioPath;
    const audioFile = path.basename(audioPath);
    const recordingsDir = path.dirname(audioPath);
    const transcriptPath = path.join(
      recordingsDir,
      `${path.basename(audioFile, path.extname(audioFile))}.md`
    );

    const audioOnly = recordingInfo.audioOnly === true;
    if (!fs.existsSync(transcriptPath)) {
      const transcriptContent = audioOnly ? buildTranscriptionPlaceholderMarkdown({
        audioPath,
        duration: recordingInfo.duration || 0,
        audioOnly: true,
      }) : [
        `# ${heading}`,
        '',
        `**Date:** ${new Date().toISOString()}`,
        `**Duration:** ${formatDurationForTranscript(recordingInfo.duration || 0)}`,
        '',
        body,
        '',
      ].join('\n');

      fs.writeFileSync(transcriptPath, transcriptContent, 'utf8');
    }

    const selection = recordingInfo.transcriptionSelection;
    const savedMeeting = await addMeetingToHistory({
      audioPath,
      transcriptPath,
      duration: recordingInfo.duration || 0,
      language: selection?.language || 'unknown',
      model: selection?.engine === 'parakeet'
        ? (selection.modelId || 'parakeet-tdt-0.6b-v2')
        : (selection?.modelSize || 'not-transcribed'),
      title,
      ...(audioOnly
        ? { transcriptionStatus: 'failed', transcriptionError: AUDIO_ONLY_TRANSCRIPTION_ERROR }
        : (selection ? { transcriptionStatus: 'pending', transcriptionRequest: selection } : {})),
    });
    // The user asked for no transcript, so there is no request to save and nothing to queue.
    if (audioOnly) {
      return;
    }
    const requestSaved = Boolean(
      selection
      && savedMeeting?.transcriptionRequest?.attemptId
      && savedMeeting.transcriptionRequest.attemptId === selection.attemptId
    );
    if (selection && savedMeeting?.id && !requestSaved) {
      let staged = false;
      if (typeof stageTranscriptionRequest === 'function') {
        try {
          const stagedMeeting = await stageTranscriptionRequest(savedMeeting.id, selection);
          staged = stagedMeeting?.transcriptionRequest?.attemptId === selection.attemptId;
        } catch (error) {
          staged = false;
        }
      }
      if (!staged && typeof excludeIncompleteTranscription === 'function') {
        try {
          await excludeIncompleteTranscription(savedMeeting.id);
        } catch (error) {
          console.warn(
            'Could not exclude an incomplete transcription request. Audio was kept and transcription was not queued:',
            error?.message || error,
          );
        }
      } else if (!staged) {
        console.warn(
          'Could not stage the capture-time transcription request. Audio was kept and transcription was not queued.',
        );
      }
    }
  }

  function recoveredSelectionKey(item) {
    const attemptId = item?.transcriptionSelection?.attemptId;
    if (attemptId) {
      return `attempt:${attemptId}`;
    }
    return `audio:${path.resolve(String(item.audioPath))}`;
  }

  function mergeRecoveredSelections(existing, incoming) {
    const merged = new Map();
    for (const item of [...(existing || []), ...(incoming || [])]) {
      if (!item?.audioPath || !item.transcriptionSelection || typeof item.transcriptionSelection !== 'object') {
        continue;
      }
      merged.set(recoveredSelectionKey(item), item);
    }
    return [...merged.values()];
  }

  function recoveredSelectionPersistError(message) {
    const error = new Error(message || 'Recovered transcription requests were not saved.');
    error.code = 'PENDING_MEETING_PERSIST_FAILED';
    return error;
  }

  async function recoveredSelectionIsDurable(meeting, selection) {
    // A replay after metadata commit must not reset a completed attempt to pending.
    if (meeting.transcriptionRequest && Object.keys(selection).every(
      (key) => meeting.transcriptionRequest[key] === selection[key],
    )) return true;
    let stagedMeeting = null;
    try {
      stagedMeeting = await stageTranscriptionRequest(meeting.id, selection);
    } catch (error) {
      stagedMeeting = null;
    }
    if (stagedMeeting?.transcriptionRequest?.attemptId === selection.attemptId) {
      return true;
    }
    if (typeof excludeIncompleteTranscription !== 'function') {
      return false;
    }
    try {
      const excluded = await excludeIncompleteTranscription(meeting.id);
      if (excluded?.transcriptionRequest?.attemptId === selection.attemptId) {
        return true;
      }
      return excluded?.transcriptionResumeExcluded === true;
    } catch (error) {
      return false;
    }
  }

  async function stageRecoveredTranscriptionRequests(recoveredItems) {
    const selected = mergeRecoveredSelections([], recoveredItems);
    recorderState.pendingRecoveredSelections = selected.slice();
    if (selected.length === 0) {
      return;
    }
    if (typeof listMeetings !== 'function' || typeof stageTranscriptionRequest !== 'function') {
      throw recoveredSelectionPersistError('Recovered transcription requests could not be saved.');
    }

    let meetings = [];
    try {
      meetings = await listMeetings();
    } catch (error) {
      throw recoveredSelectionPersistError(
        error?.message || 'Could not list meetings for recovered transcription requests.',
      );
    }

    const meetingsByAudioName = new Map();
    for (const meeting of Array.isArray(meetings) ? meetings : []) {
      if (meeting?.audioPath && meeting.id) {
        meetingsByAudioName.set(path.basename(meeting.audioPath), meeting);
      }
    }

    const stillPending = [];
    for (const item of selected) {
      const meeting = meetingsByAudioName.get(path.basename(item.audioPath));
      let saved = meeting
        ? await recoveredSelectionIsDurable(meeting, item.transcriptionSelection)
        : false;
      if (saved && item.recoveryHandoff) {
        try {
          const { code, result } = await runCaptureRecoveryPython(['--ack-handoff', item.audioPath]);
          saved = code === 0 && result?.success === true;
        } catch (_) {
          saved = false;
        }
      }
      if (!saved) {
        stillPending.push(item);
      }
    }
    recorderState.pendingRecoveredSelections = stillPending;
    if (stillPending.length > 0) {
      throw recoveredSelectionPersistError('Recovered transcription requests were not saved.');
    }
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

  function registerIpc(ipcMain) {
    ipcMain.handle('get-recording-state', async (event) => {
      assertTrustedRendererSender(event);
      return getCaptureState();
    });

    ipcMain.handle('get-recording-recovery-state', async (event) => {
      assertTrustedRendererSender(event);
      return getRecordingRecoveryState();
    });

    ipcMain.handle('recover-recording', async (event) => {
      assertTrustedRendererSender(event);
      return recoverInterruptedCaptures();
    });

    ipcMain.handle('defer-recording-recovery', async (event) => {
      assertTrustedRendererSender(event);
      return deferRecordingRecovery();
    });

    ipcMain.handle('run-recording-preflight', async (event, { micId, loopbackId, captureMode }) => {
      const normalizedCaptureMode = normalizeCaptureMode(captureMode);
      if (!normalizedCaptureMode) {
        return {
          canStart: false,
          errors: ['Choose a valid recording capture mode.'],
          warnings: [],
          errorMessage: 'Choose a valid recording capture mode.',
          warningMessage: null,
          permissionStatus: null,
        };
      }
      // Always run the macOS probe so desktop-only keeps its desktop-audio
      // backend and Screen Recording diagnostics. Only the microphone
      // open-test is suppressed, so an unrequested microphone can never raise
      // a privacy prompt. buildRecordingPreflightReport then drops errors for
      // whichever source this mode did not request.
      const skipMicrophoneCheck = normalizedCaptureMode === 'desktop-only';
      const [deviceCheck, diskCheck, audioOutputCheck, permissionCheck] = await Promise.all([
        validateSelectedDevices({ micId, loopbackId, captureMode: normalizedCaptureMode }),
        checkDiskSpace(),
        checkAudioOutputSupport(),
        getMacOSPermissionStatus(
          skipMicrophoneCheck ? null : coerceIntegerDeviceId(micId),
          { skipMicrophoneCheck },
        ),
      ]);

      return buildRecordingPreflightReport({
        platform: process.platform,
        deviceCheck,
        diskCheck,
        audioOutputCheck,
        permissionCheck,
        captureMode: normalizedCaptureMode,
      });
    });

    /**
     * Start recording with improved timeout and progress feedback
     */
    ipcMain.handle('start-recording', async (event, options) => {
      assertTrustedRendererSender(event);

      if (isQuitCommitted()) {
        return {
          success: false,
          code: 'QUIT_IN_PROGRESS',
          message: 'Cannot start recording while the app is quitting.',
        };
      }

      const captureMode = normalizeCaptureMode(options?.captureMode);
      if (!captureMode) {
        return {
          success: false,
          code: 'INVALID_CAPTURE_MODE',
          message: 'Choose a valid recording capture mode.',
        };
      }

      const audioOnly = options?.audioOnly ?? false;
      if (typeof audioOnly !== 'boolean') {
        return {
          success: false,
          code: 'INVALID_AUDIO_ONLY',
          message: 'Choose whether to transcribe this recording.',
        };
      }

      let resolvedTranscriptionRequest = null;
      if (options?.transcriptionSelection) {
        let targetOptions = null;
        if (typeof getTranscriptionTargetOptions === 'function') {
          try {
            targetOptions = getTranscriptionTargetOptions();
          } catch (_error) {
            targetOptions = null;
          }
        }
        const resolved = resolveTranscriptionRequest(options.transcriptionSelection, targetOptions || {
          platform: process.platform,
          arch: process.arch,
          osRelease: os.release(),
        });
        if (!resolved.ok) {
          return {
            success: false,
            code: resolved.code,
            message: resolved.message,
          };
        }
        resolvedTranscriptionRequest = resolved.request;
      }

      // Resolve argv device ids before any admission/spawn work so a missing
      // requested selection fails fast and structured, and so an unrequested
      // source's id is never forwarded to the recorder child.
      const deviceArgs = resolveRecorderDeviceArgs({
        micId: options?.micId,
        loopbackId: options?.loopbackId,
        captureMode,
        platform: process.platform,
      });
      if (deviceArgs.error) {
        return { success: false, ...deviceArgs.error };
      }

      // Snapshot cancel generation before admission. Do not reset it — a Cancel
      // that armed while this attempt waited must still abort this attempt even if
      // a newer Start B began afterward.
      const attemptCancelGeneration = recorderState.startupCancelGeneration;

      let startGateHeld = false;
      if (recordingsMaintenanceGate) {
        const admission = await recordingsMaintenanceGate.admitStartRecording();
        if (!admission.ok) {
          return {
            success: false,
            code: admission.code || 'RECORDING_SCAN_IN_PROGRESS',
            message: admission.message
              || 'Wait for recording recovery scan to finish before starting a new recording.',
          };
        }
        startGateHeld = admission.owner === 'start';
      } else if (isRecordingsScanInProgress()) {
        return {
          success: false,
          code: 'RECORDING_SCAN_IN_PROGRESS',
          message: 'Wait for recording recovery scan to finish before starting a new recording.',
        };
      }

      // Only generation mismatch means *this* start was discarded. An unrelated
      // in-flight cancel (matching generation) must surface as RECORDER_BUSY so
      // the renderer does not treat it as a successful discard of a new Start.
      const startCancelledDuringAdmission = () => (
        attemptCancelGeneration !== recorderState.startupCancelGeneration
      );

      if (startCancelledDuringAdmission()) {
        if (startGateHeld) {
          recordingsMaintenanceGate.release('start');
          startGateHeld = false;
        }
        return {
          success: false,
          cancelled: true,
          code: 'RECORDING_CANCELLED',
          message: 'Recording was discarded before it finished starting.',
        };
      }

      if (isRecorderBusy({ pythonProcess: recorderState.pythonProcess, recordingStopPromise: recorderState.recordingStopPromise, recordingCancelPromise: recorderState.recordingCancelPromise })) {
        if (startGateHeld) {
          recordingsMaintenanceGate.release('start');
        }
        return buildRecorderBusyResponse();
      }

      const sessionId = ++recorderState.recordingSessionCounter;
      recorderState.activeRecordingSessionId = sessionId;
      // Latch the mode before the first non-idle publish so every capture-state
      // consumer (tray presence, hydrated renderer) sees the real sources.
      recorderState.activeCaptureMode = captureMode;
      recorderState.activeMutedSources = { mic: false, desktop: false };
      recorderState.pendingMuteAcks = { mic: 0, desktop: 0 };
      recorderState.activeDesktopDegraded = false;
      // Publish non-idle before releasing the start reservation so recovery
      // cannot race in between admission and capture-state publication.
      publishCaptureState('starting', sessionId, null);
      if (startGateHeld) {
        recordingsMaintenanceGate.release('start');
        startGateHeld = false;
      }

      return new Promise((resolve) => {
        let proc = null;
        let recordingStarted = false;
        let progressStage = 'initializing';
        let stdoutRemainder = '';
        let startupFailureMessage = null;
        let startupSettled = false;
        let onStdoutData = null;
        let timeoutHandle = null;

        const startCancelled = () => (
          attemptCancelGeneration !== recorderState.startupCancelGeneration
          || recorderState.cancelCommandSent
          || Boolean(recorderState.recordingCancelPromise)
        );

        const detachLiveStdout = () => {
          if (!proc?.stdout || typeof onStdoutData !== 'function') {
            return;
          }
          try {
            proc.stdout.removeListener('data', onStdoutData);
          } catch (_) {
            // Listener may already be gone.
          }
          onStdoutData = null;
        };

        const settleStartupFailure = (errorMessage) => {
          if (startupSettled) {
            return;
          }

          startupSettled = true;
          if (recorderState.activeStartupCancelSettle) {
            recorderState.activeStartupCancelSettle = null;
          }
          detachLiveStdout();
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
            timeoutHandle = null;
          }
          // Clear only if this session is still current (never wipe a newer retry).
          clearRecordingRuntimeState('recording startup failure', {
            expectedSessionId: sessionId,
          });

          resolve({
            success: false,
            code: 'STARTUP_FAILED',
            sessionId,
            message: errorMessage,
          });
        };

        const settleStartupCancelled = () => {
          if (startupSettled) {
            return;
          }

          startupSettled = true;
          recorderState.activeStartupCancelSettle = null;
          detachLiveStdout();
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
            timeoutHandle = null;
          }
          clearRecordingRuntimeState('recording startup cancelled', {
            expectedSessionId: sessionId,
          });

          resolve({
            success: false,
            cancelled: true,
            code: 'RECORDING_CANCELLED',
            sessionId,
            message: 'Recording was discarded before it finished starting.',
          });
        };

        recorderState.activeStartupCancelSettle = settleStartupCancelled;

        if (startCancelled()) {
          settleStartupCancelled();
          return;
        }

        try {
          const { isFirstRecording } = options;

        // Generate unique filename with timestamp
        const timestamp = new Date().toISOString()
          .replace(/:/g, '-')  // Replace : with - for Windows compatibility
          .replace(/\..+/, ''); // Remove milliseconds
        const filename = `recording_${timestamp}.wav`;

        // Note: audio_recorder.py will compress and save as .opus, not .wav
        // But we pass .wav as the base path - the recorder will change extension
        // Use userData path which is always writable (in AppData/Roaming)
        const recordingsDir = path.join(app.getPath('userData'), 'recordings');
        if (!fs.existsSync(recordingsDir)) {
          fs.mkdirSync(recordingsDir, { recursive: true });
        }
        const outputPath = path.join(recordingsDir, filename);

        // FIX 1: Enable power save blocker to keep recording running
        // Platform-specific approach:
        // - macOS: Use 'prevent-app-suspension' to prevent App Nap from pausing recording
        // - Windows: Use 'prevent-display-sleep' for better battery life (Python process is separate)
        if (recorderState.powerSaveId === null) {
          const isMacForPower = process.platform === 'darwin';
          const blockerType = isMacForPower ? 'prevent-app-suspension' : 'prevent-display-sleep';

          recorderState.powerSaveId = powerSaveBlocker.start(blockerType);
          console.log(
            `Power save blocker enabled (${blockerType}) - recording will continue in background`
          );
        }

        // Start Python recording process (platform-specific recorder)
        // Run as module (-m) to support relative imports within the audio package
        const recorderModule = resolveRecorderModule(process.platform);

        const recorderArgs = [
          '-m', recorderModule,
          '--mic', deviceArgs.micArg,
          '--loopback', deviceArgs.loopbackArg,
          '--capture-mode', captureMode,
          '--output', outputPath,
        ];
        if (resolvedTranscriptionRequest) {
          recorderArgs.push('--transcription-selection', JSON.stringify(resolvedTranscriptionRequest));
        }
        if (audioOnly) {
          recorderArgs.push('--audio-only');
        }
        recorderState.activeCaptureTranscriptionRequest = resolvedTranscriptionRequest;
        recorderState.activeCaptureAudioOnly = audioOnly;
        const recorderFfmpeg = pythonConfig?.ffmpegPath || 'ffmpeg';
        proc = spawnTrackedPython(recorderArgs, {
          cwd: pythonConfig.backendPath,
          env: { AVANEVIS_FFMPEG: recorderFfmpeg },
        });
        proc.stdin?.on?.('error', () => {});
        recorderState.pythonProcess = proc;

        if (startCancelled()) {
          // Discard won the race against spawn — cancel/kill the child and settle.
          Promise.resolve()
            .then(() => cancelRecordingProcess())
            .catch((error) => {
              console.warn('Post-spawn cancel failed:', error?.message || error);
              settleStartupCancelled();
            });
        }

        // Set high priority for the Python recording process on Windows.
        // Prefer Node's os.setPriority (WMIC was removed on Windows 11 24H2+).
        if (process.platform === 'win32' && proc.pid) {
          const procPid = proc.pid;
          setTimeout(() => {
            if (recorderState.pythonProcess !== proc || !procPid) {
              return;
            }

            try {
              const highPriority = os.constants?.priority?.PRIORITY_HIGH;
              if (typeof highPriority === 'number') {
                os.setPriority(procPid, highPriority);
                console.log('Recording process set to HIGH priority');
              } else {
                console.warn('Could not set process priority: PRIORITY_HIGH unavailable');
              }
            } catch (e) {
              console.warn('Could not set process priority:', e.message);
            }
          }, 100); // 100ms delay to ensure process initialization
        }

        recorderState.lastLiveRecorderResult = null;
        recorderState.suppressUnexpectedExitAfterStopTimeout = false;
        recorderState.heartbeatLostWarningActive = false;

        const sendInitProgress = (stage, message) => {
          progressStage = stage;
          sendToRenderer('recording-init-progress', { stage, message });
        };

        const failActiveRecording = (warning) => {
          const payload = {
            type: warning.type || 'recorder_exited',
            code: warning.code || 'RECORDER_EXITED',
            message: warning.message,
            help: warning.help,
            level: warning.level || 'error',
            sessionId,
          };

          if (recorderState.pythonProcess === proc) {
            clearRecordingRuntimeState('recording failed', {
              expectedProcess: proc,
              expectedSessionId: sessionId,
            });
          }

          sendToRenderer('recording-warning', payload);
          sendToRenderer('recording-failed', {
            sessionId,
            message: payload.message,
            code: payload.code,
            help: payload.help,
          });
          sendToRenderer('recording-progress', payload.message);
          if (payload.help) {
            sendToRenderer('recording-progress', payload.help);
          }
        };

        const sendStructuredWarning = (warning, level = 'warning') => {
          const message = warning.message || warning.error || 'Recorder warning';
          const payload = {
            type: warning.type || (warning.code ? warning.code.toLowerCase() : level),
            code: warning.code,
            message,
            help: warning.help,
            level,
            sessionId,
          };

          if (
            warning.code
            && LATE_DESKTOP_FAILURE_WARNING_CODES.has(warning.code)
            && recorderState.pythonProcess === proc
            && recorderState.activeRecordingSessionId === sessionId
            && !recorderState.activeDesktopDegraded
          ) {
            recorderState.activeDesktopDegraded = true;
            recorderState.activeMutedSources = { ...recorderState.activeMutedSources, desktop: false };
            recorderState.pendingMuteAcks.desktop = 0;
            if (recorderState.publishedCaptureState.state === 'recording') {
              publishCaptureState('recording', sessionId, recorderState.recordingStartTime);
            }
            sendToRenderer('recording-mute-state-changed', {
              sessionId,
              mutedSources: { ...recorderState.activeMutedSources },
              source: 'desktop',
              muted: false,
              desktopDegraded: true,
            });
          }

          sendToRenderer('recording-warning', payload);
          sendToRenderer('recording-progress', message);
          if (payload.help) {
            sendToRenderer('recording-progress', payload.help);
          }

          return payload;
        };

        const markRecordingStarted = (message = 'Recording started!') => {
          // Ignore late stdout after this attempt settled, and ignore events from
          // a superseded child/session (startup timeout then retry).
          if (
            recordingStarted
            || startupSettled
            || recorderState.pythonProcess !== proc
            || recorderState.activeRecordingSessionId !== sessionId
          ) {
            return;
          }

          if (startCancelled()) {
            // Discard won during startup — do not publish recording / resolve success.
            return;
          }

          recordingStarted = true;
          recorderState.recordingStartTime = Date.now();
          publishCaptureState('recording', sessionId, recorderState.recordingStartTime);

          // Heartbeat monitor: warn once per stall episode (not every 5s).
          recorderState.lastLevelUpdate = Date.now();
          recorderState.heartbeatLostWarningActive = false;
          recorderState.recordingHeartbeat = setInterval(() => {
            const timeSinceUpdate = Date.now() - recorderState.lastLevelUpdate;

            // If no audio level updates for 10 seconds, something is wrong
            if (timeSinceUpdate > 10000 && recorderState.pythonProcess === proc && !proc.killed) {
              if (!recorderState.heartbeatLostWarningActive) {
                recorderState.heartbeatLostWarningActive = true;
                console.error(`Recording heartbeat lost - no audio levels for ${timeSinceUpdate / 1000}s`);
                sendToRenderer('recording-warning', {
                  type: 'heartbeat_lost',
                  sessionId,
                  message: 'Recording may have stopped unexpectedly. No audio data received for 10+ seconds.'
                });
              }
              // Continue monitoring - don't auto-kill, let user decide
            }
          }, 5000);

          // Periodic free-space checks; warn only on threshold escalation.
          startDiskSpaceMonitor(sessionId);

          sendInitProgress('started', message);
          startupSettled = true;
          recorderState.activeStartupCancelSettle = null;
          resolve({
            success: true,
            message: 'Recording started',
            sessionId,
            startedAt: recorderState.recordingStartTime,
            desktopDegraded: Boolean(recorderState.activeDesktopDegraded),
          });
        };

        // PERFORMANCE FIX: Throttle audio level updates to reduce IPC overhead
        // Only send updates if window is visible AND we haven't sent one recently
        let lastLevelSentTime = 0;
        const LEVEL_UPDATE_THROTTLE_MS = 100; // Max 10 updates/sec instead of 20

        onStdoutData = (data) => {
          const parsedChunk = parseRecorderStdoutChunk(data.toString(), stdoutRemainder);
          stdoutRemainder = parsedChunk.remainder;

          for (const message of parsedChunk.messages) {
            switch (message.kind) {
              case 'levels': {
                recorderState.lastLevelUpdate = Date.now();
                // Levels resumed — allow a fresh warning if the stall returns.
                recorderState.heartbeatLostWarningActive = false;

                const now = Date.now();
                const shouldSendUpdate = (now - lastLevelSentTime) >= LEVEL_UPDATE_THROTTLE_MS;

                const levelsWindow = getMainWindow();
                if (shouldSendUpdate && levelsWindow && !levelsWindow.isMinimized() && levelsWindow.isVisible()) {
                  sendToRenderer('audio-levels', { ...message.payload, sessionId });
                  lastLevelSentTime = now;
                }
                break;
              }

              case 'event': {
                const eventAction = getRecorderEventAction(message.payload);

                if (eventAction.initProgress) {
                  sendInitProgress(eventAction.initProgress.stage, eventAction.initProgress.message);
                }

                if (eventAction.warning) {
                  sendStructuredWarning(eventAction.warning);
                }

                if (eventAction.muteState && recorderState.pythonProcess === proc && recorderState.activeRecordingSessionId === sessionId) {
                  const ackSource = eventAction.muteState.source === 'mic' || eventAction.muteState.source === 'desktop'
                    ? eventAction.muteState.source
                    : null;
                  if (ackSource && recorderState.pendingMuteAcks[ackSource] > 0) {
                    recorderState.pendingMuteAcks[ackSource] -= 1;
                  }
                  const staleAckForSource = Boolean(ackSource && recorderState.pendingMuteAcks[ackSource] > 0);
                  recorderState.activeMutedSources = {
                    mic: recorderState.pendingMuteAcks.mic > 0
                      ? recorderState.activeMutedSources.mic
                      : Boolean(eventAction.muteState.micMuted),
                    desktop: recorderState.activeDesktopDegraded
                      ? false
                      : (recorderState.pendingMuteAcks.desktop > 0
                        ? recorderState.activeMutedSources.desktop
                        : Boolean(eventAction.muteState.desktopMuted)),
                  };
                  if (!staleAckForSource) {
                    if (recorderState.publishedCaptureState.state === 'recording') {
                      publishCaptureState('recording', sessionId, recorderState.recordingStartTime);
                    }
                    sendToRenderer('recording-mute-state-changed', {
                      sessionId,
                      mutedSources: { ...recorderState.activeMutedSources },
                      source: eventAction.muteState.source,
                      muted: Boolean(eventAction.muteState.muted),
                      desktopDegraded: Boolean(recorderState.activeDesktopDegraded),
                    });
                  }
                }

                if (eventAction.recordingStartedMessage) {
                  if (
                    recorderState.activeCaptureMode !== 'mic-only'
                    && message.payload?.desktopStatus === 'unavailable'
                    && recorderState.pythonProcess === proc
                    && recorderState.activeRecordingSessionId === sessionId
                  ) {
                    recorderState.activeDesktopDegraded = true;
                  }
                  markRecordingStarted(eventAction.recordingStartedMessage);
                } else if (eventAction.progressMessage) {
                  sendToRenderer('recording-progress', eventAction.progressMessage);
                }
                break;
              }

              case 'warning':
                sendStructuredWarning(message.payload, 'warning');
                break;

              case 'error': {
                const errorPayload = sendStructuredWarning({
                  code: message.payload.code,
                  message: message.payload.message || message.payload.error,
                  help: message.payload.help,
                  type: message.payload.type,
                }, 'error');

                if (!recordingStarted && !startupFailureMessage) {
                  startupFailureMessage = errorPayload.message;
                }
                progressStage = 'error';
                break;
              }

              case 'status':
                if (message.payload.message) {
                  sendToRenderer('recording-progress', message.payload.message);
                }
                break;

              case 'text':
                sendToRenderer('recording-progress', message.payload.message);
                break;

              case 'result': {
                // Stash for unexpected_exit recovery when stop buffer is absent.
                const normalizedLive = normalizeRecordingStopPayload(message.payload, {
                  existsSync: fs.existsSync,
                });
                if (normalizedLive && !normalizedLive.error) {
                  recorderState.lastLiveRecorderResult = attachCapturedTranscriptionSelection(
                    normalizedLive,
                    recorderState.activeCaptureTranscriptionRequest,
                    recorderState.activeCaptureAudioOnly,
                  );
                }
                break;
              }

              case 'json':
                if (message.payload.message) {
                  sendToRenderer('recording-progress', message.payload.message);
                }
                break;

              default:
                break;
            }
          }
        };
        proc.stdout.on('data', onStdoutData);

        proc.stderr.on('data', (data) => {
          const output = data.toString();
          console.log(`Python status: ${output}`);
        });

        const handleProcessClosed = (code) => {
          clearTimeout(timeoutHandle);

          // Stale close from an older child must not clear a newer session.
          if (recorderState.pythonProcess && recorderState.pythonProcess !== proc) {
            return;
          }
          if (recorderState.activeRecordingSessionId != null && recorderState.activeRecordingSessionId !== sessionId) {
            return;
          }

          const recoveredStopResult = recorderState.lastLiveRecorderResult;
          const closeAction = getRecorderCloseAction({
            recordingStarted,
            stopInProgress: Boolean(recorderState.recordingStopPromise || recorderState.recordingCancelPromise),
            startupSettled,
            startupFailureMessage,
            progressStage,
            exitCode: code,
            suppressUnexpectedExitWarning: recorderState.suppressUnexpectedExitAfterStopTimeout,
            recoveredStopResult,
          });

          if (closeAction.type === 'stop_in_progress') {
            return;
          }

          const clearOpts = {
            expectedProcess: proc,
            expectedSessionId: sessionId,
          };

          if (closeAction.type === 'startup_already_settled') {
            clearRecordingRuntimeState('recording startup already settled', clearOpts);
            return;
          }

          if (closeAction.type === 'unexpected_exit_suppressed') {
            clearRecordingRuntimeState('recorder stop timeout force-kill', clearOpts);
            recordingStarted = false;
            startupSettled = true;
            return;
          }

          clearRecordingRuntimeState(
            closeAction.type === 'unexpected_exit'
              || closeAction.type === 'unexpected_exit_recovered'
              ? 'recorder exited unexpectedly'
              : 'recording failed',
            clearOpts,
          );
          recordingStarted = false;

          if (
            closeAction.type === 'unexpected_exit'
            || closeAction.type === 'unexpected_exit_recovered'
          ) {
            // A crash mid-session may leave a recoverable .capture — rediscover.
            // Fire-and-forget: unref the timeout so a hung list cannot pin quit.
            void discoverInterruptedCaptures({ unrefTimeout: true }).catch((error) => {
              console.warn(
                'Post-exit capture discovery failed:',
                error?.message || error,
              );
            });
          }

          if (closeAction.type === 'unexpected_exit_recovered' && closeAction.recoveredStopResult?.audioPath) {
            const recovered = closeAction.recoveredStopResult;
            // Do not mark quitPersistedAudioPaths here — no stop IPC is waiting
            // to consume the flag (that Set is only for quit-cancel ↔ stop races).
            Promise.resolve()
              .then(() => persistRecoveredRecordingAfterUnexpectedExit(recovered))
              .then(() => {
                sendToRenderer('recording-saved-during-quit', {
                  audioPath: recovered.audioPath,
                  duration: recovered.duration || 0,
                  message: 'Recorder exited unexpectedly, but the recording file was recovered. Open History to continue.',
                });
                if (closeAction.warning) {
                  sendStructuredWarning(closeAction.warning, closeAction.warning.level || 'warning');
                }
              })
              .catch((persistError) => {
                console.warn('Failed to persist recovered recording after unexpected exit:', persistError.message);
                failActiveRecording({
                  type: 'recorder_exited',
                  code: 'RECORDER_EXITED',
                  level: 'error',
                  message: recovered.message
                    || 'Recorder exited unexpectedly after startup.',
                  help: 'A recording file may still exist on disk. Open History or scan recordings after relaunch.',
                });
              });
            startupSettled = true;
            return;
          }

          if (closeAction.warning) {
            failActiveRecording(closeAction.warning);
            startupSettled = true;
            return;
          }

          if (closeAction.errorMessage) {
            settleStartupFailure(closeAction.errorMessage);
          }
        };

        proc.on('close', handleProcessClosed);

        proc.on('error', (spawnError) => {
          if (proc !== recorderState.pythonProcess) {
            return;
          }
          if (recorderState.activeRecordingSessionId != null && recorderState.activeRecordingSessionId !== sessionId) {
            return;
          }

          clearTimeout(timeoutHandle);

          if (recorderState.recordingStopPromise) {
            return;
          }

          const wasRecording = recordingStarted;
          recordingStarted = false;
          clearRecordingRuntimeState(spawnError?.message || 'recorder process error', {
            expectedProcess: proc,
            expectedSessionId: sessionId,
          });

          if (wasRecording) {
            failActiveRecording({
              type: 'recorder_error',
              code: 'RECORDER_PROCESS_ERROR',
              message: spawnError?.message || 'Recorder process failed.',
            });
            return;
          }

          settleStartupFailure(spawnError?.message || 'Recorder process failed to start.');
        });

        // Longer timeout for first recording (15s), shorter for subsequent (10s)
        const timeout = Number.isFinite(recordingStartupTimeoutMs)
          && recordingStartupTimeoutMs > 0
          ? recordingStartupTimeoutMs
          : (isFirstRecording ? 15000 : 10000);
        timeoutHandle = setTimeout(() => {
          if (recordingStarted) {
            return;
          }
          // Discard already owns teardown — do not kill mid-tombstone or
          // surface STARTUP_FAILED for a user-initiated cancel.
          if (
            recorderState.recordingCancelPromise
            || recorderState.cancelCommandSent
            || attemptCancelGeneration !== recorderState.startupCancelGeneration
          ) {
            return;
          }

          let errorMessage = startupFailureMessage || `Recording failed to start within ${timeout / 1000} seconds.`;

          // Provide specific guidance based on what stage failed
          if (!startupFailureMessage && progressStage === 'initializing') {
            errorMessage += '\n\nThe audio system is taking longer than expected to initialize.';
            errorMessage += '\nThis can happen on first launch. Please try again.';
          } else if (!startupFailureMessage && progressStage === 'configuring') {
            errorMessage += '\n\nAudio device configuration is taking too long.';
            errorMessage += '\nCheck that your devices are properly connected and not in use.';
          } else if (!startupFailureMessage && (progressStage === 'mic_opened' || progressStage === 'desktop_opened')) {
            errorMessage += '\n\nAudio streams are opening but not fully ready.';
            errorMessage += '\nTry selecting different audio devices or restarting the app.';
          }

          if (recorderState.pythonProcess === proc && !proc.killed) {
            proc.kill();
          }
          settleStartupFailure(errorMessage);
        }, timeout);
        } catch (error) {
          settleStartupFailure(error?.message || 'Failed to start recording.');
        }
      });
    });

    /**
     * Stop recording
     */
    ipcMain.handle('stop-recording', async (event) => {
      assertTrustedRendererSender(event);
      const result = await waitForRecordingStop({
        forceKillOnTimeout: true,
        timeoutMessage: 'Recording stop timeout - process took too long to finish',
      });
      // Close the quit-cancel race: the shared stop promise can resolve while
      // the forced-quit dialog is still open (before recoverRecordingAfterQuitCanceled
      // assigns quitStopRecoveryPromise). Await the whole quit workflow so cancel
      // recovery can mark the path before we return to the renderer.
      const quitWorkflow = typeof getQuitWorkflowPromise === 'function'
        ? getQuitWorkflowPromise()
        : null;
      if (quitWorkflow) {
        try {
          await quitWorkflow;
        } catch (_) {
          // Quit workflow errors are already reported on the quit path.
        }
      }
      if (recorderState.quitStopRecoveryPromise) {
        try {
          await recorderState.quitStopRecoveryPromise;
        } catch (_) {
          // Recovery errors are already reported on the quit path.
        }
      }
      // Quit-cancel recovery may already have persisted this path; tell the
      // renderer to skip the normal transcribe-and-save flow for the same file.
      const delivered = consumeQuitPersistedFlag(result);
      if (
        delivered?.audioOnly === true
        && delivered.audioPath
        && !delivered.cancelled
        && !delivered.alreadyPersistedForQuit
      ) {
        capturedAudioOnlyPaths.add(path.resolve(String(delivered.audioPath)));
      }
      if (
        delivered
        && delivered.audioPath
        && delivered.transcriptionSelection
        && !delivered.cancelled
        && !delivered.alreadyPersistedForQuit
      ) {
        rememberCapturedTranscriptionRequest(delivered.audioPath, delivered.transcriptionSelection);
      }
      return delivered;
    });

    ipcMain.handle('cancel-recording', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const expectedSessionId = Number.isInteger(options?.sessionId)
        ? options.sessionId
        : null;
      if (
        expectedSessionId != null
        && recorderState.activeRecordingSessionId !== expectedSessionId
      ) {
        const error = new Error(
          'Recording session changed before cancel could run. (RECORDING_SESSION_MISMATCH)',
        );
        error.code = 'RECORDING_SESSION_MISMATCH';
        throw error;
      }
      return waitForRecordingCancel({
        forceKillOnTimeout: true,
        timeoutMessage: 'Recording cancel timeout - process took too long to discard',
      });
    });

    ipcMain.handle('set-recording-source-mute', async (event, options = {}) => {
      assertTrustedRendererSender(event);

      if (
        recorderState.publishedCaptureState.state !== 'recording'
        || recorderState.stopCommandSent
        || recorderState.cancelCommandSent
        || !recorderState.pythonProcess
        || recorderState.pythonProcess.killed
        || recorderState.pythonProcess.exitCode != null
        || recorderState.pythonProcess.signalCode != null
        || !recorderState.pythonProcess.stdin
        || recorderState.pythonProcess.stdin.destroyed
        || recorderState.pythonProcess.stdin.writableEnded
        || recorderState.pythonProcess.stdin.writable === false
      ) {
        return {
          success: false,
          code: 'RECORDING_NOT_ACTIVE',
          message: 'Cannot change mute state when no recording is active.',
        };
      }

      if (
        !Number.isInteger(options?.sessionId)
        || options.sessionId !== recorderState.activeRecordingSessionId
      ) {
        return {
          success: false,
          code: 'RECORDING_SESSION_MISMATCH',
          message: 'Recording session changed before mute could be updated.',
        };
      }

      const source = options.source;
      const muted = options.muted;
      if ((source !== 'mic' && source !== 'desktop') || typeof muted !== 'boolean') {
        return {
          success: false,
          code: 'INVALID_MUTE_REQUEST',
          message: 'Choose a valid recording source and mute state.',
        };
      }

      if (source === 'mic' && recorderState.activeCaptureMode === 'desktop-only') {
        return {
          success: false,
          code: 'RECORDING_SOURCE_UNAVAILABLE',
          message: 'Microphone is not part of this recording.',
        };
      }

      if (source === 'desktop' && (recorderState.activeCaptureMode === 'mic-only' || recorderState.activeDesktopDegraded)) {
        return {
          success: false,
          code: 'RECORDING_SOURCE_UNAVAILABLE',
          message: recorderState.activeDesktopDegraded
            ? 'Desktop audio is no longer active for this recording.'
            : 'Desktop audio is not part of this recording.',
        };
      }

      const targetProc = recorderState.pythonProcess;
      const targetSessionId = recorderState.activeRecordingSessionId;
      const token = `${muted ? 'mute' : 'unmute'}_${source}\n`;
      try {
        const stdin = targetProc.stdin;
        if (stdin.write.length < 2) {
          stdin.write(token);
        } else {
          await new Promise((resolve, reject) => {
            let settled = false;
            const done = (err) => {
              if (settled) return;
              settled = true;
              if (typeof stdin.off === 'function') {
                stdin.off('error', onError);
              } else if (typeof stdin.removeListener === 'function') {
                stdin.removeListener('error', onError);
              }
              if (err) reject(err);
              else resolve();
            };
            const onError = (err) => done(err || new Error('Recorder stdin write failed'));
            if (typeof stdin.once === 'function') {
              stdin.once('error', onError);
            }
            try {
              stdin.write(token, (err) => done(err || null));
            } catch (syncError) {
              done(syncError);
            }
          });
        }
      } catch (error) {
        return {
          success: false,
          code: 'RECORDING_MUTE_WRITE_FAILED',
          message: `Could not send mute command to recorder: ${error?.message || error}`,
        };
      }

      if (
        recorderState.pythonProcess !== targetProc
        || recorderState.activeRecordingSessionId !== targetSessionId
        || recorderState.publishedCaptureState.state !== 'recording'
        || recorderState.stopCommandSent
        || recorderState.cancelCommandSent
      ) {
        return {
          success: false,
          code: 'RECORDING_NOT_ACTIVE',
          message: 'Cannot change mute state when no recording is active.',
        };
      }

      if (source === 'desktop' && recorderState.activeDesktopDegraded) {
        return {
          success: false,
          code: 'RECORDING_SOURCE_UNAVAILABLE',
          message: 'Desktop audio is no longer active for this recording.',
        };
      }

      recorderState.pendingMuteAcks[source] += 1;
      recorderState.activeMutedSources = {
        ...recorderState.activeMutedSources,
        [source]: muted,
      };
      publishCaptureState('recording', recorderState.activeRecordingSessionId, recorderState.recordingStartTime);
      return {
        success: true,
        sessionId: recorderState.activeRecordingSessionId,
        mutedSources: { ...recorderState.activeMutedSources },
      };
    });
  }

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
    notifyScanImportSucceeded,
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
