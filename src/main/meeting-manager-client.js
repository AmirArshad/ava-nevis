'use strict';

const nodeFs = require('node:fs');
const { isUtf8 } = require('node:buffer');
const { normalizeTagStrict } = require('../renderer/tag-helpers');
const {
  isPlainObject,
  publicTranscriptionProvenance,
  validateCaptionsPayloadStructure,
  cloneMeetingRecord,
} = require('./meetings/normalize-records');
const { hashTranscriptTextLF, sha256Text } = require('./transcript-hashes');
const { registerMeetingIpc } = require('./meetings/meeting-ipc');
const { createLibraryActions } = require('./meetings/library-actions');
const { createLibraryChanges } = require('./meetings/library-changes');
const { createLibraryCommand } = require('./meetings/library-command');
const { createClockCheck } = require('./meetings/recently-deleted-clock-check');
const { registerRecentlyDeletedIpc } = require('./meetings/recently-deleted-ipc');
const { createLibraryAttention } = require('./meetings/library-attention');
const { createTranscriptChangedError, isTranscriptChangedRefusal } = require('./transcription/transcript-replacement');

const MAX_FAST_READ_METADATA_BYTES = 50 * 1024 * 1024;
const MAX_CAPTIONS_CACHE_ENTRIES = 256;
const MAX_TEXT_LANGUAGE_CACHE_ENTRIES = 256;
const RACY_MTIME_WINDOW_MS = 25;

function projectGetMeetingResult(meeting, options = {}) {
  if (!meeting || typeof meeting !== 'object') {
    return meeting;
  }
  const out = cloneMeetingRecord(meeting);
  if (options.includeTranscript === false) {
    delete out.transcript;
  }
  if (options.includeSummary === false) {
    delete out.summary;
    delete out.summaryStale;
  }
  if (options.includeCaptions === false) {
    delete out.captionsAvailable;
    delete out.captionsStatus;
    delete out.captionsCueCount;
    delete out.captionsTimingPrecision;
  }
  if (options.wantsTextLanguage !== true) {
    delete out.textLanguage;
  }
  return out;
}

/** Compact header projection for lightweight list-meetings callers (e.g. v0.6.0 screens). */
function projectMeetingHeader(meeting) {
  const ai = isPlainObject(meeting?.ai) ? meeting.ai : null;
  const summary = ai && isPlainObject(ai.summary) ? ai.summary : null;
  const diarization = ai && isPlainObject(ai.diarization) ? ai.diarization : null;
  const header = {
    id: meeting.id,
    title: meeting.title,
    date: meeting.date,
    duration: meeting.duration,
    durationSeconds: meeting.durationSeconds,
    language: meeting.language,
    tag: meeting.tag ?? null,
    transcriptionStatus: meeting.transcriptionStatus,
    audioPath: meeting.audioPath,
    transcriptPath: meeting.transcriptPath,
    hasSummary: Boolean(summary && typeof summary.markdownPath === 'string' && summary.markdownPath),
    hasSpeakers: Boolean(diarization && Number(diarization.speakerCount) > 0),
  };
  if (meeting.transcriptionError != null) header.transcriptionError = meeting.transcriptionError;
  if (meeting.detectedLanguage != null) header.detectedLanguage = meeting.detectedLanguage;
  if (meeting.languageSource != null) header.languageSource = meeting.languageSource;
  if (meeting.transcriptionEngine != null) header.transcriptionEngine = meeting.transcriptionEngine;
  if (meeting.transcriptionModelId != null) header.transcriptionModelId = meeting.transcriptionModelId;
  if (meeting.transcriptionResumeExcluded === true) header.transcriptionResumeExcluded = true;
  if (meeting.transcriptionRequestUnreadable === true) header.transcriptionRequestUnreadable = true;
  return header;
}
// How long a scan waits for a delete, a restore or a permanent delete.
const LIBRARY_WAIT_MS = 15_000;
// How long a scan waits to hear on which disk the folders are.
const DISK_ANSWER_MS = 5_000;

/**
 * Meeting-manager IPC client for the AvaNevis main process.
 *
 * Wraps the Python `meeting_manager` module behind the meeting-history IPC
 * channels and the `addMeetingToHistory` helper (also used by the quit flow).
 * Handler bodies are moved verbatim from `src/main.js`; only cross-module
 * dependencies are injected via `deps`.
 */

/**
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {typeof import('path')} deps.path
 * @param {Function} deps.spawnTrackedPython
 * @param {object} deps.pythonConfig
 * @param {Function} deps.getBackendModuleArgs
 * @param {Function} deps.collectPythonProcessOutput
 * @param {Function} deps.assertTrustedRendererSender
 * @param {Function} deps.sanitizeTranscriptionError
 * @param {Function} deps.getRecordingsDir
 * @param {Function} deps.assertSafeExistingRecordingAudioPath
 * @param {Function} deps.assertSafeExistingTranscriptPath
 * @param {Function} deps.validateAiMetadataPaths
 * @param {Function} [deps.isRecorderBusy]
 * @param {Function} [deps.terminateProcessBestEffort]
 * @param {Function} [deps.beforeDeleteMeeting] - cancel/terminate queued transcription before delete
 * @param {Function} [deps.afterDeleteMeeting] - clear delete tombstone after meeting_manager delete settles
 * @param {Function} [deps.afterUpdateMeeting] - sync queue job title after rename
 * @param {Function} [deps.getRecoveryFailures] - why recoveries of this session failed, by capture folder name
 * @param {Function} [deps.onMeetingsMutated] - notify derived caches (e.g. search index) on successful mutations
 * @param {object} [deps.libraryActions] - the turns of delete, restore and permanent delete, which a quit waits for
 * @param {object} [deps.libraryChanges] - the short saves, which a quit waits for up to 3 seconds
 * @param {Function} [deps.onRecordingRestored] - after a recording came back from Recently Deleted
 * @param {number} [deps.recordingsScanTimeoutMs]
 * @param {object} [deps.recordingsMaintenanceGate]
 */
function createMeetingManagerClient(deps) {
  let recordingsScanInProgress = false;
  const meetingUpdateTailById = new Map();
  let activeMutations = 0;
  let mutationEpoch = 0;
  let listCache = null;
  let inFlightList = null;
  let scanFailure = null;
  let idleWaiters = [];
  const inFlightGetByKey = new Map();
  const captionsValidationCache = new Map();
  const textLanguageCache = new Map();
  const {
    app,
    path,
    fs = nodeFs,
    spawnTrackedPython,
    pythonConfig,
    getBackendModuleArgs,
    collectPythonProcessOutput,
    assertTrustedRendererSender,
    sanitizeTranscriptionError,
    getRecordingsDir,
    assertSafeExistingRecordingAudioPath,
    assertSafeExistingTranscriptPath,
    validateAiMetadataPaths,
    isRecorderBusy = () => false,
    terminateProcessBestEffort = async (proc) => proc.kill(),
    beforeDeleteMeeting = async () => {},
    afterDeleteMeeting = async () => {},
    afterUpdateMeeting = async () => {},
    recordingsScanTimeoutMs = 60 * 1000,
    unrefRecordingsScanTimeout = true,
    recordingsMaintenanceGate = null,
    libraryActions = createLibraryActions({ recordingsMaintenanceGate }),
    libraryChanges = createLibraryChanges(),
    onRecordingRestored = () => {},
    onScanSucceeded = () => {},
    onMeetingsMutated = () => {},
    sendToRenderer = () => {},
    getRecoveryFailures = () => ({}),
  } = deps;

  function invalidateReadCache() {
    mutationEpoch += 1;
    listCache = null;
    inFlightList = null;
    inFlightGetByKey.clear();
    if (activeMutations === 0) {
      const waiters = idleWaiters;
      idleWaiters = [];
      waiters.forEach((resolve) => resolve());
    }
  }

  async function whenLibraryIsIdle() {
    while (activeMutations > 0) {
      await new Promise((resolve) => { idleWaiters.push(resolve); });
    }
  }

  function trackMutation(promiseFactory) {
    activeMutations += 1;
    invalidateReadCache();
    let promise;
    try {
      promise = Promise.resolve(promiseFactory());
    } catch (error) {
      activeMutations -= 1;
      invalidateReadCache();
      return Promise.reject(error);
    }
    return libraryChanges.track(promise.finally(() => {
      activeMutations -= 1;
      invalidateReadCache();
    }));
  }

  function notifyMeetingsMutated(detail) {
    invalidateReadCache();
    try {
      onMeetingsMutated(detail);
    } catch (_error) {
      // Derived cache notifications must never break primary persistence.
    }
    try {
      const action = String(detail?.action || 'change');
      const meetingId = detail?.meetingId || detail?.meeting?.id || null;
      sendToRenderer(
        'meetings-changed',
        meetingId ? { action, meetingId: String(meetingId) } : { action },
      );
    } catch (_error) {
      // Delta push failures must never break primary persistence.
    }
  }

  function addMeetingToHistory(meetingData) {
    let resolvedAudioPath;
    let resolvedTranscriptPath;
    let normalizedTag = null;

    try {
      resolvedAudioPath = assertSafeExistingRecordingAudioPath(meetingData.audioPath);
      resolvedTranscriptPath = assertSafeExistingTranscriptPath(meetingData.transcriptPath);
      if (Object.hasOwn(meetingData || {}, 'tag') && meetingData.tag !== undefined && meetingData.tag !== null && meetingData.tag !== '') {
        normalizedTag = normalizeTagStrict(meetingData.tag);
      }
    } catch (error) {
      return Promise.reject(error);
    }

    return trackMutation(() => afterLibraryCommands(() => new Promise((resolve, reject) => {
      const {
        duration,
        language,
        model,
        title,
        transcriptionStatus,
        transcriptionError,
        transcriptionDevice,
        transcriptionComputeType,
      } = meetingData;
      const recordingsDir = getRecordingsDir();
      const args = getBackendModuleArgs('meeting_manager', [
        '--recordings-dir', recordingsDir,
        'add',
        '--audio', resolvedAudioPath,
        '--transcript', resolvedTranscriptPath,
        '--duration', String(duration || 0),
        `--language=${language || 'en'}`,
        `--model=${model || 'unknown'}`,
      ]);

      if (meetingData.durationMeasured === true) {
        args.push('--duration-measured');
      }
      if (title) {
        args.push(`--title=${title}`);
      }
      if (normalizedTag) {
        args.push('--tag', normalizedTag);
      }
      if (transcriptionStatus) {
        args.push('--transcription-status', String(transcriptionStatus));
      }
      if (transcriptionError) {
        args.push(`--transcription-error=${sanitizeTranscriptionError(transcriptionError)}`);
      }
      if (transcriptionDevice) {
        args.push('--transcription-device', String(transcriptionDevice));
      }
      if (transcriptionComputeType) {
        args.push('--transcription-compute-type', String(transcriptionComputeType));
      }
      if (meetingData.transcriptionRequest) {
        const boundedRequest = boundedTranscriptionRecord(meetingData.transcriptionRequest);
        if (!boundedRequest) {
          reject(new Error('add-meeting transcription request is empty'));
          return;
        }
        args.push('--request-json', JSON.stringify(boundedRequest));
      }

      const python = spawnTrackedPython(args, { cwd: pythonConfig.backendPath });
      endWhenItHangs(python, reject);

      const processOutput = collectPythonProcessOutput(python, { jsonResult: true });

      python.on('close', (code) => {
        try {
          processOutput.assertStdoutWithinLimit();
        } catch (error) {
          reject(error);
          return;
        }

        if (code === 0) {
          try {
            const addedMeeting = JSON.parse(processOutput.getStdout());
            notifyMeetingsMutated({ action: 'add', meeting: addedMeeting });
            resolve(addedMeeting);
          } catch (error) {
            reject(new Error(`Failed to parse saved meeting: ${error.message}`));
          }
          return;
        }

        const diagnostic = processOutput.getStderr().trim();
        if (diagnostic.split(/\r?\n/).includes('MEETING_STORAGE_FULL')) {
          reject(Object.assign(new Error('There is not enough space to save the meeting.'), { code: 'ENOSPC' }));
          return;
        }
        reject(new Error(`Failed to save meeting: ${diagnostic || 'Unknown error'}`));
      });

      python.on('error', reject);
    })));
  }

  function isRecordingsScanInProgress() {
    if (recordingsMaintenanceGate && typeof recordingsMaintenanceGate.getOwner === 'function') {
      return recordingsMaintenanceGate.getOwner() === 'scan' || recordingsScanInProgress;
    }
    return recordingsScanInProgress;
  }

  function enqueueMeetingUpdate(meetingId, action) {
    const id = String(meetingId);
    const previous = meetingUpdateTailById.get(id) || Promise.resolve();
    const run = libraryChanges.track(previous.catch(() => {}).then(action));
    const tail = run.catch(() => {});
    meetingUpdateTailById.set(id, tail);
    void tail.finally(() => {
      if (meetingUpdateTailById.get(id) === tail) {
        meetingUpdateTailById.delete(id);
      }
    });
    return run;
  }

  const { runLibraryCommand, endWhenItHangs, waitForLibraryCommands, afterLibraryCommands } = createLibraryCommand({
    app, path, pythonConfig, spawnTrackedPython, getBackendModuleArgs, collectPythonProcessOutput, terminateProcessBestEffort,
    isQuitting: () => Boolean(libraryActions.isQuitting?.()),
  });
  const planClockCheck = createClockCheck({
    libraryActions, runLibraryCommand, isRecorderBusy, trackMutation, notifyMeetingsMutated,
  });

  const createRecorderBusyError = () => Object.assign(
    new Error('Recording recovery scan is unavailable while a recording is active or being saved.'),
    { code: 'RECORDING_IN_PROGRESS' },
  );

  /** Whether something lies in Recently Deleted, and the recordings on another disk than that. */
  async function mayNeedSettling() {
    const place = (name) => path.join(app.getPath('userData'), name);
    const names = await fs.promises.readdir(place('recently-deleted'));
    if (names.every((name) => name === 'clock.json')) return false;
    const [first, second] = await Promise.all(['recently-deleted', 'recordings']
      .map((name) => fs.promises.stat(place(name), { bigint: true })));
    return first.dev !== second.dev;
  }

  /** The answer of the disk. A network drive that is gone may give none, and then the scan goes on without it. */
  async function isSettlingNeeded() {
    let timer;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, DISK_ANSWER_MS, false); });
    // An error means that nothing was deleted yet, or the scan says what is wrong with the folder.
    const answer = await Promise.race([mayNeedSettling().catch(() => false), limit]);
    clearTimeout(timer);
    return answer;
  }

  /**
   * Finishes or undoes a delete or restore that was cut off. The scan does it too, but has 60 seconds. Between
   * two disks large files need longer, and it would begin again each time.
   */
  async function settleBeforeScan() {
    if (!await isSettlingNeeded()) return;
    try {
      const { code, output } = await runLibraryCommand(['settle-recently-deleted']);
      if (code !== 0) throw new Error(output.getStderr().trim() || `Python ended with ${code}`);
    } catch (error) {
      console.warn('Recently Deleted could not be settled before the scan:', error.message);
    }
  }

  /**
   * Scan recordings directory and sync with database.
   * Acquires the shared recordings-maintenance gate as `scan` when provided.
   */
  async function scanRecordings(options = {}) {
    const alreadyHoldingScan = Boolean(options && options.alreadyHoldingScan);
    if (isRecorderBusy()) {
      throw createRecorderBusyError();
    }
    if (recordingsScanInProgress) {
      const error = new Error('Recording recovery scan is already running.');
      error.code = 'RECORDING_SCAN_IN_PROGRESS';
      throw error;
    }

    if (recordingsMaintenanceGate && !alreadyHoldingScan) {
      const admission = await recordingsMaintenanceGate.acquire('scan', { waitForScanMs: 0, waitForLibraryMs: LIBRARY_WAIT_MS });
      if (!admission.ok) {
        const error = new Error(admission.message || 'Recordings maintenance is in progress.');
        error.code = admission.code || 'RECORDINGS_MAINTENANCE_IN_PROGRESS';
        throw error;
      }
      // A recording may have started while the scan waited.
      if (isRecorderBusy()) {
        recordingsMaintenanceGate.release('scan');
        throw createRecorderBusyError();
      }
    } else if (
      alreadyHoldingScan
      && recordingsMaintenanceGate
      && recordingsMaintenanceGate.getOwner() !== 'scan'
    ) {
      const error = new Error('Scan was requested without holding the recordings maintenance gate.');
      error.code = 'RECORDINGS_MAINTENANCE_IN_PROGRESS';
      throw error;
    }

    recordingsScanInProgress = true;
    activeMutations += 1;
    invalidateReadCache();
    try {
      await settleBeforeScan();
      const result = await new Promise((resolve, reject) => {
        let settled = false;
        let timedOut = false;
        let scanTimeout = null;
        const finish = (callback, value) => {
          if (settled) {
            return;
          }
          settled = true;
          if (scanTimeout) {
            clearTimeout(scanTimeout);
          }
          callback(value);
        };
        const recordingsDir = path.join(app.getPath('userData'), 'recordings');
        const python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
          '--recordings-dir', recordingsDir,
          'scan'
        ]), { cwd: pythonConfig.backendPath });

        const processOutput = collectPythonProcessOutput(python, { jsonResult: true });

        python.on('close', (code) => {
          if (settled || timedOut) {
            return;
          }
          try {
            processOutput.assertStdoutWithinLimit();
          } catch (error) {
            finish(reject, error);
            return;
          }

          if (code === 0) {
            try {
              finish(resolve, JSON.parse(processOutput.getStdout()));
            } catch (e) {
              finish(reject, new Error(`Failed to parse scan result: ${e.message}`));
            }
          } else {
            const errorMsg = processOutput.getStderr().trim() || 'Unknown error';
            finish(reject, new Error(`Failed to scan recordings: ${errorMsg}`));
          }
        });

        python.on('error', (error) => {
          if (!timedOut) finish(reject, error);
        });
        scanTimeout = setTimeout(async () => {
          timedOut = true;
          try {
            await terminateProcessBestEffort(python);
          } catch (_) {
            // Report the scanner timeout even if termination fails.
          }
          finish(reject, new Error('Recording recovery scan timed out.'));
        }, recordingsScanTimeoutMs);
        if (unrefRecordingsScanTimeout) {
          scanTimeout.unref?.();
        }
      }).catch((error) => {
        scanFailure = { message: String(error?.message || error).slice(0, 2000) };
        throw error;
      });
      scanFailure = null;
      // The scanner deadline has ended. Keep admission through durable staging.
      if (typeof options.beforeAutoResume === 'function') {
        await options.beforeAutoResume(result);
      }
      try {
        onScanSucceeded();
      } catch (_) {
        // Best-effort recovery banner cleanup.
      }
      notifyMeetingsMutated({ action: 'scan', result });
      planClockCheck();
      return result;
    } finally {
      activeMutations -= 1;
      invalidateReadCache();
      recordingsScanInProgress = false;
      // Caller that transferred recovery→scan owns release of the scan hold.
      if (recordingsMaintenanceGate && !alreadyHoldingScan) {
        recordingsMaintenanceGate.release('scan');
      }
    }
  }

  function statMetadataFileSync(metadataFile) {
    if (!fs || typeof fs.lstatSync !== 'function') {
      return null;
    }
    try {
      const st = fs.lstatSync(metadataFile, { bigint: true });
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        return null;
      }
      const size = Number(st.size);
      if (!Number.isFinite(size) || size < 0 || size > MAX_FAST_READ_METADATA_BYTES) {
        return null;
      }
      const mtimeMs = typeof st.mtimeNs === 'bigint'
        ? Number(st.mtimeNs / 1_000_000n)
        : Number(st.mtimeMs || 0);
      const sig = `${st.mtimeNs ?? st.mtimeMs}|${st.ctimeNs ?? st.ctimeMs}|${st.size}|${st.ino ?? 0}`;
      return { sig, mtimeMs, size };
    } catch (_err) {
      return null;
    }
  }

  function isRacyStat(statInfo) {
    return !statInfo || Math.abs(Date.now() - statInfo.mtimeMs) < RACY_MTIME_WINDOW_MS;
  }

  function parseAndNormalizeMetadataBuffer(rawBuffer) {
    if (!isUtf8(rawBuffer)) {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(rawBuffer.toString('utf8'));
    } catch (_err) {
      return null;
    }
    if (!Array.isArray(parsed)) {
      return null;
    }
    const seenIds = new Set();
    const rawById = new Map();
    const records = [];
    let isSortedDesc = true;
    let prevDate = null;

    for (let i = 0; i < parsed.length; i += 1) {
      const item = parsed[i];
      if (!isPlainObject(item)) {
        return null;
      }
      const idKey = Object.hasOwn(item, 'id') ? item.id : undefined;
      if (typeof idKey !== 'string' || !idKey.trim()) {
        // Python gives such a row a stable ID and backs the file up.
        return null;
      }
      if (seenIds.has(idKey)) {
        // Duplicate IDs require locked Python cleanup & persistence.
        return null;
      }
      seenIds.add(idKey);
      if (Object.hasOwn(item, 'date') && item.date !== undefined && typeof item.date !== 'string') {
        return null;
      }
      const dateVal = typeof item.date === 'string' ? item.date : '';
      if (prevDate !== null && dateVal > prevDate) {
        isSortedDesc = false;
      }
      prevDate = dateVal;
      records.push(item);
      rawById.set(idKey, item);
    }

    if (!isSortedDesc) {
      records.sort((a, b) => {
        const da = typeof a.date === 'string' ? a.date : '';
        const db = typeof b.date === 'string' ? b.date : '';
        if (da === db) return 0;
        return da < db ? 1 : -1;
      });
    }

    const listedMeetings = records.map((meeting) => (
      publicTranscriptionProvenance(meeting, { stripInlineTranscript: true })
    ));

    return { listedMeetings, rawById };
  }

  async function loadMetadataFastPath(recordingsDir, initialStat) {
    if (activeMutations > 0 || !fs || !fs.promises || typeof fs.promises.readFile !== 'function') {
      return null;
    }
    const metadataFile = path.join(recordingsDir, 'meetings.json');
    const statInfo = initialStat || statMetadataFileSync(metadataFile);
    if (!statInfo) {
      return null;
    }

    if (
      listCache
      && listCache.recordingsDir === recordingsDir
      && listCache.sig === statInfo.sig
      && !isRacyStat(statInfo)
    ) {
      return listCache;
    }

    const startEpoch = mutationEpoch;
    let rawBuffer;
    try {
      rawBuffer = await fs.promises.readFile(metadataFile);
    } catch (_err) {
      return null;
    }
    if (activeMutations > 0 || mutationEpoch !== startEpoch) {
      return null;
    }
    const postStat = statMetadataFileSync(metadataFile);
    // Reject unstable metadata reads immediately and fall back to the locked
    // Python path rather than returning an uncached/possibly torn snapshot (M9).
    if (!postStat || postStat.sig !== statInfo.sig) {
      return null;
    }
    const normalized = parseAndNormalizeMetadataBuffer(rawBuffer);
    if (!normalized) {
      return null;
    }
    if (activeMutations > 0 || mutationEpoch !== startEpoch) {
      return null;
    }
    const entry = {
      recordingsDir,
      sig: statInfo.sig,
      listedMeetings: normalized.listedMeetings,
      rawById: normalized.rawById,
    };
    listCache = entry;
    return entry;
  }

  function readViaPython(recordingsDir, command, action) {
    return afterLibraryCommands(() => new Promise((resolve, reject) => {
      const python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
        '--recordings-dir', recordingsDir,
        command
      ]), { cwd: pythonConfig.backendPath });

      const processOutput = collectPythonProcessOutput(python, { jsonResult: true });

      python.on('close', (code) => {
        try {
          processOutput.assertStdoutWithinLimit();
        } catch (error) {
          reject(error);
          return;
        }

        if (code === 0) {
          try {
            resolve(JSON.parse(processOutput.getStdout()));
          } catch (e) {
            reject(new Error(`Failed to parse the answer to ${action}: ${e.message}`));
          }
        } else {
          const errorMsg = processOutput.getStderr().trim() || 'Unknown error';
          reject(new Error(`Failed to ${action}: ${errorMsg}`));
        }
      });
      python.on('error', reject);
    }));
  }

  const listMeetingsViaPython = (recordingsDir) => readViaPython(recordingsDir, 'list', 'list meetings');

  const getLibraryAttention = createLibraryAttention({
    runAttention: () => readViaPython(
      path.join(app.getPath('userData'), 'recordings'), 'attention', 'check the recordings folder',
    ),
    whenLibraryIsIdle,
    getMutationEpoch: () => mutationEpoch,
    getScanFailure: () => scanFailure,
    getRecoveryFailures,
  });

  function listMeetings(options) {
    const headerOnly = options?.fields === 'header';
    const formatRecords = (meetings) => (
      headerOnly ? meetings.map(projectMeetingHeader) : meetings.map(cloneMeetingRecord)
    );
    const recordingsDir = path.join(app.getPath('userData'), 'recordings');
    const metadataFile = path.join(recordingsDir, 'meetings.json');
    const statInfo = activeMutations === 0 ? statMetadataFileSync(metadataFile) : null;

    if (
      statInfo
      && listCache
      && listCache.recordingsDir === recordingsDir
      && listCache.sig === statInfo.sig
      && !isRacyStat(statInfo)
    ) {
      return Promise.resolve(formatRecords(listCache.listedMeetings));
    }

    const epoch = mutationEpoch;
    if (
      inFlightList
      && inFlightList.recordingsDir === recordingsDir
      && inFlightList.epoch === epoch
      && inFlightList.sig === (statInfo ? statInfo.sig : null)
    ) {
      return inFlightList.promise.then(formatRecords);
    }

    let basePromise;
    if (!statInfo) {
      // Missing/corrupt/symlink/in-flight mutation: synchronously fall back to Python.
      basePromise = listMeetingsViaPython(recordingsDir);
    } else {
      basePromise = loadMetadataFastPath(recordingsDir, statInfo).then((entry) => {
        if (entry) {
          return entry.listedMeetings;
        }
        return listMeetingsViaPython(recordingsDir);
      });
    }

    const tracked = {
      recordingsDir,
      epoch,
      sig: statInfo ? statInfo.sig : null,
      promise: basePromise,
    };
    inFlightList = tracked;
    const cleanup = () => {
      if (inFlightList === tracked) {
        inFlightList = null;
      }
    };
    basePromise.then(cleanup, cleanup);
    return basePromise.then(formatRecords);
  }

  /** Single-record metadata lookup without reading transcript/summary/captions or cloning the whole library. */
  async function getMeetingMeta(meetingId) {
    const trimmedId = String(meetingId || '').trim();
    if (!trimmedId) {
      return null;
    }
    const recordingsDir = path.join(app.getPath('userData'), 'recordings');
    const metadataFile = path.join(recordingsDir, 'meetings.json');
    const statInfo = activeMutations === 0 ? statMetadataFileSync(metadataFile) : null;
    if (statInfo) {
      const entry = await loadMetadataFastPath(recordingsDir, statInfo);
      if (entry) {
        const rawMeeting = entry.rawById.get(trimmedId);
        if (!rawMeeting) {
          return null;
        }
        return cloneMeetingRecord(publicTranscriptionProvenance(rawMeeting, { stripInlineTranscript: true }));
      }
    }
    const meetings = await listMeetingsViaPython(recordingsDir);
    const matched = Array.isArray(meetings)
      ? meetings.find((item) => String(item?.id || '') === trimmedId)
      : null;
    return matched ? cloneMeetingRecord(matched) : null;
  }

  async function resolveAccessibleRecordingsFileAsync(recordingsDir, rawFilePath, allowedSuffixes) {
    if (!rawFilePath || typeof rawFilePath !== 'string') {
      return null;
    }
    let st;
    try {
      st = await fs.promises.lstat(rawFilePath);
    } catch (_err) {
      return null;
    }
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    let realRecDir;
    let realFile;
    try {
      realRecDir = await fs.promises.realpath(recordingsDir);
      realFile = await fs.promises.realpath(rawFilePath);
    } catch (_err) {
      return null;
    }
    const cmpRecDir = process.platform === 'win32' ? realRecDir.toLowerCase() : realRecDir;
    const cmpFile = process.platform === 'win32' ? realFile.toLowerCase() : realFile;
    const rel = path.relative(cmpRecDir, cmpFile);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return null;
    }
    if (Array.isArray(allowedSuffixes) && allowedSuffixes.length > 0) {
      const ext = path.extname(realFile).toLowerCase();
      if (!allowedSuffixes.includes(ext)) {
        return null;
      }
    }
    return realFile;
  }

  async function readUtf8TextFileNormalized(filePath) {
    if (!filePath) {
      return '';
    }
    try {
      const raw = await fs.promises.readFile(filePath, 'utf8');
      // Match Python open(..., 'r', encoding='utf-8', errors='replace') universal newlines.
      return raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    } catch (_err) {
      return '';
    }
  }

  async function statRegularFileAsync(filePath) {
    if (!filePath || !fs?.promises || typeof fs.promises.lstat !== 'function') {
      return null;
    }
    try {
      const st = await fs.promises.lstat(filePath, { bigint: true });
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        return null;
      }
      const mtimeMs = typeof st.mtimeNs === 'bigint'
        ? Number(st.mtimeNs / 1_000_000n)
        : Number(st.mtimeMs || 0);
      const sig = `${st.mtimeNs ?? st.mtimeMs}|${st.ctimeNs ?? st.ctimeMs}|${st.size}|${st.ino ?? 0}`;
      return { sig, mtimeMs };
    } catch (_err) {
      return null;
    }
  }

  function buildTextLanguageCacheKey(safeTranscriptPath, statInfo, transcriptHash, language) {
    const langKey = typeof language === 'string' ? language : '';
    return `${safeTranscriptPath}\0${statInfo.sig}\0${transcriptHash}\0${langKey}`;
  }

  function getCachedTextLanguage(cacheKey) {
    if (!textLanguageCache.has(cacheKey)) {
      return { hit: false };
    }
    const value = textLanguageCache.get(cacheKey);
    textLanguageCache.delete(cacheKey);
    textLanguageCache.set(cacheKey, value);
    return { hit: true, textLanguage: value };
  }

  function setCachedTextLanguage(cacheKey, value) {
    if (textLanguageCache.has(cacheKey)) {
      textLanguageCache.delete(cacheKey);
    } else if (textLanguageCache.size >= MAX_TEXT_LANGUAGE_CACHE_ENTRIES) {
      const oldest = textLanguageCache.keys().next().value;
      if (oldest !== undefined) textLanguageCache.delete(oldest);
    }
    textLanguageCache.set(cacheKey, value == null ? null : String(value));
  }

  async function inspectMeetingCaptionsAsync(recordingsDir, meeting, transcriptText) {
    let target = null;
    if (meeting.captionsPath) {
      target = String(meeting.captionsPath);
    } else if (meeting.audioPath) {
      const parsed = path.parse(String(meeting.audioPath));
      target = path.join(parsed.dir, `${parsed.name}.captions.json`);
    } else {
      return { captionsAvailable: false, captionsStatus: 'missing' };
    }

    const safeCaptionsPath = await resolveAccessibleRecordingsFileAsync(recordingsDir, target, ['.json']);
    if (!safeCaptionsPath) {
      return { captionsAvailable: false, captionsStatus: 'missing' };
    }

    const expectedHash = hashTranscriptTextLF(transcriptText);
    const preStat = await statRegularFileAsync(safeCaptionsPath);
    if (!preStat) {
      return { captionsAvailable: false, captionsStatus: 'missing' };
    }
    let canCache = !isRacyStat(preStat);
    const cacheKey = `${safeCaptionsPath}\0${preStat.sig}\0${expectedHash}`;

    if (canCache && captionsValidationCache.has(cacheKey)) {
      const cached = captionsValidationCache.get(cacheKey);
      captionsValidationCache.delete(cacheKey);
      captionsValidationCache.set(cacheKey, cached);
      return { ...cached };
    }

    const cacheAndReturn = (status) => {
      if (canCache) {
        if (captionsValidationCache.has(cacheKey)) {
          captionsValidationCache.delete(cacheKey);
        } else if (captionsValidationCache.size >= MAX_CAPTIONS_CACHE_ENTRIES) {
          const oldest = captionsValidationCache.keys().next().value;
          if (oldest !== undefined) captionsValidationCache.delete(oldest);
        }
        captionsValidationCache.set(cacheKey, status);
      }
      return { ...status };
    };

    let raw;
    try {
      raw = await fs.promises.readFile(safeCaptionsPath, 'utf8');
    } catch (_err) {
      // Do not cache transient I/O errors (EACCES, EBUSY, etc.) as permanent invalid captions.
      return { captionsAvailable: false, captionsStatus: 'invalid' };
    }

    const postStat = await statRegularFileAsync(safeCaptionsPath);
    if (!postStat || postStat.sig !== preStat.sig || isRacyStat(postStat)) {
      canCache = false;
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (_err) {
      return cacheAndReturn({ captionsAvailable: false, captionsStatus: 'invalid' });
    }

    if (!validateCaptionsPayloadStructure(payload)) {
      return cacheAndReturn({ captionsAvailable: false, captionsStatus: 'invalid' });
    }

    if (payload.sourceTranscriptHash !== expectedHash) {
      return cacheAndReturn({ captionsAvailable: false, captionsStatus: 'stale' });
    }

    const cues = payload.cues || [];
    if (!cues.length) {
      return cacheAndReturn({ captionsAvailable: false, captionsStatus: 'missing' });
    }

    return cacheAndReturn({
      captionsAvailable: true,
      captionsStatus: 'ready',
      captionsCueCount: cues.length,
      captionsTimingPrecision: payload.timingPrecision,
    });
  }

  async function getMeetingFastPath(recordingsDir, trimmedId, statInfo, options = {}) {
    const wantsTextLanguage = options.wantsTextLanguage === true;
    const includeTranscript = options.includeTranscript !== false;
    const includeSummary = options.includeSummary !== false;
    const includeCaptions = options.includeCaptions !== false;
    const startEpoch = mutationEpoch;
    const metadataFile = path.join(recordingsDir, 'meetings.json');
    const entry = await loadMetadataFastPath(recordingsDir, statInfo);
    if (!entry || !entry.sig) {
      return null;
    }
    const rawMeeting = entry.rawById.get(trimmedId);
    if (!rawMeeting || typeof rawMeeting.transcriptPath !== 'string' || !rawMeeting.transcriptPath) {
      return null;
    }
    const hydrated = publicTranscriptionProvenance(rawMeeting, { stripInlineTranscript: !includeTranscript });
    const summary = isPlainObject(rawMeeting.ai) && isPlainObject(rawMeeting.ai.summary)
      ? rawMeeting.ai.summary
      : null;

    const needsTranscriptText = includeTranscript
      || wantsTextLanguage
      || includeCaptions
      || Boolean(includeSummary && summary && summary.sourceTranscriptHash);
    let transcriptText = '';
    let safeTranscriptPath = null;
    let transcriptStat = null;
    if (needsTranscriptText) {
      safeTranscriptPath = await resolveAccessibleRecordingsFileAsync(
        recordingsDir,
        rawMeeting.transcriptPath,
        ['.md'],
      );
      if (safeTranscriptPath) {
        const preTranscriptStat = wantsTextLanguage ? await statRegularFileAsync(safeTranscriptPath) : null;
        const fileText = await readUtf8TextFileNormalized(safeTranscriptPath);
        if (wantsTextLanguage && preTranscriptStat && !isRacyStat(preTranscriptStat)) {
          const postTranscriptStat = await statRegularFileAsync(safeTranscriptPath);
          if (postTranscriptStat && postTranscriptStat.sig === preTranscriptStat.sig && !isRacyStat(postTranscriptStat)) {
            transcriptStat = preTranscriptStat;
          }
        }
        transcriptText = fileText || rawMeeting.transcript || '';
      } else {
        transcriptText = rawMeeting.transcript || '';
      }
    }
    if (includeTranscript) {
      hydrated.transcript = transcriptText;
    }

    if (wantsTextLanguage) {
      if (!transcriptText) {
        hydrated.textLanguage = null;
      } else if (safeTranscriptPath && transcriptStat) {
        const cacheKey = buildTextLanguageCacheKey(
          safeTranscriptPath,
          transcriptStat,
          hashTranscriptTextLF(transcriptText),
          rawMeeting.language,
        );
        const cached = getCachedTextLanguage(cacheKey);
        if (!cached.hit) {
          return null;
        }
        hydrated.textLanguage = cached.textLanguage;
      } else {
        return null;
      }
    }

    if (includeSummary) {
      const summaryPath = summary && typeof summary.markdownPath === 'string' ? summary.markdownPath : null;
      const safeSummaryPath = summaryPath
        ? await resolveAccessibleRecordingsFileAsync(recordingsDir, summaryPath, ['.md'])
        : null;
      hydrated.summary = safeSummaryPath ? await readUtf8TextFileNormalized(safeSummaryPath) : '';

      if (summary && summary.sourceTranscriptHash) {
        hydrated.summaryStale = summary.sourceTranscriptHash !== sha256Text(transcriptText || '');
      } else {
        hydrated.summaryStale = false;
      }
    }

    if (includeCaptions) {
      const captionInfo = await inspectMeetingCaptionsAsync(recordingsDir, rawMeeting, transcriptText || '');
      Object.assign(hydrated, captionInfo);
    }

    // Re-verify both mutation generation and meetings.json stat identity after
    // async hydration; if anything changed mid-read, discard and fall back to
    // the locked Python path so callers never observe a mixed-version meeting (M9).
    if (activeMutations > 0 || mutationEpoch !== startEpoch) {
      return null;
    }
    const postHydrateStat = statMetadataFileSync(metadataFile);
    if (!postHydrateStat || postHydrateStat.sig !== entry.sig) {
      if (listCache === entry) {
        listCache = null;
      }
      return null;
    }
    return hydrated;
  }

  async function cachePythonTextLanguageIfStable(recordingsDir, meeting, options) {
    if (!meeting || options?.wantsTextLanguage !== true || !Object.hasOwn(meeting, 'textLanguage')) {
      return;
    }
    if (typeof meeting.transcriptPath !== 'string' || !meeting.transcriptPath) {
      return;
    }
    const safeTranscriptPath = await resolveAccessibleRecordingsFileAsync(
      recordingsDir,
      meeting.transcriptPath,
      ['.md'],
    );
    if (!safeTranscriptPath) {
      return;
    }
    const preStat = await statRegularFileAsync(safeTranscriptPath);
    if (!preStat || isRacyStat(preStat)) {
      return;
    }
    const transcriptText = typeof meeting.transcript === 'string'
      ? meeting.transcript
      : await readUtf8TextFileNormalized(safeTranscriptPath);
    const postStat = await statRegularFileAsync(safeTranscriptPath);
    if (!postStat || postStat.sig !== preStat.sig || isRacyStat(postStat)) {
      return;
    }
    const cacheKey = buildTextLanguageCacheKey(
      safeTranscriptPath,
      preStat,
      hashTranscriptTextLF(transcriptText),
      meeting.language,
    );
    setCachedTextLanguage(cacheKey, meeting.textLanguage ?? null);
  }

  function getMeetingViaPython(recordingsDir, trimmedId, options = {}) {
    const wantsTextLanguage = options.wantsTextLanguage === true;
    const includeTranscript = options.includeTranscript !== false;
    const includeSummary = options.includeSummary !== false;
    const includeCaptions = options.includeCaptions !== false;
    const cliArgs = ['--recordings-dir', recordingsDir, 'get'];
    if (!includeTranscript) cliArgs.push('--no-transcript');
    if (!includeSummary) cliArgs.push('--no-summary');
    if (!includeCaptions) cliArgs.push('--no-captions');
    cliArgs.push('--', trimmedId);

    return afterLibraryCommands(() => new Promise((resolve, reject) => {
      const python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', cliArgs), {
        cwd: pythonConfig.backendPath,
      });

      const processOutput = collectPythonProcessOutput(python, { jsonResult: true });

      python.on('close', (code) => {
        try {
          processOutput.assertStdoutWithinLimit();
        } catch (error) {
          reject(error);
          return;
        }

        if (code === 0) {
          try {
            const meeting = JSON.parse(processOutput.getStdout());
            resolve(meeting);
          } catch (e) {
            reject(new Error(`Failed to parse meeting: ${e.message}`));
          }
        } else {
          const errorMsg = processOutput.getStderr().trim() || 'Meeting not found';
          reject(new Error(errorMsg));
        }
      });
      python.on('error', reject);
    })).then(async (meeting) => {
      if (wantsTextLanguage && activeMutations === 0) {
        await cachePythonTextLanguageIfStable(recordingsDir, meeting, { wantsTextLanguage });
      }
      return meeting;
    });
  }

  // `textLanguage: true` asks for the language of the transcript's words. The fast path reuses
  // exact cached Python results keyed by transcript stat + hash + language, falling back to Python on miss.
  function getMeeting(meetingId, options) {
    const trimmedId = String(meetingId || '').trim();
    const wantsTextLanguage = options?.textLanguage === true;
    const includeTranscript = options?.includeTranscript !== false;
    const includeSummary = options?.includeSummary !== false;
    const includeCaptions = options?.includeCaptions !== false;
    const readOptions = { wantsTextLanguage, includeTranscript, includeSummary, includeCaptions };
    const recordingsDir = path.join(app.getPath('userData'), 'recordings');
    const metadataFile = path.join(recordingsDir, 'meetings.json');
    const canTryFastPath = activeMutations === 0 && Boolean(trimmedId);
    const statInfo = canTryFastPath ? statMetadataFileSync(metadataFile) : null;

    const flagsKey = `${wantsTextLanguage ? 1 : 0}${includeTranscript ? 1 : 0}${includeSummary ? 1 : 0}${includeCaptions ? 1 : 0}`;
    const inflightKey = `${recordingsDir}\0${trimmedId}\0${mutationEpoch}\0${statInfo ? statInfo.sig : ''}\0${flagsKey}`;
    const existing = inFlightGetByKey.get(inflightKey);
    if (existing) {
      return existing.then((meeting) => projectGetMeetingResult(meeting, readOptions));
    }

    let basePromise;
    if (!statInfo) {
      basePromise = getMeetingViaPython(recordingsDir, trimmedId, readOptions);
    } else {
      basePromise = getMeetingFastPath(recordingsDir, trimmedId, statInfo, readOptions)
        .catch(() => null)
        .then((hydrated) => {
          if (hydrated) {
            return hydrated;
          }
          return getMeetingViaPython(recordingsDir, trimmedId, readOptions);
        });
    }

    inFlightGetByKey.set(inflightKey, basePromise);
    const cleanup = () => {
      if (inFlightGetByKey.get(inflightKey) === basePromise) {
        inFlightGetByKey.delete(inflightKey);
      }
    };
    basePromise.then(cleanup, cleanup);
    return basePromise.then((meeting) => projectGetMeetingResult(meeting, readOptions));
  }

  function registerIpc(ipcMain) {
    registerMeetingIpc(ipcMain, {
      app, path, pythonConfig, spawnTrackedPython, getBackendModuleArgs, collectPythonProcessOutput,
      assertTrustedRendererSender, beforeDeleteMeeting, afterDeleteMeeting,
      afterUpdateMeeting, trackMutation, notifyMeetingsMutated, enqueueMeetingUpdate,
      scanRecordings, listMeetings, getMeeting, getMeetingMeta, getLibraryAttention, runLibraryCommand, endWhenItHangs, afterLibraryCommands, libraryActions,
    });
    registerRecentlyDeletedIpc(ipcMain, {
      app, path, fs, assertTrustedRendererSender, runLibraryCommand, libraryActions,
      whenLibraryIsIdle, getMutationEpoch: () => mutationEpoch, trackMutation, notifyMeetingsMutated, onRecordingRestored,
    });
  }

  function updateMeetingAiMetadata(meetingId, rawUpdates = {}, registerProcess = null) {
    const updates = validateAiMetadataPaths(rawUpdates || {});
    if (!meetingId) {
      return Promise.reject(new Error('update-meeting-ai requires a meetingId'));
    }

    const recordingsDir = path.join(app.getPath('userData'), 'recordings');
    const args = [
      '--recordings-dir', recordingsDir,
      'update-ai',
    ];

    if (Object.prototype.hasOwnProperty.call(updates, 'diarization')) {
      if (updates.diarization === null) {
        args.push('--clear-diarization');
      } else {
        args.push('--diarization-json', JSON.stringify(updates.diarization));
      }
    }

    if (Object.prototype.hasOwnProperty.call(updates, 'summary')) {
      if (updates.summary === null) {
        args.push('--clear-summary');
      } else {
        args.push('--summary-json', JSON.stringify(updates.summary));
      }
    }
    args.push('--', String(meetingId));

    return trackMutation(() => new Promise((resolve, reject) => {
      let python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', args), {
        cwd: pythonConfig.backendPath,
      });
      if (typeof registerProcess === 'function') {
        python = registerProcess(python);
      } else {
        endWhenItHangs(python, reject);
      }

      const processOutput = collectPythonProcessOutput(python, { jsonResult: true });

      python.on('close', (code) => {
        try {
          processOutput.assertStdoutWithinLimit();
        } catch (error) {
          reject(error);
          return;
        }

        if (code === 0) {
          try {
            const updatedAiMeeting = JSON.parse(processOutput.getStdout());
            notifyMeetingsMutated({ action: 'update-ai', meeting: updatedAiMeeting });
            resolve(updatedAiMeeting);
          } catch (e) {
            reject(new Error(`Failed to parse updated AI meeting metadata: ${e.message}`));
          }
        } else {
          reject(new Error(processOutput.getStderr().trim() || 'Failed to update AI meeting metadata'));
        }
      });

      python.on('error', (err) => reject(err));
    }));
  }

  const TRANSCRIPTION_REQUEST_KEYS = [
    'schemaVersion',
    'attemptId',
    'engine',
    'modelId',
    'artifactRevision',
    'adapterId',
    'runtimeLockId',
    'language',
    'boundaryPolicy',
    'modelSize',
  ];

  const TRANSCRIPTION_RESULT_KEYS = [
    ...TRANSCRIPTION_REQUEST_KEYS,
    'device',
    'computeType',
    'transcriptHash',
    // Parakeet v3 auto-detection provenance; meeting_manager validates both.
    'detectedLanguage',
    'languageSource',
    // Only a part of the recording could be read for this transcript.
    'partlyReadable',
    'unreadableSeconds',
  ];

  function boundedRecord(value, keys) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    const bounded = {};
    for (const key of keys) {
      if (value[key] != null && value[key] !== '') {
        bounded[key] = value[key];
      }
    }
    return Object.keys(bounded).length ? bounded : null;
  }

  /** What a request, and what a result has besides the keys of every engine. */
  const ENGINE_KEYS = new Map([
    ['qwen3-asr', { request: ['runtimeId', 'variant', 'device', 'contextTerms'], result: ['runtimeId', 'variant'] }],
    ['tinyasr', { request: ['variant'], result: ['variant'] }],
  ]);

  function boundedTranscriptionRecord(value) {
    return boundedRecord(value, [...TRANSCRIPTION_REQUEST_KEYS, ...(ENGINE_KEYS.get(value?.engine)?.request || [])]);
  }

  function boundedTranscriptionResult(value) {
    return boundedRecord(value, [...TRANSCRIPTION_RESULT_KEYS, ...(ENGINE_KEYS.get(value?.engine)?.result || [])]);
  }

  function runMeetingManagerCommand(args, registerProcess = null) {
    const recordingsDir = path.join(app.getPath('userData'), 'recordings');
    // Whoever registers the process has a time limit of its own, and waits before that begins.
    const start = registerProcess ? (run) => run() : afterLibraryCommands;
    return trackMutation(() => start(() => new Promise((resolve, reject) => {
      let python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
        '--recordings-dir', recordingsDir,
        ...args,
      ]), { cwd: pythonConfig.backendPath });
      if (typeof registerProcess === 'function') python = registerProcess(python);
      else endWhenItHangs(python, reject);
      const processOutput = collectPythonProcessOutput(python, { jsonResult: true });
      python.on('close', (code) => {
        try {
          processOutput.assertStdoutWithinLimit();
        } catch (error) {
          reject(error);
          return;
        }
        if (code !== 0) {
          reject(new Error(processOutput.getStderr().trim() || 'Meeting manager command failed'));
          return;
        }
        try {
          resolve(JSON.parse(processOutput.getStdout()));
        } catch (error) {
          reject(new Error(`Failed to parse meeting manager result: ${error.message}`));
        }
      });
      python.on('error', reject);
    })));
  }

  function stageTranscriptionRequest(meetingId, request, guards = {}) {
    const bounded = boundedTranscriptionRecord(request);
    if (!meetingId || !bounded) {
      return Promise.reject(new Error('stage-transcription-request requires a meeting and bounded request'));
    }
    return runMeetingManagerCommand([
      'stage-transcription-request',
      '--request-json', JSON.stringify(bounded),
      '--cancel-generation', String(guards.cancelGeneration || 0),
      '--delete-generation', String(guards.deleteGeneration || 0),
      '--', String(meetingId),
    ]).then((result) => {
      notifyMeetingsMutated({ action: 'updated', meetingId: String(meetingId) });
      return result;
    });
  }

  function excludeIncompleteTranscription(meetingId) {
    if (!meetingId) {
      return Promise.reject(new Error('exclude-incomplete-transcription requires a meeting'));
    }
    return runMeetingManagerCommand([
      'exclude-incomplete-transcription', '--', String(meetingId),
    ]).then((result) => {
      notifyMeetingsMutated({ action: 'exclude-incomplete', meetingId: String(meetingId) });
      return result;
    });
  }

  function failTranscriptionAttempt(meetingId, attemptId, errorMessage, registerProcess = null) {
    if (!meetingId || !attemptId) {
      return Promise.reject(new Error('fail-transcription-attempt requires a meeting and attempt'));
    }
    return runMeetingManagerCommand([
      'fail-transcription-attempt',
      `--attempt-id=${attemptId}`,
      `--error=${String(errorMessage || 'Transcription failed.').slice(0, 500)}`,
      '--', String(meetingId),
    ], registerProcess).then((result) => {
      notifyMeetingsMutated({ action: 'fail-transcription', meetingId: String(meetingId) });
      return result;
    });
  }

  function commitTranscriptionAttempt(meetingId, payload = {}, registerProcess = null) {
    const bounded = boundedTranscriptionResult(payload.result);
    if (!meetingId || !payload.attemptId || !payload.candidatePath || !bounded) {
      return Promise.reject(new Error('commit-transcription-attempt requires a candidate and bounded result'));
    }
    const args = [
      'commit-transcription-attempt',
      `--attempt-id=${payload.attemptId}`,
      '--candidate', String(payload.candidatePath),
      '--result-json', JSON.stringify(bounded),
      '--cancel-generation', String(payload.cancelGeneration || 0),
      '--delete-generation', String(payload.deleteGeneration || 0),
    ];
    if (payload.captionsCandidatePath) {
      args.push('--captions-candidate', String(payload.captionsCandidatePath));
    }
    if (payload.replacementStamp) {
      args.push(`--replacement-stamp=${payload.replacementStamp}`);
    }
    args.push('--', String(meetingId));
    return runMeetingManagerCommand(args, registerProcess).then((result) => {
      notifyMeetingsMutated({ action: 'commit-transcription', meetingId: String(meetingId), meeting: result });
      return result;
    }, (error) => {
      throw isTranscriptChangedRefusal(error) ? createTranscriptChangedError() : error;
    });
  }

  /** Notes that the transcript of this attempt may be in another language than the chosen one. */
  function saveLanguageDoubt(meetingId, attemptId, registerProcess = null) {
    return runMeetingManagerCommand([
      'update', '--language-doubt=yes', `--expected-transcription-attempt-id=${attemptId}`, '--', String(meetingId),
    ], registerProcess).then((result) => {
      notifyMeetingsMutated({ action: 'update', meeting: result });
      return result;
    });
  }

  return {
    addMeetingToHistory,
    updateMeetingAiMetadata,
    stageTranscriptionRequest,
    excludeIncompleteTranscription,
    commitTranscriptionAttempt,
    failTranscriptionAttempt,
    saveLanguageDoubt,
    boundedTranscriptionRecord,
    boundedTranscriptionResult,
    waitForLibraryCommands,
    isRecordingsScanInProgress,
    scanRecordings,
    listMeetings,
    getMeeting,
    getMeetingMeta,
    registerIpc,
  };
}

/**
 * Convenience wiring helper: build the client and register its IPC handlers.
 * Returns the client so callers can reach `addMeetingToHistory`.
 */
function registerMeetingManagerClient(ipcMain, deps) {
  const client = createMeetingManagerClient(deps);
  client.registerIpc(ipcMain);
  return client;
}

module.exports = { createMeetingManagerClient, registerMeetingManagerClient };
