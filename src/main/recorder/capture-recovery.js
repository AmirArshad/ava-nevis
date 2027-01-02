'use strict';

const path = require('node:path');
const { createSaveAgain } = require('./save-again');

/** The name of the capture folder. The page names a recording by it, and never sees the path. */
const captureNameOf = (candidate) => path.win32.basename(candidate.captureDir);
const RECOVERY_RUNS = {
  success: false, code: 'RECOVERY_IN_PROGRESS', message: 'Another recording is being recovered.',
};
const NOT_WAITING = {
  success: false, code: 'CAPTURE_NOT_FOUND', message: 'This recording is not waiting to be recovered.',
};
const CAPTURE_NAME_RE = /^[^\\/:]+\.capture$/i;
/** The loss that a person chose to save a recording without, as `capture_missing_end.py` named it. */
const MISSING_END_KEY_RE = /^(?:mic|desktop):\d{1,15}(?:,desktop:\d{1,15})?$/;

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
    const displayCandidates = recorderState.recoveryInternalCandidates.map((candidate) => ({
      ...toDisplayCandidate(candidate), captureName: captureNameOf(candidate), missingEnd: candidate.missingEnd ?? null,
    }));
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
      savedFileGone: savedAgain.describeFound(),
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

    return new Promise((resolve, reject) => {
      let processOutput = null;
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
        if (settled) {
          return;
        }
        if (recorderState.recoveryProcess === python) {
          recorderState.recoveryProcess = null;
        }
        if (timedOut) {
          finish(reject, new Error('Capture recovery timed out.'));
          return;
        }
        if (!processOutput) {
          finish(reject, new Error('Capture recovery process exited without stdout.'));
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
      // A process that could not start has no stdout, and only the error above.
      if (python.stdout) processOutput = collectPythonProcessOutput(python, { jsonResult: true });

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

  // One look or one recovery at a time: each writes the list of waiting recordings.
  let runningLook = null;
  let nextLook = null;
  let batchRuns = false;
  let lookIsOwed = false;

  /**
   * Looks for interrupted recordings. A look that runs already may have read the folder before the recording
   * of this caller was left there, so the caller gets the next one, which all who wait share.
   */
  async function discoverInterruptedCaptures(options = {}) {
    if (batchRuns) {
      lookIsOwed = true;
      return buildRecoveryStateSnapshot();
    }
    if (runningLook) {
      nextLook ??= runningLook.then(() => {
        nextLook = null;
        return discoverInterruptedCaptures(options);
      });
      return nextLook;
    }
    runningLook = runDiscovery(options.unrefTimeout === true).finally(() => { runningLook = null; });
    return runningLook;
  }

  async function runDiscovery(unrefTimeout) {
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
      savedAgain.takeFound(result.savedFileGone);
      recorderState.pendingRecoveredSelections = withoutSettledHandoffs(mergeRecoveredSelections(
        recorderState.pendingRecoveredSelections,
        // The recorder leaves one at every stop, for the case that this process ends before the save.
        (Array.isArray(result.handoffs) ? result.handoffs : [])
          .filter((item) => !recorderState.deliveredAudioNames.has(path.basename(String(item?.audioPath)))),
      ));
      const candidates = Array.isArray(result.candidates) ? result.candidates : [];
      const lastFailures = new Map(recorderState.recoveryInternalCandidates.map((item) => [item.captureDir, item.lastFailure]));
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
          missingEnd: item.missingEnd ?? null,
          lastFailure: lastFailures.get(item.captureDir) ?? null,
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

  async function recoverOneCapture(candidate, choice = []) {
    const ffmpegPath = pythonConfig?.ffmpegPath || 'ffmpeg';
    try {
      const { code, result } = await runCaptureRecoveryPython([
        '--ffmpeg', ffmpegPath,
        '--recover', candidate.captureDir,
        ...choice,
      ], {
        timeoutMs: resolveRecoveryCandidateTimeoutMs(candidate),
      });
      if (result?.success && Array.isArray(result.recovered) && result.recovered.length > 0) {
        return { ok: true, recovered: result.recovered[0] };
      }
      const failed = Array.isArray(result?.failed) && result.failed[0]
        ? result.failed[0]
        : { code: 'RECOVERY_FAILED', message: `Recovery exited with code ${code}` };
      // What is missing now, when it is not what the page was told.
      if (failed.missingEnd) candidate.missingEnd = failed.missingEnd;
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

  /** Why the last recovery, or the last save, of each waiting recording failed, by the name of its capture folder. */
  function getRecoveryFailures() {
    return Object.fromEntries([...recorderState.recoveryInternalCandidates, ...recorderState.savedFileGoneCandidates]
      .filter((candidate) => candidate.lastFailure)
      .map((candidate) => [captureNameOf(candidate), candidate.lastFailure]));
  }

  /** Discovery makes new objects, so a candidate is known by its folder. */
  const isAmong = (candidates, candidate) => candidates.some((item) => item.captureDir === candidate.captureDir);
  const indexOfCandidate = (candidate) => (
    recorderState.recoveryInternalCandidates.findIndex((item) => item.captureDir === candidate.captureDir)
  );

  /** The failures that are shown, for recordings that this run does not touch. Each names its candidate. */
  function failuresOutside(batch) {
    return recorderState.recoveryFailed
      .filter((entry) => Number.isInteger(entry.candidateIndex))
      .map((entry) => ({ ...entry, candidate: recorderState.recoveryInternalCandidates[entry.candidateIndex] }))
      .filter((entry) => entry.candidate && !isAmong(batch, entry.candidate));
  }

  /** Keeps `candidates` as the ones that wait, with the failures among them at their new places. */
  function keepWaiting(candidates, failures) {
    recorderState.recoveryInternalCandidates = candidates;
    recorderState.recoveryFailed = failures.map(({ candidate, code, message }) => ({
      candidateIndex: indexOfCandidate(candidate),
      code: code || 'RECOVERY_FAILED',
      message: message || 'Recovery failed',
    }));
    recorderState.recoveryActiveCandidateIndex = null;
    recorderState.recoveryProgressMessage = null;
  }

  function noteFailure(candidate, failure) {
    candidate.lastFailure = { code: failure.code, message: sanitizeRecoveryMessage(failure.message) };
    recorderState.recoveryFailed.push({
      candidateIndex: indexOfCandidate(candidate),
      code: failure.code,
      message: failure.message,
    });
    publishRecoveryStateInvalidation();
  }

  /** What only the caller who named one recording is told: where it is now, or why it is not. */
  function describeSingleOutcome(only, { recoveredItems, unresolved, scanOk }) {
    if (!only) return {};
    if (unresolved.length > 0) {
      return { code: unresolved[0].code, message: sanitizeRecoveryMessage(unresolved[0].message) };
    }
    return {
      audioPath: recoveredItems[0]?.audioPath ?? null,
      ...(scanOk ? {} : { code: 'SCAN_IMPORT_FAILED', message: 'Recovered audio still needs to be added to Library.' }),
    };
  }

  /** Why nothing can be recovered at the moment, or null. */
  function refuseWhileBusy() {
    if (getCaptureState().state !== 'idle') {
      return {
        success: false,
        code: 'RECORDING_IN_PROGRESS',
        message: 'Cannot recover recordings while a recording is active.',
      };
    }
    return isQuitCommitted() ? {
      success: false,
      code: 'QUIT_IN_PROGRESS',
      message: 'Cannot recover recordings while the app is quitting.',
    } : null;
  }

  const findByName = (captureName) => (
    recorderState.recoveryInternalCandidates.find((item) => captureNameOf(item) === captureName) || null
  );

  /**
   * `captureName` names the one recording to recover. Null stands for every waiting one. Only with a name can
   * `acceptMissingEnd` say that it may be saved without its end.
   */
  function runRecoveryBatch(captureName, acceptMissingEnd = null) {
    return runAlone(() => recoverBatch(captureName, acceptMissingEnd));
  }

  /** Runs `work` while nothing is recorded, and with no look beside it. */
  async function runAlone(work) {
    const refusal = refuseWhileBusy();
    if (refusal) {
      return refusal;
    }
    while (nextLook || runningLook) {
      // eslint-disable-next-line no-await-in-loop
      await (nextLook || runningLook);
    }
    batchRuns = true;
    try {
      return await work();
    } finally {
      batchRuns = false;
      if (lookIsOwed) {
        lookIsOwed = false;
        void discoverInterruptedCaptures({ unrefTimeout: true });
      }
    }
  }

  async function recoverBatch(captureName, acceptMissingEnd) {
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

    // Also after the wait for a look and for a scan.
    const lateRefusal = refuseWhileBusy();
    if (lateRefusal) {
      recordingsMaintenanceGate.release('recovery');
      return lateRefusal;
    }

    const only = captureName === null ? null : findByName(captureName);
    if (captureName !== null && !only) {
      recordingsMaintenanceGate.release('recovery');
      return NOT_WAITING;
    }
    const batch = only ? [only] : recorderState.recoveryInternalCandidates.slice();
    if (batch.length === 0 && !recorderState.recoveryScanImportPending && recorderState.pendingRecoveredSelections.length === 0) {
      recordingsMaintenanceGate.release('recovery');
      setRecoveryStatus('idle');
      return { success: true, recovered: 0, failed: 0 };
    }

    const otherFailures = failuresOutside(batch);
    setRecoveryStatus('recovering');
    recorderState.recoveryFailed = [];
    recorderState.recoveryActiveCandidateIndex = batch.length > 0 ? indexOfCandidate(batch[0]) : 0;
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

        const candidate = batch[index];
        recorderState.recoveryActiveCandidateIndex = indexOfCandidate(candidate);
        candidate.lastFailure = null;
        publishRecoveryStateInvalidation();
        try {
          // eslint-disable-next-line no-await-in-loop
          const outcome = await recoverOneCapture(
            candidate, only && acceptMissingEnd ? ['--accept-missing-end', acceptMissingEnd] : [],
          );
          if (outcome.ok && outcome.recovered) {
            // Without a request in the answer History has settled it: the one that the look found is older.
            recoveredItems.push(outcome.recovered);
          }
          if (!outcome.ok) {
            const failure = {
              candidate,
              code: outcome.code || 'RECOVERY_FAILED',
              message: outcome.message || 'Recovery failed',
            };
            unresolved.push(failure);
            noteFailure(candidate, failure);
          }
        } catch (error) {
          const failure = {
            candidate,
            code: 'RECOVERY_FAILED',
            message: error?.message || 'Recovery failed',
          };
          unresolved.push(failure);
          noteFailure(candidate, failure);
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

      const waiting = recorderState.recoveryInternalCandidates.filter((candidate) => (
        !isAmong(batch, candidate) || isAmong(unresolved.map((entry) => entry.candidate), candidate)
      ));
      const outcome = describeSingleOutcome(only, { recoveredItems, unresolved, scanOk });
      if (unresolved.length === 0 && scanOk) {
        keepWaiting(waiting, otherFailures);
        recorderState.pendingRecoveredSelections = [];
        recorderState.recoveryLastBatchSize = 0;
        recorderState.recoveryLastSuccessCount = 0;
        recorderState.recoveryScanImportPending = false;
        if (otherFailures.length > 0) setRecoveryStatus('error');
        else setRecoveryStatus(waiting.length > 0 ? 'available' : 'idle');
        return { success: true, recovered: batch.length, failed: 0, ...outcome };
      }

      recorderState.recoveryLastSuccessCount = batch.length > 0
        ? batch.length - unresolved.length
        : recorderState.recoveryLastSuccessCount;
      keepWaiting(waiting, [...unresolved, ...otherFailures]);
      if (!scanOk) {
        recorderState.recoveryFailed.push({
          candidateIndex: null,
          code: 'SCAN_IMPORT_FAILED',
          message: 'Recovered audio still needs to be added to Library.',
        });
      }
      setRecoveryStatus('error');
      const recoveredThisCall = batch.length > 0
        ? Math.max(0, batch.length - unresolved.length)
        : 0;
      return {
        success: false,
        recovered: recoveredThisCall,
        failed: unresolved.length || (scanOk ? 0 : 1),
        ...outcome,
      };
    } finally {
      if (heldOwner) {
        recordingsMaintenanceGate.release(heldOwner);
      }
      recorderState.recoveryProcess = null;
    }
  }

  const savedAgain = createSaveAgain({
    recorderState, recordingsMaintenanceGate, scanRecordings, captureNameOf, sanitizeRecoveryMessage,
    mergeRecoveredSelections, stageRecoveredTranscriptionRequests, recoverOneCapture, refuseWhileBusy,
    publishRecoveryStateInvalidation,
  });

  // Whether the running recovery is for one named recording. Nobody else may take its answer for their own.
  let recoversOnlyOne = false;

  /** Never falls back to all recordings: a name that is not waiting is looked for once and then refused. */
  async function recoverNamedCapture(captureName, { acceptMissingEnd, saveAgain }) {
    const isKnown = saveAgain ? savedAgain.isKnown(captureName) : findByName(captureName);
    if (!isKnown && !refuseWhileBusy()) {
      await discoverInterruptedCaptures();
      const failure = recorderState.recoveryFailed.find((entry) => entry.code === 'DISCOVERY_FAILED');
      if (failure) {
        return { success: false, code: failure.code, message: failure.message };
      }
    }
    return saveAgain ? runAlone(() => savedAgain.saveAgain(captureName)) : runRecoveryBatch(captureName, acceptMissingEnd);
  }

  /**
   * `options.captureName` names the one capture folder to recover. Without `options` every waiting one is.
   * `options.acceptMissingEnd` is the key of the missing end that the person read and saves the recording without.
   * `options.saveAgain` is their yes to make the lost file of a saved recording anew.
   */
  function recoverInterruptedCaptures(options) {
    if (options !== undefined) {
      const { captureName, acceptMissingEnd = null, saveAgain = false } = options || {};
      if (typeof captureName !== 'string' || !CAPTURE_NAME_RE.test(captureName)) {
        return Promise.resolve({ success: false, code: 'INVALID_CAPTURE', message: 'No recording was named.' });
      }
      if (acceptMissingEnd !== null && (typeof acceptMissingEnd !== 'string' || !MISSING_END_KEY_RE.test(acceptMissingEnd))) {
        return Promise.resolve({ success: false, code: 'INVALID_CAPTURE', message: 'The choice names no missing end.' });
      }
      if (typeof saveAgain !== 'boolean' || (saveAgain && acceptMissingEnd !== null)) {
        return Promise.resolve({ success: false, code: 'INVALID_CAPTURE', message: 'The choice is not one that can be made.' });
      }
      if (recorderState.recoveryActionPromise) {
        return Promise.resolve(RECOVERY_RUNS);
      }
      recoversOnlyOne = true;
      recorderState.recoveryActionPromise = recoverNamedCapture(captureName, { acceptMissingEnd, saveAgain }).finally(() => {
        recoversOnlyOne = false;
        recorderState.recoveryActionPromise = null;
      });
      return recorderState.recoveryActionPromise;
    }
    if (recoversOnlyOne) {
      return Promise.resolve(RECOVERY_RUNS);
    }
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
    recorderState.recoveryActionPromise = runRecoveryBatch(null).finally(() => {
      recorderState.recoveryActionPromise = null;
    });
    return recorderState.recoveryActionPromise;
  }

  return {
    discoverInterruptedCaptures,
    getRecordingRecoveryState,
    getRecoveryFailures,
    recoverInterruptedCaptures,
    deferRecordingRecovery,
    notifyScanImportSucceeded,
    publishRecoveryStateInvalidation,
    runCaptureRecoveryPython,
  };
}

module.exports = { createCaptureRecovery };
