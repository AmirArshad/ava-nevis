'use strict';

const nodeFs = require('node:fs');
const { normalizeTagStrict } = require('../renderer/tag-helpers');
const { isCanonicalSpeakerKey, normalizeSpeakerName } = require('../renderer/speaker-label-helpers');
const {
  isPlainObject,
  sha256Text,
  hashTranscriptTextLF,
  publicTranscriptionProvenance,
  validateCaptionsPayloadStructure,
  cloneMeetingRecord,
} = require('./meetings/normalize-records');

const MAX_FAST_READ_METADATA_BYTES = 50 * 1024 * 1024;
const RACY_MTIME_WINDOW_MS = 25;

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
 * @param {Function} deps.appendSpawnLogBuffer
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
 * @param {Function} [deps.onMeetingsMutated] - notify derived caches (e.g. search index) on successful mutations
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
  const inFlightGetByKey = new Map();
  const {
    app,
    path,
    fs = nodeFs,
    spawnTrackedPython,
    pythonConfig,
    getBackendModuleArgs,
    collectPythonProcessOutput,
    appendSpawnLogBuffer,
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
    onScanSucceeded = () => {},
    onMeetingsMutated = () => {},
  } = deps;

  function invalidateReadCache() {
    mutationEpoch += 1;
    listCache = null;
    inFlightList = null;
    inFlightGetByKey.clear();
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
    return promise.finally(() => {
      activeMutations -= 1;
      invalidateReadCache();
    });
  }

  function notifyMeetingsMutated(detail) {
    invalidateReadCache();
    try {
      onMeetingsMutated(detail);
    } catch (_error) {
      // Derived cache notifications must never break primary persistence.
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

    return trackMutation(() => new Promise((resolve, reject) => {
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
        '--language', language || 'en',
        '--model', model || 'unknown'
      ]);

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
        args.push('--transcription-error', sanitizeTranscriptionError(transcriptionError));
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
    }));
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
    const run = previous.catch(() => {}).then(action);
    const tail = run.catch(() => {});
    meetingUpdateTailById.set(id, tail);
    void tail.finally(() => {
      if (meetingUpdateTailById.get(id) === tail) {
        meetingUpdateTailById.delete(id);
      }
    });
    return run;
  }

  /**
   * Scan recordings directory and sync with database.
   * Acquires the shared recordings-maintenance gate as `scan` when provided.
   */
  async function scanRecordings(options = {}) {
    const alreadyHoldingScan = Boolean(options && options.alreadyHoldingScan);
    if (isRecorderBusy()) {
      const error = new Error('Recording recovery scan is unavailable while a recording is active or being saved.');
      error.code = 'RECORDING_IN_PROGRESS';
      throw error;
    }
    if (recordingsScanInProgress) {
      const error = new Error('Recording recovery scan is already running.');
      error.code = 'RECORDING_SCAN_IN_PROGRESS';
      throw error;
    }

    if (recordingsMaintenanceGate && !alreadyHoldingScan) {
      const admission = await recordingsMaintenanceGate.acquire('scan');
      if (!admission.ok) {
        const error = new Error(admission.message || 'Recordings maintenance is in progress.');
        error.code = admission.code || 'RECORDINGS_MAINTENANCE_IN_PROGRESS';
        throw error;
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
      });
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
      if (typeof idKey === 'string') {
        rawById.set(idKey, item);
      }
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

  function listMeetingsViaPython(recordingsDir) {
    return new Promise((resolve, reject) => {
      const python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
        '--recordings-dir', recordingsDir,
        'list'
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
            const meetings = JSON.parse(processOutput.getStdout());
            resolve(meetings);
          } catch (e) {
            reject(new Error(`Failed to parse meetings: ${e.message}`));
          }
        } else {
          const errorMsg = processOutput.getStderr().trim() || 'Unknown error';
          reject(new Error(`Failed to list meetings: ${errorMsg}`));
        }
      });
      python.on('error', reject);
    });
  }

  function listMeetings() {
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
      return Promise.resolve(listCache.listedMeetings.map(cloneMeetingRecord));
    }

    const epoch = mutationEpoch;
    if (
      inFlightList
      && inFlightList.recordingsDir === recordingsDir
      && inFlightList.epoch === epoch
      && inFlightList.sig === (statInfo ? statInfo.sig : null)
    ) {
      return inFlightList.promise.then((meetings) => meetings.map(cloneMeetingRecord));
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
    return basePromise.then((meetings) => meetings.map(cloneMeetingRecord));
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

    let payload;
    try {
      const raw = await fs.promises.readFile(safeCaptionsPath, 'utf8');
      payload = JSON.parse(raw);
    } catch (_err) {
      return { captionsAvailable: false, captionsStatus: 'invalid' };
    }

    if (!validateCaptionsPayloadStructure(payload)) {
      return { captionsAvailable: false, captionsStatus: 'invalid' };
    }

    const expectedHash = hashTranscriptTextLF(transcriptText);
    if (payload.sourceTranscriptHash !== expectedHash) {
      return { captionsAvailable: false, captionsStatus: 'stale' };
    }

    const cues = payload.cues || [];
    if (!cues.length) {
      return { captionsAvailable: false, captionsStatus: 'missing' };
    }

    return {
      captionsAvailable: true,
      captionsStatus: 'ready',
      captionsCueCount: cues.length,
      captionsTimingPrecision: payload.timingPrecision,
    };
  }

  async function getMeetingFastPath(recordingsDir, trimmedId, statInfo) {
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
    const hydrated = publicTranscriptionProvenance(rawMeeting, { stripInlineTranscript: false });
    const safeTranscriptPath = await resolveAccessibleRecordingsFileAsync(
      recordingsDir,
      rawMeeting.transcriptPath,
      ['.md'],
    );
    const transcriptText = safeTranscriptPath ? await readUtf8TextFileNormalized(safeTranscriptPath) : '';
    if (transcriptText) {
      hydrated.transcript = transcriptText;
    } else if (rawMeeting.transcript) {
      hydrated.transcript = rawMeeting.transcript;
    } else {
      hydrated.transcript = '';
    }

    const summary = isPlainObject(rawMeeting.ai) && isPlainObject(rawMeeting.ai.summary)
      ? rawMeeting.ai.summary
      : null;
    const summaryPath = summary && typeof summary.markdownPath === 'string' ? summary.markdownPath : null;
    const safeSummaryPath = summaryPath
      ? await resolveAccessibleRecordingsFileAsync(recordingsDir, summaryPath, ['.md'])
      : null;
    hydrated.summary = safeSummaryPath ? await readUtf8TextFileNormalized(safeSummaryPath) : '';

    if (summary && summary.sourceTranscriptHash) {
      hydrated.summaryStale = summary.sourceTranscriptHash !== sha256Text(hydrated.transcript || '');
    } else {
      hydrated.summaryStale = false;
    }

    const captionInfo = await inspectMeetingCaptionsAsync(recordingsDir, rawMeeting, hydrated.transcript || '');
    Object.assign(hydrated, captionInfo);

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

  function getMeetingViaPython(recordingsDir, trimmedId) {
    return new Promise((resolve, reject) => {
      const python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
        '--recordings-dir', recordingsDir,
        'get',
        trimmedId,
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
    });
  }

  function getMeeting(meetingId) {
    const trimmedId = String(meetingId || '').trim();
    const recordingsDir = path.join(app.getPath('userData'), 'recordings');
    const metadataFile = path.join(recordingsDir, 'meetings.json');
    const statInfo = activeMutations === 0 && trimmedId ? statMetadataFileSync(metadataFile) : null;

    const inflightKey = `${recordingsDir}\0${trimmedId}\0${mutationEpoch}\0${statInfo ? statInfo.sig : ''}`;
    const existing = inFlightGetByKey.get(inflightKey);
    if (existing) {
      return existing.then((meeting) => (meeting ? cloneMeetingRecord(meeting) : meeting));
    }

    let basePromise;
    if (!statInfo) {
      basePromise = getMeetingViaPython(recordingsDir, trimmedId);
    } else {
      basePromise = getMeetingFastPath(recordingsDir, trimmedId, statInfo)
        .catch(() => null)
        .then((hydrated) => {
          if (hydrated) {
            return hydrated;
          }
          return getMeetingViaPython(recordingsDir, trimmedId);
        });
    }

    inFlightGetByKey.set(inflightKey, basePromise);
    const cleanup = () => {
      if (inFlightGetByKey.get(inflightKey) === basePromise) {
        inFlightGetByKey.delete(inflightKey);
      }
    };
    basePromise.then(cleanup, cleanup);
    return basePromise.then((meeting) => (meeting ? cloneMeetingRecord(meeting) : meeting));
  }

  function registerIpc(ipcMain) {
    ipcMain.handle('list-meetings', async () => listMeetings());

    /**
     * Get a single meeting
     */
    ipcMain.handle('get-meeting', async (event, meetingId) => getMeeting(meetingId));

    /**
     * Delete a meeting
     */
    ipcMain.handle('delete-meeting', async (event, meetingId) => {
      assertTrustedRendererSender(event);

      const id = String(meetingId || '').trim();
      if (!id) {
        throw new Error('delete-meeting requires a meetingId');
      }

      // Terminate+cancel any in-memory transcription job first so the compute
      // queue cannot write artifacts after the tombstone (PR2 delete-while-queued).
      // Failures must surface — swallowing would let delete proceed while a job
      // can still recreate transcript/sidecar files.
      // Tombstone stays until afterDeleteMeeting in finally (generation-owned;
      // may defer clear until in-flight settlement so delete IPC does not hang).
      const deletePrep = await beforeDeleteMeeting(id);

      const recordingsDir = path.join(app.getPath('userData'), 'recordings');

      try {
        return await trackMutation(() => new Promise((resolve, reject) => {
          const python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
            '--recordings-dir', recordingsDir,
            'delete',
            id
          ]), { cwd: pythonConfig.backendPath });

          let errorOutput = '';

          python.stderr.on('data', (data) => {
            errorOutput = appendSpawnLogBuffer(errorOutput, data);
          });

          python.on('close', (code) => {
            if (code === 0) {
              notifyMeetingsMutated({ action: 'delete', meetingId: id });
              resolve({ success: true });
            } else {
              const errorMsg = errorOutput.trim() || 'Unknown error';
              reject(new Error(`Failed to delete meeting: ${errorMsg}`));
            }
          });

          python.on('error', (err) => {
            reject(err);
          });
        }));
      } finally {
        try {
          await afterDeleteMeeting(id, deletePrep);
        } catch (clearError) {
          console.warn(
            'Could not clear transcription delete guard:',
            clearError && clearError.message,
          );
        }
      }
    });

    /**
     * Scan recordings directory and sync with database
     */
    ipcMain.handle('scan-recordings', async () => scanRecordings());

    /**
     * Add a meeting (called after transcription)
     */
    ipcMain.handle('add-meeting', async (event, meetingData) => {
      assertTrustedRendererSender(event);
      return addMeetingToHistory(meetingData);
    });

    ipcMain.handle('update-meeting', async (event, payload) => {
      assertTrustedRendererSender(event);

      const meetingId = payload && payload.meetingId;
      const updates = (payload && payload.updates) || {};
      if (!meetingId) {
        throw new Error('update-meeting requires a meetingId');
      }

      const recordingsDir = path.join(app.getPath('userData'), 'recordings');
      const args = [
        '--recordings-dir', recordingsDir,
        'update',
        String(meetingId),
      ];
      if (typeof updates.title === 'string') {
        args.push(`--title=${updates.title}`);
      }
      if (Object.hasOwn(updates, 'tag') && updates.tag !== undefined) {
        const normalizedTag = normalizeTagStrict(updates.tag);
        if (normalizedTag === null) {
          args.push('--clear-tag');
        } else {
          args.push('--tag', normalizedTag);
        }
      }
      if (Object.hasOwn(updates, 'speakerNames')) {
        const names = updates.speakerNames;
        const expectedHash = updates.expectedSourceTranscriptHash;
        const expectedAttempt = updates.expectedTranscriptionAttemptId;
        if (!names || typeof names !== 'object' || Array.isArray(names)
            || Object.keys(names).length > 199 || Object.entries(names).some(([speaker, name]) => (
              !isCanonicalSpeakerKey(speaker) || typeof name !== 'string' || name.length > 1024
            ))) {
          throw new Error('Invalid speaker names.');
        }
        if (typeof expectedHash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(expectedHash)) {
          throw new Error('Speaker names require the current transcript.');
        }
        const patch = Object.fromEntries(Object.entries(names)
          .map(([speaker, name]) => [speaker, normalizeSpeakerName(name)]));
        args.push('--speaker-names-json', JSON.stringify(patch), '--expected-source-transcript-hash', expectedHash);
        if (expectedAttempt !== undefined) {
          if (typeof expectedAttempt !== 'string' || expectedAttempt.length > 128 || expectedAttempt.includes('\0')) {
            throw new Error('Invalid transcription attempt.');
          }
          args.push(`--expected-transcription-attempt-id=${expectedAttempt}`);
        }
      }

      return enqueueMeetingUpdate(meetingId, () => trackMutation(() => new Promise((resolve, reject) => {
        const python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', args), {
          cwd: pythonConfig.backendPath,
        });

        const processOutput = collectPythonProcessOutput(python, { jsonResult: true });

        python.on('close', async (code) => {
          try {
            processOutput.assertStdoutWithinLimit();
          } catch (error) {
            reject(error);
            return;
          }

          if (code === 0) {
            try {
              const updatedMeeting = JSON.parse(processOutput.getStdout());
              if (!updatedMeeting) {
                reject(new Error('Meeting was not found.'));
                return;
              }
              try {
                await afterUpdateMeeting(updatedMeeting);
              } catch (syncError) {
                console.warn('afterUpdateMeeting failed:', syncError && syncError.message);
              }
              notifyMeetingsMutated({ action: 'update', meeting: updatedMeeting });
              resolve(updatedMeeting);
            } catch (e) {
              reject(new Error(`Failed to parse updated meeting: ${e.message}`));
            }
          } else {
            reject(new Error(processOutput.getStderr().trim() || 'Failed to update meeting'));
          }
        });

        python.on('error', (err) => reject(err));
      })));
    });

    ipcMain.handle('update-meeting-ai', async (event, payload) => {
      assertTrustedRendererSender(event);

      const meetingId = payload && payload.meetingId;
      const updates = (payload && payload.updates) || {};
      return updateMeetingAiMetadata(meetingId, updates);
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
      String(meetingId),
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

    return trackMutation(() => new Promise((resolve, reject) => {
      let python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', args), {
        cwd: pythonConfig.backendPath,
      });
      if (typeof registerProcess === 'function') {
        python = registerProcess(python);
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

  function boundedTranscriptionRecord(value) {
    return boundedRecord(value, value?.engine === 'qwen3-asr'
      ? [...TRANSCRIPTION_REQUEST_KEYS, 'runtimeId', 'variant', 'device', 'contextTerms']
      : TRANSCRIPTION_REQUEST_KEYS);
  }

  function boundedTranscriptionResult(value) {
    return boundedRecord(value, value?.engine === 'qwen3-asr'
      ? [...TRANSCRIPTION_RESULT_KEYS, 'runtimeId', 'variant']
      : TRANSCRIPTION_RESULT_KEYS);
  }

  function runMeetingManagerCommand(args, registerProcess = null) {
    const recordingsDir = path.join(app.getPath('userData'), 'recordings');
    return trackMutation(() => new Promise((resolve, reject) => {
      let python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
        '--recordings-dir', recordingsDir,
        ...args,
      ]), { cwd: pythonConfig.backendPath });
      if (typeof registerProcess === 'function') python = registerProcess(python);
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
    }));
  }

  function stageTranscriptionRequest(meetingId, request, guards = {}) {
    const bounded = boundedTranscriptionRecord(request);
    if (!meetingId || !bounded) {
      return Promise.reject(new Error('stage-transcription-request requires a meeting and bounded request'));
    }
    return runMeetingManagerCommand([
      'stage-transcription-request',
      String(meetingId),
      '--request-json', JSON.stringify(bounded),
      '--cancel-generation', String(guards.cancelGeneration || 0),
      '--delete-generation', String(guards.deleteGeneration || 0),
    ]);
  }

  function excludeIncompleteTranscription(meetingId) {
    if (!meetingId) {
      return Promise.reject(new Error('exclude-incomplete-transcription requires a meeting'));
    }
    return runMeetingManagerCommand([
      'exclude-incomplete-transcription',
      String(meetingId),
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
      'fail-transcription-attempt', String(meetingId),
      '--attempt-id', String(attemptId),
      '--error', String(errorMessage || 'Transcription failed.').slice(0, 500),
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
      String(meetingId),
      '--attempt-id', String(payload.attemptId),
      '--candidate', String(payload.candidatePath),
      '--result-json', JSON.stringify(bounded),
      '--cancel-generation', String(payload.cancelGeneration || 0),
      '--delete-generation', String(payload.deleteGeneration || 0),
    ];
    if (payload.captionsCandidatePath) {
      args.push('--captions-candidate', String(payload.captionsCandidatePath));
    }
    return runMeetingManagerCommand(args, registerProcess).then((result) => {
      notifyMeetingsMutated({ action: 'commit-transcription', meetingId: String(meetingId), meeting: result });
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
    boundedTranscriptionRecord,
    boundedTranscriptionResult,
    isRecordingsScanInProgress,
    scanRecordings,
    listMeetings,
    getMeeting,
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
