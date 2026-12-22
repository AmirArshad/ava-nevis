'use strict';

/**
 * Interrupted-capture recovery: discovery, the recovery batch and its prompt state.
 * The state itself stays in recorder-service.js, which passes the one shared object.
 */

function createCaptureRecovery(context) {
  const {
    pythonConfig,
    spawnTrackedPython,
    sendToRenderer,
    isQuitCommitted,
    getRecordingsDir,
    recordingsMaintenanceGate,
    getBackendModuleArgs,
    collectPythonProcessOutput,
    scanRecordings,
    terminateProcessBestEffort,
    resolveRecoveryCandidateTimeoutMsFn,
    recorderState,
    getCaptureState,
    sanitizeRecoveryMessage,
    toDisplayCandidate,
    computeRecoveryTotals,
    mergeRecoveredSelections,
    withoutSettledHandoffs,
    stageRecoveredTranscriptionRequests,
  } = context;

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
      recorderState.pendingRecoveredSelections = mergeRecoveredSelections(
        withoutSettledHandoffs(recorderState.pendingRecoveredSelections),
        Array.isArray(result.handoffs) ? result.handoffs : [],
      );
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
    recorderState.pendingRecoveredSelections = withoutSettledHandoffs(recorderState.pendingRecoveredSelections);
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

  return {
    discoverInterruptedCaptures,
    getRecordingRecoveryState,
    recoverInterruptedCaptures,
    deferRecordingRecovery,
    notifyScanImportSucceeded,
    publishRecoveryStateInvalidation,
    runCaptureRecoveryPython,
  };
}

module.exports = { createCaptureRecovery };
