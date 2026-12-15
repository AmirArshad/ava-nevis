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

function cloneSearchResult(value) {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value));
}

function statPathSignature(fs, targetPath, { rejectSymlink = false } = {}) {
  const statFn = typeof fs?.lstatSync === 'function'
    ? fs.lstatSync.bind(fs)
    : (typeof fs?.statSync === 'function' ? fs.statSync.bind(fs) : null);
  if (!statFn) {
    return { key: 'u', racy: false };
  }
  try {
    const st = statFn(targetPath, { bigint: true });
    if (!st) {
      return { key: '0', racy: false };
    }
    if (rejectSymlink && typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      return { key: 'symlink', racy: true };
    }
    const mtimeMs = typeof st.mtimeNs === 'bigint'
      ? Number(st.mtimeNs / 1_000_000n)
      : Number(st.mtimeMs || 0);
    const key = `1:${st.mtimeNs ?? st.mtimeMs}:${st.ctimeNs ?? st.ctimeMs}:${st.size ?? 0}:${st.ino ?? 0}`;
    const racy = Math.abs(Date.now() - mtimeMs) < RACY_MTIME_WINDOW_MS;
    return { key, racy };
  } catch (_err) {
    return { key: '0', racy: false };
  }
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
 * @param {number} [deps.commandTimeoutMs]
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
  } = deps;

  let dirty = true;
  let dirtyGeneration = 1;
  let lastSyncedDiskKey = null;
  let queueTail = Promise.resolve();
  let backgroundSyncScheduled = false;
  let inFlightSync = null;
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

  function scanAuthoritativeFilesFingerprint(recordingsDir) {
    if (typeof fs?.readdirSync !== 'function') {
      return { key: 'u', racy: false };
    }
    const statFn = typeof fs?.lstatSync === 'function'
      ? fs.lstatSync.bind(fs)
      : (typeof fs?.statSync === 'function' ? fs.statSync.bind(fs) : null);
    if (!statFn) {
      return { key: 'u', racy: false };
    }
    const nowMs = Date.now();
    const records = [];
    let racy = false;

    const visitDir = (dirPath, relPrefix, depth) => {
      let entries;
      try {
        entries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch (_err) {
        return;
      }
      for (const entry of entries) {
        const name = entry && entry.name ? String(entry.name) : '';
        if (!name) continue;
        const lower = name.toLowerCase();
        const fullPath = path.join(dirPath, name);
        const relKey = relPrefix ? `${relPrefix}/${lower}` : lower;

        if (typeof entry.isDirectory === 'function' && entry.isDirectory()) {
          if (depth < 1 && !name.startsWith('.') && !lower.endsWith('.capture')) {
            visitDir(fullPath, relKey, depth + 1);
          }
          continue;
        }
        const isAuthFile = lower.endsWith('.md') || (lower.endsWith('.json') && lower !== 'meetings.json');
        if (!isAuthFile) continue;

        try {
          const st = statFn(fullPath, { bigint: true });
          if (!st) continue;
          if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
            records.push(`${relKey}\x00L\x000\x000\x000`);
            continue;
          }
          if (typeof st.isFile === 'function' && !st.isFile()) {
            continue;
          }
          const mtimeNs = st.mtimeNs ?? st.mtimeMs ?? 0;
          const mtimeMs = typeof st.mtimeNs === 'bigint'
            ? Number(st.mtimeNs / 1_000_000n)
            : Number(st.mtimeMs || 0);
          if (Math.abs(nowMs - mtimeMs) < RACY_MTIME_WINDOW_MS) {
            racy = true;
          }
          records.push(`${relKey}\x00F\x00${mtimeNs}\x00${st.size ?? 0}\x00${st.ino ?? 0}`);
        } catch (_err) {
          // File disappeared mid-scan; treat as racy so caller re-checks.
          racy = true;
        }
      }
    };

    visitDir(recordingsDir, '', 0);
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

  function readRecordingsDiskFingerprint() {
    const recordingsDir = getRecordingsDir();
    const dirSig = statPathSignature(fs, recordingsDir);
    const metaSig = statPathSignature(fs, path.join(recordingsDir, 'meetings.json'), { rejectSymlink: true });
    const filesSig = scanAuthoritativeFilesFingerprint(recordingsDir);
    return {
      key: `${dirSig.key}|${metaSig.key}|${filesSig.key}`,
      racy: dirSig.racy || metaSig.racy || filesSig.racy,
    };
  }

  function readIndexFileFingerprint(indexPath) {
    const dbSig = statPathSignature(fs, indexPath);
    const walSig = statPathSignature(fs, `${indexPath}-wal`);
    return {
      key: `${dbSig.key}|${walSig.key}`,
      racy: dbSig.racy || walSig.racy,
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
    clearSearchCache();
    inFlightSearches.clear();
  }

  function enqueueOperation(action) {
    const run = queueTail.catch(() => {}).then(() => {
      if (lingeringProcesses.size) throw new Error('Previous history operation is still stopping; please retry.');
      return action();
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
        retainProcessUntilExit(python);
        finish(reject, new Error('History search command timed out.'));
      }, commandTimeoutMs);
      timeoutHandle.unref?.();

      if (payload && python.stdin) {
        python.stdin.on?.('error', () => {});
        python.stdin.end(JSON.stringify(payload));
      }
      python.on('close', (code) => {
        if (timedOut) { finish(reject, new Error('History search command timed out.')); return; }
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
            finish(reject, new Error(`Failed to parse history search output: ${error.message}`));
          }
          return;
        }

        finish(reject, new Error(`History search failed with exit code ${code}`));
      });

      python.on('error', (error) => {
        finish(reject, error);
      });
    });
  }

  async function ensureSynced({ force = false } = {}) {
    if (isQuitCommitted()) {
      throw new Error('Cannot sync history index while the app is quitting.');
    }
    const preCheckDisk = readRecordingsDiskFingerprint();
    if (
      !force
      && inFlightSync
      && inFlightSync.gen === dirtyGeneration
      && inFlightSync.diskKey === preCheckDisk.key
    ) {
      return inFlightSync.promise;
    }

    const syncEntry = {
      gen: dirtyGeneration,
      diskKey: preCheckDisk.key,
      promise: null,
    };
    const promise = enqueueOperation(async () => {
      const indexPath = getIndexPath();
      const preDisk = readRecordingsDiskFingerprint();
      const diskChanged = lastSyncedDiskKey === null || preDisk.key !== lastSyncedDiskKey;
      if (!force && !dirty && !diskChanged && fs.existsSync(indexPath)) {
        return {
          indexPath,
          skipped: true,
        };
      }
      const syncGen = dirtyGeneration;
      const result = await runSearchCli(['sync']);
      if (dirtyGeneration === syncGen) {
        const postDisk = readRecordingsDiskFingerprint();
        dirty = false;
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
    const query = typeof options.query === 'string' ? options.query.slice(0, 500) : '';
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

    const searchKey = JSON.stringify([query, limit, maxMatches, meetingId, dateFrom, dateTo, tags]);
    const indexPathImmediate = getIndexPath();
    const diskNow = readRecordingsDiskFingerprint();
    const genNow = dirtyGeneration;

    if (
      !dirty
      && !diskNow.racy
      && lastSyncedDiskKey !== null
      && diskNow.key === lastSyncedDiskKey
      && fs.existsSync(indexPathImmediate)
    ) {
      const idxNow = readIndexFileFingerprint(indexPathImmediate);
      if (!idxNow.racy) {
        const cacheKey = `${genNow}\0${diskNow.key}\0${idxNow.key}\0${searchKey}`;
        const hit = getCachedSearchResult(cacheKey);
        if (hit !== null) {
          return hit;
        }
      }
    }

    const inflightKey = `${genNow}\0${diskNow.key}\0${searchKey}`;
    const existingSearch = inFlightSearches.get(inflightKey);
    if (existingSearch) {
      return existingSearch.then(cloneSearchResult);
    }

    const runPromise = enqueueOperation(async () => {
      const indexPath = getIndexPath();
      const syncGen = dirtyGeneration;
      const preDisk = readRecordingsDiskFingerprint();
      const diskChanged = lastSyncedDiskKey === null || preDisk.key !== lastSyncedDiskKey;
      const indexExists = fs.existsSync(indexPath);
      const shouldSync = dirty || diskChanged || !indexExists;

      if (!shouldSync && !preDisk.racy) {
        const preIdx = readIndexFileFingerprint(indexPath);
        if (!preIdx.racy) {
          const cacheKey = `${syncGen}\0${preDisk.key}\0${preIdx.key}\0${searchKey}`;
          const hit = getCachedSearchResult(cacheKey);
          if (hit !== null) {
            return hit;
          }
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
      if (dirtyGeneration !== syncGen) throw new Error('History changed while searching; please retry.');
      const postDisk = readRecordingsDiskFingerprint();
      if (shouldSync && dirtyGeneration === syncGen) {
        dirty = false;
        lastSyncedDiskKey = preDisk.key === postDisk.key ? preDisk.key : null;
      }
      if (
        dirtyGeneration === syncGen
        && !dirty
        && !preDisk.racy
        && !postDisk.racy
        && preDisk.key === postDisk.key
        && lastSyncedDiskKey === postDisk.key
        && fs.existsSync(indexPath)
      ) {
        const postIdx = readIndexFileFingerprint(indexPath);
        if (!postIdx.racy) {
          const cacheKey = `${syncGen}\0${postDisk.key}\0${postIdx.key}\0${searchKey}`;
          setCachedSearchResult(cacheKey, result);
        }
      }
      return result;
    });

    inFlightSearches.set(inflightKey, runPromise);
    const cleanup = () => {
      if (inFlightSearches.get(inflightKey) === runPromise) {
        inFlightSearches.delete(inflightKey);
      }
    };
    runPromise.then(cleanup, cleanup);
    return runPromise.then(cloneSearchResult);
  }

  async function rebuildIndex() {
    if (isQuitCommitted()) {
      throw new Error('Cannot rebuild history index while the app is quitting.');
    }
    return enqueueOperation(async () => {
      const syncGen = dirtyGeneration;
      const preDisk = readRecordingsDiskFingerprint();
      clearSearchCache();
      const result = await runSearchCli(['rebuild']);
      if (dirtyGeneration === syncGen) {
        const postDisk = readRecordingsDiskFingerprint();
        dirty = false;
        lastSyncedDiskKey = preDisk.key === postDisk.key ? preDisk.key : null;
      }
      return result;
    });
  }

  async function getIndexStatus() {
    return enqueueOperation(() => runSearchCli(['status']));
  }

  function registerIpc(ipcMain) {
    ipcMain.handle('search-history', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      return searchHistory(options || {});
    });

    ipcMain.handle('rebuild-history-index', async (event) => {
      assertTrustedRendererSender(event);
      return rebuildIndex();
    });

    ipcMain.handle('get-history-index-status', async (event) => {
      assertTrustedRendererSender(event);
      return getIndexStatus();
    });
  }

  return {
    getIndexPath,
    enqueueOperation,
    retainProcessUntilExit,
    getGeneration: () => dirtyGeneration,
    getSearchDir,
    markDirty,
    triggerBackgroundSync,
    ensureSynced,
    searchHistory,
    rebuildIndex,
    getIndexStatus,
    registerIpc,
    isDirty: () => dirty,
  };
}

module.exports = { createHistorySearchService };
