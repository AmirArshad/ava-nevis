'use strict';

const crypto = require('crypto');
const { normalizeTagsFilter } = require('../renderer/tag-helpers');

/**
 * Main-process SQLite FTS5 history search service for AvaNevis.
 *
 * Owns the derived index path under `app.getPath('userData')/search/`,
 * serializes sync/query/rebuild invocations against `search.cli`, tracks
 * `dirtyGeneration` across concurrent meeting mutations, and registers IPC.
 */

const VALID_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?$/;
const MAX_SEARCH_CACHE_ENTRIES = 32;
const RACY_MTIME_WINDOW_MS = 25;
const SCAN_STAT_CONCURRENCY = 32;

function cloneSearchResult(value) {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

function formatStatSignature(st, { rejectSymlink = false, nowMs = Date.now() } = {}) {
  if (!st) {
    return { key: '0', racy: false, exists: false };
  }
  if (rejectSymlink && typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
    return { key: 'symlink', racy: true, exists: true };
  }
  const mtimeMs = typeof st.mtimeNs === 'bigint'
    ? Number(st.mtimeNs / 1_000_000n)
    : Number(st.mtimeMs || 0);
  const key = `1:${st.mtimeNs ?? st.mtimeMs}:${st.ctimeNs ?? st.ctimeMs}:${st.size ?? 0}:${st.ino ?? 0}`;
  const racy = Math.abs(nowMs - mtimeMs) < RACY_MTIME_WINDOW_MS;
  return { key, racy, exists: true };
}

async function statPathSignatureAsync(fs, targetPath, { rejectSymlink = false, nowMs = Date.now() } = {}) {
  const fsp = fs?.promises;
  const asyncStat = typeof fsp?.lstat === 'function'
    ? fsp.lstat.bind(fsp)
    : (typeof fsp?.stat === 'function' ? fsp.stat.bind(fsp) : null);
  if (asyncStat) {
    try {
      const st = await asyncStat(targetPath, { bigint: true });
      return formatStatSignature(st, { rejectSymlink, nowMs });
    } catch (_err) {
      return { key: '0', racy: false, exists: false };
    }
  }
  const statFn = typeof fs?.lstatSync === 'function'
    ? fs.lstatSync.bind(fs)
    : (typeof fs?.statSync === 'function' ? fs.statSync.bind(fs) : null);
  if (!statFn) {
    return { key: 'u', racy: false, exists: false };
  }
  try {
    const st = statFn(targetPath, { bigint: true });
    return formatStatSignature(st, { rejectSymlink, nowMs });
  } catch (_err) {
    return { key: '0', racy: false, exists: false };
  }
}

async function runBoundedPool(items, concurrency, worker) {
  if (!items.length) return;
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (nextIdx < items.length) {
      const current = nextIdx;
      nextIdx += 1;
      await worker(items[current]);
    }
  });
  await Promise.all(runners);
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function normalizeOptionalDate(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || !VALID_ISO_DATE_RE.test(raw)) {
    return null;
  }
  return raw;
}

/**
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {typeof import('path')} deps.path
 * @param {typeof import('fs')} deps.fs
 * @param {object} deps.pythonConfig
 * @param {Function} deps.spawnTrackedPython
 * @param {Function} deps.getBackendModuleArgs
 * @param {Function} deps.collectPythonProcessOutput
 * @param {Function} deps.assertTrustedRendererSender
 * @param {Function} [deps.getRecordingsDir]
 * @param {Function} [deps.isQuitCommitted]
 * @param {Function} [deps.terminateProcessBestEffort]
 * @param {number} [deps.commandTimeoutMs] For a search in an index that is up to date.
 * @param {number} [deps.syncTimeoutMs] For a command that can build the whole index.
 */
function createHistorySearchService(deps) {
  const {
    app,
    path,
    fs,
    pythonConfig,
    spawnTrackedPython,
    getBackendModuleArgs,
    collectPythonProcessOutput,
    assertTrustedRendererSender,
    getRecordingsDir = () => path.join(app.getPath('userData'), 'recordings'),
    isQuitCommitted = () => false,
    terminateProcessBestEffort = async (proc) => proc?.kill?.(),
    commandTimeoutMs = 30 * 1000,
    syncTimeoutMs = 10 * 60 * 1000,
  } = deps;

  let dirty = true;
  let dirtyGeneration = 1;
  // null, 'wanted' or 'done'. Once in a run: a slow computer must not build the index for every question.
  let repair = null;
  let lastSyncedDiskKey = null;
  let queueTail = Promise.resolve();
  let activeQueuedOps = 0;
  let backgroundSyncScheduled = false;
  let inFlightSync = null;
  let inFlightDiskScan = null;
  const inFlightSearches = new Map();
  const searchResultCache = new Map();
  const lingeringProcesses = new Set();

  function retainProcessUntilExit(proc) {
    lingeringProcesses.add(proc);
    proc.once('close', () => lingeringProcesses.delete(proc));
  }

  function getSearchDir() {
    return path.join(app.getPath('userData'), 'search');
  }

  function getIndexPath() {
    return path.join(getSearchDir(), 'history-index.sqlite');
  }

  async function scanAuthoritativeFilesFingerprintAsync(recordingsDir) {
    const fsp = fs?.promises;
    const asyncReaddir = typeof fsp?.readdir === 'function' ? fsp.readdir.bind(fsp) : null;
    const asyncStat = typeof fsp?.lstat === 'function'
      ? fsp.lstat.bind(fsp)
      : (typeof fsp?.stat === 'function' ? fsp.stat.bind(fsp) : null);

    if (!asyncReaddir || !asyncStat) {
      return { key: 'u', racy: false };
    }

    const nowMs = Date.now();
    const candidateFiles = [];
    const records = [];
    let racy = false;

    const visitDir = async (dirPath, relPrefix, depth) => {
      let entries;
      try {
        entries = await asyncReaddir(dirPath, { withFileTypes: true });
      } catch (_err) {
        return;
      }
      const subdirs = [];
      for (const entry of entries) {
        const name = entry && entry.name ? String(entry.name) : '';
        if (!name) continue;
        const lower = name.toLowerCase();
        const fullPath = path.join(dirPath, name);
        const relKey = relPrefix ? `${relPrefix}/${lower}` : lower;

        if (typeof entry.isDirectory === 'function' && entry.isDirectory()) {
          if (depth < 1 && !name.startsWith('.') && !lower.endsWith('.capture')) {
            subdirs.push({ fullPath, relKey });
          }
          continue;
        }
        const isAuthFile = lower.endsWith('.md') || (lower.endsWith('.json') && lower !== 'meetings.json');
        if (!isAuthFile) continue;
        candidateFiles.push({ fullPath, relKey });
      }
      for (const sub of subdirs) {
        await visitDir(sub.fullPath, sub.relKey, depth + 1);
      }
    };

    await visitDir(recordingsDir, '', 0);

    await runBoundedPool(candidateFiles, SCAN_STAT_CONCURRENCY, async ({ fullPath, relKey }) => {
      try {
        const st = await asyncStat(fullPath, { bigint: true });
        if (!st) return;
        if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
          records.push(`${relKey}\x00L\x000\x000\x000\x000`);
          return;
        }
        if (typeof st.isFile === 'function' && !st.isFile()) {
          return;
        }
        const mtimeNs = st.mtimeNs ?? st.mtimeMs ?? 0;
        const ctimeNs = st.ctimeNs ?? st.ctimeMs ?? 0;
        const mtimeMs = typeof st.mtimeNs === 'bigint'
          ? Number(st.mtimeNs / 1_000_000n)
          : Number(st.mtimeMs || 0);
        if (Math.abs(nowMs - mtimeMs) < RACY_MTIME_WINDOW_MS) {
          racy = true;
        }
        records.push(`${relKey}\x00F\x00${mtimeNs}\x00${ctimeNs}\x00${st.size ?? 0}\x00${st.ino ?? 0}`);
      } catch (_err) {
        // File disappeared mid-scan; treat as racy so caller re-checks.
        racy = true;
      }
    });

    records.sort();
    const hash = crypto.createHash('sha256');
    for (const rec of records) {
      hash.update(rec);
      hash.update('\n');
    }
    return {
      key: `${records.length}:${hash.digest('hex').slice(0, 24)}`,
      racy,
    };
  }

  function readRecordingsDiskFingerprintAsync({ fresh = false } = {}) {
    if (!fresh && inFlightDiskScan) {
      return inFlightDiskScan;
    }
    const recordingsDir = getRecordingsDir();
    const scanPromise = (async () => {
      const nowMs = Date.now();
      const [dirSig, metaSig, filesSig] = await Promise.all([
        statPathSignatureAsync(fs, recordingsDir, { nowMs }),
        statPathSignatureAsync(fs, path.join(recordingsDir, 'meetings.json'), { rejectSymlink: true, nowMs }),
        scanAuthoritativeFilesFingerprintAsync(recordingsDir),
      ]);
      return {
        key: `${dirSig.key}|${metaSig.key}|${filesSig.key}`,
        racy: dirSig.racy || metaSig.racy || filesSig.racy,
      };
    })();
    if (!fresh) {
      inFlightDiskScan = scanPromise;
      const clearInFlight = () => {
        if (inFlightDiskScan === scanPromise) {
          inFlightDiskScan = null;
        }
      };
      scanPromise.then(clearInFlight, clearInFlight);
    }
    return scanPromise;
  }

  async function readIndexFileFingerprintAsync(indexPath) {
    const nowMs = Date.now();
    const [dbSig, walSig] = await Promise.all([
      statPathSignatureAsync(fs, indexPath, { nowMs }),
      statPathSignatureAsync(fs, `${indexPath}-wal`, { nowMs }),
    ]);
    return {
      key: `${dbSig.key}|${walSig.key}`,
      racy: dbSig.racy || walSig.racy,
      exists: dbSig.exists,
    };
  }

  function clearSearchCache() {
    searchResultCache.clear();
  }

  function getCachedSearchResult(cacheKey) {
    if (!searchResultCache.has(cacheKey)) {
      return null;
    }
    const cached = searchResultCache.get(cacheKey);
    // Refresh LRU order.
    searchResultCache.delete(cacheKey);
    searchResultCache.set(cacheKey, cached);
    return cloneSearchResult(cached);
  }

  function setCachedSearchResult(cacheKey, result) {
    if (searchResultCache.has(cacheKey)) {
      searchResultCache.delete(cacheKey);
    } else if (searchResultCache.size >= MAX_SEARCH_CACHE_ENTRIES) {
      const oldestKey = searchResultCache.keys().next().value;
      if (oldestKey !== undefined) {
        searchResultCache.delete(oldestKey);
      }
    }
    searchResultCache.set(cacheKey, cloneSearchResult(result));
  }

  function markDirty() {
    dirty = true;
    dirtyGeneration += 1;
    lastSyncedDiskKey = null;
    inFlightDiskScan = null;
    clearSearchCache();
    inFlightSearches.clear();
  }

  /** After a Chat search ran out of time. It may have been repairing the index, and a sync does not see the damage. */
  function repairBeforeNextSync() {
    if (repair === null) repair = 'wanted';
  }

  function enqueueOperation(action) {
    activeQueuedOps += 1;
    const run = queueTail.catch(() => {}).then(async () => {
      try {
        if (lingeringProcesses.size) throw new Error('Previous Library operation is still stopping; please retry.');
        return await action();
      } finally {
        activeQueuedOps = Math.max(0, activeQueuedOps - 1);
      }
    });
    queueTail = run.catch(() => {});
    return run;
  }

  function runSearchCli(args, payload = null) {
    return new Promise((resolve, reject) => {
      const indexPath = getIndexPath();
      const recordingsDir = getRecordingsDir();
      const python = spawnTrackedPython(
        getBackendModuleArgs('search.cli', [
          '--recordings-dir',
          recordingsDir,
          '--index-path',
          indexPath,
          ...args,
        ]),
        { cwd: pythonConfig.backendPath },
      );

      const processOutput = collectPythonProcessOutput(python, { jsonResult: true });
      let settled = false;
      let timedOut = false;
      const finish = (callback, value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeoutHandle);
        callback(value);
      };

      const timeoutHandle = setTimeout(() => {
        void Promise.resolve(terminateProcessBestEffort(python)).catch(() => {});
        timedOut = true;
        // The next command syncs, so it has the long limit if this one was repairing the index.
        dirty = true;
        retainProcessUntilExit(python);
        finish(reject, new Error('Library search command timed out.'));
      }, args.includes('--no-sync') ? commandTimeoutMs : syncTimeoutMs);
      timeoutHandle.unref?.();

      if (payload && python.stdin) {
        python.stdin.on?.('error', () => {});
        python.stdin.end(JSON.stringify(payload));
      }
      python.on('close', (code) => {
        if (timedOut) { finish(reject, new Error('Library search command timed out.')); return; }
        try {
          processOutput.assertStdoutWithinLimit();
        } catch (error) {
          finish(reject, error);
          return;
        }

        if (code === 0) {
          try {
            finish(resolve, JSON.parse(processOutput.getStdout()));
          } catch (error) {
            finish(reject, new Error(`Failed to parse Library search output: ${error.message}`));
          }
          return;
        }

        // search/cli.py prints this prefix only for HistoryIndexBusyError.
        if (/^History index is busy:/m.test(processOutput.getStderr())) {
          finish(reject, new Error('The Library index is busy. Try again in a moment.'));
          return;
        }
        finish(reject, new Error(`Library search failed with exit code ${code}`));
      });

      python.on('error', (error) => {
        finish(reject, error);
      });
    });
  }

  // A file that could not be read is missing from the index: the next search syncs again.
  function leftUnread(result) {
    return Number(result?.unreadMeetings) > 0;
  }

  async function ensureSynced({ force = false } = {}) {
    if (isQuitCommitted()) {
      throw new Error('Cannot sync the Library index while the app is quitting.');
    }
    const genBeforeScan = dirtyGeneration;
    if (!force && inFlightSync && inFlightSync.gen === genBeforeScan && !inFlightSync.started) {
      return inFlightSync.promise;
    }
    const hasStartedSync = Boolean(!force && inFlightSync);
    const needsPreCheckScan = hasStartedSync || (!force && !dirty && activeQueuedOps === 0);
    const preCheckDisk = needsPreCheckScan
      ? await readRecordingsDiskFingerprintAsync({ fresh: hasStartedSync })
      : null;
    const genAfterScan = dirtyGeneration;
    if (!force && inFlightSync && inFlightSync.gen === genAfterScan) {
      if (!inFlightSync.started) {
        return inFlightSync.promise;
      }
      if (
        preCheckDisk
        && !preCheckDisk.racy
        && inFlightSync.diskKey !== null
        && !inFlightSync.diskRacy
        && inFlightSync.diskKey === preCheckDisk.key
      ) {
        return inFlightSync.promise;
      }
    }

    const queueWasIdle = Boolean(preCheckDisk) && !preCheckDisk.racy && activeQueuedOps === 0 && genBeforeScan === genAfterScan;
    const syncEntry = {
      gen: genAfterScan,
      started: false,
      diskKey: queueWasIdle && preCheckDisk ? preCheckDisk.key : null,
      diskRacy: queueWasIdle && preCheckDisk ? preCheckDisk.racy : false,
      promise: null,
    };
    const promise = enqueueOperation(async () => {
      syncEntry.started = true;
      const indexPath = getIndexPath();
      const preDisk = (queueWasIdle && dirtyGeneration === genAfterScan)
        ? preCheckDisk
        : await readRecordingsDiskFingerprintAsync({ fresh: true });
      syncEntry.diskKey = preDisk.key;
      syncEntry.diskRacy = preDisk.racy;
      const diskChanged = lastSyncedDiskKey === null || preDisk.key !== lastSyncedDiskKey;
      const idxSig = await readIndexFileFingerprintAsync(indexPath);
      if (!force && !dirty && !diskChanged && idxSig.exists && repair !== 'wanted') {
        return {
          indexPath,
          skipped: true,
        };
      }
      const syncGen = dirtyGeneration;
      const repairing = repair === 'wanted';
      // Used up before it runs: one that fails or runs out of time would otherwise hold up every question.
      if (repairing) repair = 'done';
      const result = await runSearchCli([repairing ? 'rebuild' : 'sync']);
      if (repairing) clearSearchCache();
      if (dirtyGeneration === syncGen) {
        const postDisk = await readRecordingsDiskFingerprintAsync({ fresh: true });
        dirty = leftUnread(result);
        lastSyncedDiskKey = preDisk.key === postDisk.key ? preDisk.key : null;
        if (result && ((result.syncedMeetings || 0) > 0 || (result.removedMeetings || 0) > 0 || result.rebuilt)) {
          clearSearchCache();
        }
      }
      return result;
    });
    syncEntry.promise = promise;
    if (!force) {
      inFlightSync = syncEntry;
      const cleanup = () => {
        if (inFlightSync === syncEntry) {
          inFlightSync = null;
        }
      };
      promise.then(cleanup, cleanup);
    }
    return promise;
  }

  function triggerBackgroundSync() {
    markDirty();
    if (isQuitCommitted() || backgroundSyncScheduled) {
      return;
    }
    backgroundSyncScheduled = true;
    const timer = setTimeout(() => {
      backgroundSyncScheduled = false;
      if (isQuitCommitted()) {
        return;
      }
      void ensureSynced().catch((error) => {
        console.warn('Background history index sync failed:', error?.message || error);
      });
    }, 50);
    timer.unref?.();
  }

  async function searchHistory(options = {}) {
    const query = typeof options.query === 'string' ? options.query.slice(0, 500).toWellFormed() : '';
    const limit = clampInt(options.limit, 50, 1, 100);
    const maxMatches = clampInt(options.maxMatches, 3, 1, 10);
    const meetingId = typeof options.meetingId === 'string' && options.meetingId.trim()
      ? options.meetingId.trim().slice(0, 120)
      : null;
    const dateFrom = normalizeOptionalDate(options.dateFrom);
    const dateTo = normalizeOptionalDate(options.dateTo);
    const rawTags = options.tags !== undefined
      ? options.tags
      : (options.tag != null && options.tag !== '' ? [options.tag] : null);
    const tags = normalizeTagsFilter(rawTags);

    const includeText = options.includeText === true;
    const searchKey = JSON.stringify(
      includeText
        ? [query, limit, maxMatches, meetingId, dateFrom, dateTo, tags, true]
        : [query, limit, maxMatches, meetingId, dateFrom, dateTo, tags],
    );
    const indexPathImmediate = getIndexPath();
    const genBeforeScan = dirtyGeneration;

    // Coalesce callers that arrive before an in-flight search starts its authoritative
    // pre-scan without scanning disk twice; once a search has started, require a matching
    // non-racy disk fingerprint so external edits/deletions never receive pre-edit results.
    let diskNow = null;
    let idxImmediate = null;
    let genNow = genBeforeScan;
    const inflightKey = `${genBeforeScan}\0${searchKey}`;
    const existingBeforeScan = inFlightSearches.get(inflightKey);
    if (existingBeforeScan && existingBeforeScan.gen === genBeforeScan && !existingBeforeScan.started) {
      return existingBeforeScan.promise.then(cloneSearchResult);
    }

    if (!dirty || existingBeforeScan) {
      [diskNow, idxImmediate] = await Promise.all([
        readRecordingsDiskFingerprintAsync({ fresh: Boolean(existingBeforeScan) }),
        readIndexFileFingerprintAsync(indexPathImmediate),
      ]);
      genNow = dirtyGeneration;

      if (
        !dirty
        && genBeforeScan === genNow
        && !diskNow.racy
        && lastSyncedDiskKey !== null
        && diskNow.key === lastSyncedDiskKey
        && idxImmediate.exists
        && !idxImmediate.racy
      ) {
        const cacheKey = `${genNow}\0${diskNow.key}\0${idxImmediate.key}\0${searchKey}`;
        const hit = getCachedSearchResult(cacheKey);
        if (hit !== null) {
          return hit;
        }
      }

      const existingAfterScan = inFlightSearches.get(`${genNow}\0${searchKey}`);
      if (existingAfterScan && existingAfterScan.gen === genNow) {
        if (!existingAfterScan.started) {
          return existingAfterScan.promise.then(cloneSearchResult);
        }
        if (
          !diskNow.racy
          && existingAfterScan.diskKey !== null
          && !existingAfterScan.diskRacy
          && existingAfterScan.diskKey === diskNow.key
        ) {
          return existingAfterScan.promise.then(cloneSearchResult);
        }
      }
    }

    const activeInflightKey = `${genNow}\0${searchKey}`;
    const queueWasIdle = Boolean(diskNow) && !diskNow.racy && activeQueuedOps === 0 && genBeforeScan === genNow;
    const searchEntry = {
      gen: genNow,
      started: false,
      diskKey: queueWasIdle && diskNow ? diskNow.key : null,
      diskRacy: queueWasIdle && diskNow ? diskNow.racy : false,
      promise: null,
    };
    const runPromise = enqueueOperation(async () => {
      searchEntry.started = true;
      const indexPath = getIndexPath();
      const syncGen = dirtyGeneration;
      const canReuseInitialScan = queueWasIdle && syncGen === genNow && indexPath === indexPathImmediate;
      const preDisk = canReuseInitialScan ? diskNow : await readRecordingsDiskFingerprintAsync({ fresh: true });
      const preIdx = canReuseInitialScan ? idxImmediate : await readIndexFileFingerprintAsync(indexPath);
      searchEntry.diskKey = preDisk.key;
      searchEntry.diskRacy = preDisk.racy;
      const diskChanged = lastSyncedDiskKey === null || preDisk.key !== lastSyncedDiskKey;
      const shouldSync = dirty || diskChanged || !preIdx.exists;

      if (!shouldSync && !preDisk.racy && !preIdx.racy) {
        const cacheKey = `${syncGen}\0${preDisk.key}\0${preIdx.key}\0${searchKey}`;
        const hit = getCachedSearchResult(cacheKey);
        if (hit !== null) {
          return hit;
        }
      }

      const args = [
        'search',
        '--stdin-json',
        '--limit',
        String(limit),
        '--max-matches',
        String(maxMatches),
      ];
      if (!includeText) {
        args.push('--no-text');
      }
      if (meetingId) {
        args.push('--meeting-id', meetingId);
      }
      if (dateFrom) {
        args.push('--date-from', dateFrom);
      }
      if (dateTo) {
        args.push('--date-to', dateTo);
      }
      if (tags.length > 0) {
        args.push('--tags', tags.join(','));
      }
      if (!shouldSync) {
        args.push('--no-sync');
      }

      const result = await runSearchCli(args, { query, ...(tags.length > 0 ? { tags } : {}) });
      if (dirtyGeneration !== syncGen) throw new Error('The Library changed while searching; please retry.');
      const [postDisk, postIdx] = await Promise.all([
        readRecordingsDiskFingerprintAsync({ fresh: true }),
        readIndexFileFingerprintAsync(indexPath),
      ]);
      if (shouldSync && dirtyGeneration === syncGen) {
        dirty = leftUnread(result);
        lastSyncedDiskKey = preDisk.key === postDisk.key ? preDisk.key : null;
      }
      if (
        dirtyGeneration === syncGen
        && !dirty
        && !preDisk.racy
        && !postDisk.racy
        && preDisk.key === postDisk.key
        && lastSyncedDiskKey === postDisk.key
        && postIdx.exists
        && !postIdx.racy
      ) {
        const cacheKey = `${syncGen}\0${postDisk.key}\0${postIdx.key}\0${searchKey}`;
        setCachedSearchResult(cacheKey, result);
      }
      return result;
    });

    searchEntry.promise = runPromise;
    inFlightSearches.set(activeInflightKey, searchEntry);
    const cleanup = () => {
      if (inFlightSearches.get(activeInflightKey) === searchEntry) {
        inFlightSearches.delete(activeInflightKey);
      }
    };
    runPromise.then(cleanup, cleanup);
    return runPromise.then(cloneSearchResult);
  }

  function registerIpc(ipcMain) {
    ipcMain.handle('search-history', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      return searchHistory(options || {});
    });
  }

  return {
    getIndexPath,
    enqueueOperation,
    retainProcessUntilExit,
    getGeneration: () => dirtyGeneration,
    getSearchDir,
    markDirty,
    repairBeforeNextSync,
    triggerBackgroundSync,
    ensureSynced,
    searchHistory,
    registerIpc,
    isDirty: () => dirty,
  };
}

module.exports = { createHistorySearchService };
