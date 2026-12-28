'use strict';

/**
 * A saved recording whose audio file is gone, while its capture is still there. After a yes the file is made anew.
 * Python decides whether that may be done, at the look and again at the save. Nothing here is part of
 * "recover all", and a failure never raises the banner of the interrupted recordings.
 */
function createSaveAgain({
  recorderState, recordingsMaintenanceGate, scanRecordings, captureNameOf, sanitizeRecoveryMessage,
  mergeRecoveredSelections, stageRecoveredTranscriptionRequests, recoverOneCapture, refuseWhileBusy,
  publishRecoveryStateInvalidation,
}) {
  const NOT_WAITING = {
    success: false, code: 'CAPTURE_NOT_FOUND', message: 'This recording is not waiting to be saved again.',
  };

  function takeFound(found) {
    const known = new Map(recorderState.savedFileGoneCandidates.map((item) => [item.captureDir, item.lastFailure]));
    recorderState.savedFileGoneCandidates = (Array.isArray(found) ? found : [])
      .filter((item) => item && typeof item.captureDir === 'string' && item.captureDir)
      .map((item) => ({ ...item, lastFailure: known.get(item.captureDir) ?? null }));
  }

  const describeFound = () => recorderState.savedFileGoneCandidates.map((item) => ({
    captureName: captureNameOf(item),
    title: typeof item.title === 'string' ? item.title : null,
    startedAtIso: item.startedAtIso ?? null,
  }));

  const find = (captureName) => (
    recorderState.savedFileGoneCandidates.find((item) => captureNameOf(item) === captureName) || null
  );

  /** History learns of the file. True when it has the recording and its request. */
  async function addToHistory(recovered) {
    const selections = mergeRecoveredSelections(recorderState.pendingRecoveredSelections, [recovered]);
    let staged = false;
    try {
      await scanRecordings({
        alreadyHoldingScan: true,
        beforeAutoResume: async () => {
          staged = true;
          await stageRecoveredTranscriptionRequests(selections);
        },
      });
      recorderState.pendingRecoveredSelections = [];
      recorderState.recoveryScanImportPending = false;
      return true;
    } catch (_) {
      if (!staged) recorderState.pendingRecoveredSelections = selections;
      if (recorderState.pendingRecoveredSelections.length > 0) {
        // The handoff on the disk keeps the request, and the banner offers to try again.
        recorderState.recoveryScanImportPending = true;
        if (recorderState.recoveryStatus === 'idle') recorderState.recoveryStatus = 'available';
      }
      return false;
    }
  }

  /** Runs alone: the caller sees to it that no look and no recovery runs beside it. */
  async function saveAgain(captureName) {
    if (!recordingsMaintenanceGate) {
      return { success: false, code: 'RECOVERY_UNAVAILABLE', message: 'Recordings maintenance gate is unavailable.' };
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
    let owner = 'recovery';
    try {
      const candidate = find(captureName);
      const refusal = refuseWhileBusy() || (candidate ? null : NOT_WAITING);
      if (refusal) return refusal;

      candidate.lastFailure = null;
      const outcome = await recoverOneCapture(candidate, ['--save-again']);
      if (!outcome.ok) {
        candidate.lastFailure = { code: outcome.code, message: sanitizeRecoveryMessage(outcome.message) };
        return { success: false, ...candidate.lastFailure };
      }
      recorderState.savedFileGoneCandidates = recorderState.savedFileGoneCandidates.filter((item) => item !== candidate);
      if (recordingsMaintenanceGate.transfer('recovery', 'scan')) owner = 'scan';
      const added = owner === 'scan' && await addToHistory(outcome.recovered);
      // A recording that History lists already is there without the scan.
      return added || candidate.meetingId
        ? { success: true, recovered: 1, failed: 0, audioPath: outcome.recovered.audioPath }
        : { success: false, code: 'SCAN_IMPORT_FAILED', message: 'Recovered audio still needs to be added to History.' };
    } finally {
      recordingsMaintenanceGate.release(owner);
      recorderState.recoveryProcess = null;
      publishRecoveryStateInvalidation();
    }
  }

  return { takeFound, describeFound, isKnown: (captureName) => find(captureName) !== null, saveAgain };
}

module.exports = { createSaveAgain };
