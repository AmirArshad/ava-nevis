'use strict';

/**
 * Local storage telemetry, safe transient-cache cleanup, and streaming ZIP64
 * user-data export service for the AvaNevis main process.
 *
 * Owns 6 IPC channels:
 * - `get-storage-usage`
 * - `open-data-folder`
 * - `clear-transient-caches`
 * - `remove-retired-whisper-cache`
 * - `export-user-data-zip`
 * - `cancel-data-export`
 */

const defaultPath = require('path');
const defaultFs = require('fs');
const defaultOs = require('os');

const { createZip64Writer } = require('./zip64-writer');
const {
  isPathInsideDirectory,
  resolveExistingRealPath,
} = require('../main-process/path-safety-helpers');
const {
  listRetiredWhisperHubCaches,
  removeRetiredWhisperHubCache,
} = require('../main-process/retired-whisper-cleanup');
const { checkFreeDiskSpace } = require('../ai-addon/download-helpers');
const {
  looksLikeAbsoluteHostPath,
  sanitizePortableSettings,
  redactHostPathsInDiagnosticText,
  normalizePortableMeetingRecord,
  renderChatThreadMarkdown,
  createExportPlan,
} = require('./storage/export-plan');

const EXPORT_SCHEMA_VERSION = 'avanevis-export-v1';
const EXPORT_PROGRESS_CHANNEL = 'data-export-progress';
const DISK_SPACE_HEADROOM_BYTES = 64 * 1024 * 1024; // 64 MiB
const PROGRESS_THROTTLE_MS = 50;

// Resumable downloads keep a `<partial>.meta.json` validator sidecar next to
// the partial file (src/ai-addon/download-helpers.js getDownloadMetaPath).
const DOWNLOAD_META_SUFFIX = '.meta.json';

const TRANSIENT_FILE_SUFFIXES = [
  '.download',
  '.incomplete',
  '.part',
  '.partial', // Parakeet model/VAD downloads (src/main/parakeet-setup.js)
  '.zip.tmp',
  '.tmp',
];

// App-written partials whose suffix carries a per-attempt token:
// Speakrs `<file>.download-<attemptId>` and atomic `<file>.tmp-<pid>-<ts>`.
const TRANSIENT_FILE_TOKEN_SUFFIX_RE = /\.(?:download-[a-z0-9-]+|tmp-\d+-\d+)$/;

const TRANSIENT_DIR_SUFFIXES = [
  '.download.hf-download',
];

function isSafeTransientCacheDir(dirName) {
  const lower = String(dirName || '').toLowerCase();
  if (!lower) {
    return false;
  }
  return TRANSIENT_DIR_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

function isSafeTransientCacheFile(fileName) {
  let lower = String(fileName || '').toLowerCase();
  if (lower.endsWith(DOWNLOAD_META_SUFFIX)) {
    // A resume sidecar is transient only together with its partial download.
    lower = lower.slice(0, -DOWNLOAD_META_SUFFIX.length);
  }
  if (!lower) {
    return false;
  }
  return TRANSIENT_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix))
    || TRANSIENT_FILE_TOKEN_SUFFIX_RE.test(lower);
}

function formatDateStamp(date) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Create the storage telemetry, cache-cleanup, and ZIP64 export service.
 *
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {typeof import('path')} [deps.path]
 * @param {typeof import('fs')} [deps.fs]
 * @param {typeof import('os')} [deps.os]
 * @param {import('electron').Dialog} deps.dialog
 * @param {typeof import('electron').BrowserWindow} [deps.BrowserWindow]
 * @param {import('electron').Shell} deps.shell
 * @param {Function} [deps.sendToRenderer]
 * @param {Function} [deps.assertTrustedRendererSender]
 * @param {Function} [deps.hasActiveDownloadsOrCompute]
 * @param {string} [deps.platform]
 * @param {string} [deps.arch]
 * @param {string} [deps.homeDir]
 * @param {Function} [deps.nowFn]
 */
function createStorageExportService(deps = {}) {
  const {
    app,
    path = defaultPath,
    fs = defaultFs,
    os = defaultOs,
    dialog,
    BrowserWindow = null,
    shell,
    sendToRenderer = () => {},
    assertTrustedRendererSender = null,
    hasActiveDownloadsOrCompute = () => false,
    isQuitCommitted = () => false,
    platform = process.platform,
    arch = process.arch,
    homeDir = null,
    nowFn = () => new Date(),
  } = deps;

  const storageState = { activeExport: null,
    activeCacheMutation: null };

  async function isCacheMutationBusy() {
    if (storageState.activeExport || storageState.activeCacheMutation || isQuitCommitted()) {
      return true;
    }
    return Boolean(await Promise.resolve(hasActiveDownloadsOrCompute()));
  }

  function hasActiveCacheMutation() {
    return Boolean(storageState.activeCacheMutation);
  }

  async function waitForCacheMutationIdle() {
    if (storageState.activeCacheMutation) {
      await storageState.activeCacheMutation.catch(() => {});
    }
  }

  function getUserDataDir() {
    return app.getPath('userData');
  }

  function getHomeDir() {
    return homeDir || os.homedir();
  }

  /**
   * App-owned AI storage roots. Retired Whisper model folders in the shared
   * Hugging Face hub cache are not app-owned: they are listed separately
   * (`retiredWhisperCaches`) and only removed on an explicit user request.
   */
  function getAiCacheRoots() {
    return [path.resolve(path.join(getUserDataDir(), 'ai-addons'))];
  }

  async function walkDirectory(rootDir, visitor) {
    let rootStats;
    try {
      rootStats = await fs.promises.lstat(rootDir);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM')) {
        return;
      }
      throw err;
    }
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
      return;
    }

    const stack = [rootDir];
    while (stack.length > 0) {
      const currentDir = stack.pop();
      let entries;
      try {
        entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM')) {
          continue;
        }
        throw err;
      }

      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        let stats;
        try {
          stats = await fs.promises.lstat(fullPath);
        } catch (err) {
          if (err && (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM')) {
            continue;
          }
          throw err;
        }
        if (stats.isSymbolicLink()) {
          continue;
        }
        if (stats.isDirectory()) {
          const shouldDescend = await visitor({
            fullPath,
            name: entry.name,
            stats,
            isDirectory: true,
          });
          if (shouldDescend !== false) {
            stack.push(fullPath);
          }
        } else if (stats.isFile()) {
          await visitor({
            fullPath,
            name: entry.name,
            stats,
            isDirectory: false,
          });
        }
      }
    }
  }

  async function measureDirectory(rootDir) {
    let bytes = 0;
    let fileCount = 0;
    await walkDirectory(rootDir, ({ stats, isDirectory }) => {
      if (!isDirectory) {
        bytes += stats.size;
        fileCount += 1;
      }
    });
    return { bytes, fileCount };
  }

  async function getStorageUsage() {
    const userDataDir = getUserDataDir();
    const [recordings, chat, searchIndex] = await Promise.all([
      measureDirectory(path.join(userDataDir, 'recordings')),
      measureDirectory(path.join(userDataDir, 'chat')),
      measureDirectory(path.join(userDataDir, 'search')),
    ]);

    const aiModels = { bytes: 0, fileCount: 0 };
    const transientCaches = { bytes: 0, fileCount: 0 };

    for (const rootDir of getAiCacheRoots()) {
      await walkDirectory(rootDir, async ({ fullPath, name, stats, isDirectory }) => {
        if (isDirectory) {
          if (isSafeTransientCacheDir(name)) {
            const measured = await measureDirectory(fullPath);
            transientCaches.bytes += measured.bytes;
            transientCaches.fileCount += measured.fileCount;
            return false;
          }
          return true;
        }
        if (isSafeTransientCacheFile(name)) {
          transientCaches.bytes += stats.size;
          transientCaches.fileCount += 1;
        } else {
          aiModels.bytes += stats.size;
          aiModels.fileCount += 1;
        }
        return true;
      });
    }

    const totalBytes = (
      recordings.bytes
      + chat.bytes
      + searchIndex.bytes
      + aiModels.bytes
      + transientCaches.bytes
    );

    return {
      recordings,
      chat,
      searchIndex,
      aiModels,
      transientCaches,
      totalBytes,
      dataDir: userDataDir,
      retiredWhisperCaches: await getRetiredWhisperCaches(),
    };
  }

  /**
   * faster-whisper model folders an earlier AvaNevis may have downloaded into
   * the shared Hugging Face hub cache (outside userData). Not counted in
   * `totalBytes`: other tools can own the same folders.
   */
  async function getRetiredWhisperCaches() {
    try {
      const listed = await listRetiredWhisperHubCaches({ homeDir: getHomeDir(), platform, fsModule: fs, pathModule: path });
      return listed.items.map((item) => ({ id: item.id, path: item.path, bytes: item.bytes }));
    } catch (error) {
      console.warn('Could not list retired Whisper model folders:', error.message);
      return [];
    }
  }

  async function removeRetiredWhisperCache(options = {}) {
    const id = options && typeof options.id === 'string' ? options.id : '';
    const busy = await isCacheMutationBusy();
    if (busy) {
      return {
        success: false,
        code: 'CACHE_CLEAR_BUSY',
        error: 'Cannot remove model files while downloads, recordings, export, cache cleanup, or local AI jobs are active.',
      };
    }
    // Re-check synchronously after the async busy check to prevent concurrent
    // callers from entering deletion together.
    if (storageState.activeExport || storageState.activeCacheMutation || isQuitCommitted()) {
      return {
        success: false,
        code: 'CACHE_CLEAR_BUSY',
        error: 'Cannot remove model files while downloads, recordings, export, cache cleanup, or local AI jobs are active.',
      };
    }
    const work = (async () => {
      try {
        const result = await removeRetiredWhisperHubCache({ homeDir: getHomeDir(), id, platform, fsModule: fs, pathModule: path });
        if (result.success && result.removed) {
          console.log('Removed retired Whisper model folder on request:', JSON.stringify({ path: result.path, freedBytes: result.freedBytes }));
        } else if (!result.success) {
          console.warn('Retired Whisper model folder left in place:', JSON.stringify({ id, code: result.code, error: result.error }));
        }
        return result;
      } catch (error) {
        console.warn('Could not remove retired Whisper model folder:', error.message);
        return { success: false, code: 'RETIRED_WHISPER_CACHE_FAILED', error: error.message };
      }
    })();
    storageState.activeCacheMutation = work;
    try {
      return await work;
    } finally {
      if (storageState.activeCacheMutation === work) {
        storageState.activeCacheMutation = null;
      }
    }
  }

  async function openDataFolder() {
    const dataDir = getUserDataDir();
    await fs.promises.mkdir(dataDir, { recursive: true });
    const openError = await shell.openPath(dataDir);
    if (openError) {
      return {
        success: false,
        path: dataDir,
        error: openError,
      };
    }
    return {
      success: true,
      path: dataDir,
    };
  }

  async function clearTransientCaches() {
    const busy = await isCacheMutationBusy();
    if (busy || storageState.activeExport || storageState.activeCacheMutation || isQuitCommitted()) {
      return {
        success: false,
        code: 'CACHE_CLEAR_BUSY',
        error: 'Cannot clear temporary caches while downloads, recordings, export, cache cleanup, or local AI jobs are active.',
      };
    }

    const work = (async () => {
      let freedBytes = 0;
      let removedCount = 0;

      for (const rootDir of getAiCacheRoots()) {
        const candidates = [];
        const dirCandidates = [];
        await walkDirectory(rootDir, ({ fullPath, name, stats, isDirectory }) => {
          if (isDirectory) {
            if (isSafeTransientCacheDir(name)) {
              dirCandidates.push({ fullPath });
              return false;
            }
            return true;
          }
          if (isSafeTransientCacheFile(name)) {
            candidates.push({ fullPath, size: stats.size });
          }
          return true;
        });

        for (const candidate of candidates) {
          if (!isPathInsideDirectory(candidate.fullPath, rootDir, fs)) {
            continue;
          }
          let stats;
          try {
            stats = await fs.promises.lstat(candidate.fullPath);
          } catch (err) {
            if (err && err.code === 'ENOENT') continue;
            throw err;
          }
          if (stats.isSymbolicLink() || !stats.isFile()) {
            continue;
          }
          try {
            await fs.promises.unlink(candidate.fullPath);
            freedBytes += stats.size;
            removedCount += 1;
          } catch (err) {
            if (err && err.code !== 'ENOENT') {
              throw err;
            }
          }
        }

        for (const dirCandidate of dirCandidates) {
          if (!isPathInsideDirectory(dirCandidate.fullPath, rootDir, fs)) {
            continue;
          }
          let stats;
          try {
            stats = await fs.promises.lstat(dirCandidate.fullPath);
          } catch (err) {
            if (err && err.code === 'ENOENT') continue;
            throw err;
          }
          if (stats.isSymbolicLink() || !stats.isDirectory()) {
            continue;
          }
          const measured = await measureDirectory(dirCandidate.fullPath);
          try {
            await fs.promises.rm(dirCandidate.fullPath, { recursive: true, force: true });
            freedBytes += measured.bytes;
            removedCount += Math.max(1, measured.fileCount);
          } catch (err) {
            if (err && err.code !== 'ENOENT') {
              throw err;
            }
          }
        }
      }

      return {
        success: true,
        freedBytes,
        removedCount,
      };
    })();
    storageState.activeCacheMutation = work;
    try {
      return await work;
    } finally {
      if (storageState.activeCacheMutation === work) {
        storageState.activeCacheMutation = null;
      }
    }
  }

  function checkDestinationFreeSpace(targetPath, requiredBytes) {
    // Walks up to the nearest existing ancestor, so a destination folder that
    // does not exist yet is still checked on the right volume.
    const check = checkFreeDiskSpace({ targetPath, requiredBytes, fsModule: fs });
    if (check.ok) {
      return { ok: true };
    }
    return {
      ok: false,
      code: 'INSUFFICIENT_DISK_SPACE',
      requiredBytes: check.requiredBytes,
      availableBytes: check.availableBytes,
      error: `Not enough free disk space on the destination drive. Free at least ${check.shortfallGb} GB more space and try again.`,
    };
  }

  function isSameOrInsidePath(candidatePath, basePath) {
    const resolvedCandidate = path.resolve(candidatePath);
    const resolvedBase = path.resolve(basePath);
    const normCandidate = platform === 'win32' ? resolvedCandidate.toLowerCase() : resolvedCandidate;
    const normBase = platform === 'win32' ? resolvedBase.toLowerCase() : resolvedBase;
    if (normCandidate === normBase) {
      return true;
    }
    const prefix = normBase.endsWith(path.sep) ? normBase : `${normBase}${path.sep}`;
    return normCandidate.startsWith(prefix);
  }

  function isDestinationInsideUserData(targetPath, userDataDir) {
    if (!targetPath || !userDataDir) {
      return false;
    }
    if (isPathInsideDirectory(targetPath, userDataDir, fs)) {
      return true;
    }

    const baseCandidates = [path.resolve(userDataDir)];
    try {
      const realUserData = resolveExistingRealPath(userDataDir, fs);
      if (realUserData && !baseCandidates.includes(realUserData)) {
        baseCandidates.push(realUserData);
      }
    } catch (_) {
      // Ignore realpath errors if userDataDir does not exist yet.
    }

    const resolvedTarget = path.resolve(targetPath);
    if (baseCandidates.some((base) => isSameOrInsidePath(resolvedTarget, base))) {
      return true;
    }

    const trailingSegments = [];
    let current = resolvedTarget;
    while (true) {
      let realCurrent = null;
      try {
        realCurrent = resolveExistingRealPath(current, fs);
      } catch (_) {
        realCurrent = null;
      }
      if (realCurrent) {
        const reconstructed = trailingSegments.length > 0
          ? path.join(realCurrent, ...trailingSegments.reverse())
          : realCurrent;
        return baseCandidates.some((base) => isSameOrInsidePath(reconstructed, base));
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      trailingSegments.push(path.basename(current));
      current = parent;
    }

    return false;
  }

  function throwIfExportAborted(signal) {
    if (signal && signal.aborted) {
      const abortErr = new Error('Export cancelled');
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORT_ERR';
      throw abortErr;
    }
  }

  function isExportAbortError(err) {
    return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
  }

  const { buildExportPlan } = createExportPlan({
    path, fs, platform, getUserDataDir, getHomeDir, walkDirectory, throwIfExportAborted,
  });

  async function exportUserDataZip(event, options = {}) {
    if (storageState.activeExport) {
      return {
        success: false,
        code: 'EXPORT_ALREADY_IN_PROGRESS',
        error: 'A data export is already in progress.',
      };
    }

    const controller = new AbortController();
    storageState.activeExport = { controller, tempPath: null, writeStream: null };
    const exportState = storageState.activeExport;

    const emitProgress = (payload) => {
      try {
        sendToRenderer('data-export-progress', payload);
      } catch (_) {
        // Renderer notification errors must not break export.
      }
    };

    try {
      const win = BrowserWindow && event && event.sender && typeof BrowserWindow.fromWebContents === 'function'
        ? BrowserWindow.fromWebContents(event.sender)
        : null;
      const defaultFileName = `avanevis-export-${formatDateStamp(nowFn())}.zip`;
      const dialogResult = await dialog.showSaveDialog(win, {
        title: 'Export AvaNevis Data',
        defaultPath: defaultFileName,
        filters: [
          { name: 'ZIP Archive', extensions: ['zip'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });

      if (!dialogResult || dialogResult.canceled || !dialogResult.filePath || controller.signal.aborted) {
        return { success: false, cancelled: true };
      }

      const targetPath = dialogResult.filePath;
      const userDataDir = getUserDataDir();
      if (isDestinationInsideUserData(targetPath, userDataDir)) {
        return {
          success: false,
          code: 'INVALID_EXPORT_DESTINATION',
          error: 'Choose a destination folder outside AvaNevis data storage.',
        };
      }
      const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};

      emitProgress({
        phase: 'scanning',
        completedFiles: 0,
        totalFiles: 0,
        bytesWritten: 0,
        totalBytes: 0,
        percent: 0,
        currentFile: '',
      });

      let plan;
      try {
        plan = await buildExportPlan(opts.settingsSnapshot, { signal: controller.signal });
        throwIfExportAborted(controller.signal);
      } catch (planErr) {
        if (!controller.signal.aborted && !isExportAbortError(planErr)) {
          throw planErr;
        }
        emitProgress({
          phase: 'cancelled',
          completedFiles: 0,
          totalFiles: plan ? plan.items.length : 0,
          bytesWritten: 0,
          totalBytes: plan ? plan.estimatedBytes : 0,
          percent: 0,
          currentFile: '',
        });
        return { success: false, cancelled: true };
      }
      const { items, estimatedBytes } = plan;

      const requiredBytes = estimatedBytes + DISK_SPACE_HEADROOM_BYTES;
      const spaceCheck = checkDestinationFreeSpace(targetPath, requiredBytes);
      if (!spaceCheck.ok) {
        return {
          success: false,
          code: spaceCheck.code,
          error: spaceCheck.error,
          requiredBytes: spaceCheck.requiredBytes,
          availableBytes: spaceCheck.availableBytes,
        };
      }

      const tempPath = `${targetPath}.${process.pid}.${Date.now()}.zip.tmp`;

      await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
      if (controller.signal.aborted) {
        // Cancelled (or app quitting) before the temp archive exists: never
        // create a file that only asynchronous cleanup could remove.
        emitProgress({
          phase: 'cancelled',
          completedFiles: 0,
          totalFiles: items.length,
          bytesWritten: 0,
          totalBytes: estimatedBytes,
          percent: 0,
          currentFile: '',
        });
        return { success: false, cancelled: true };
      }
      const writeStream = fs.createWriteStream(tempPath);
      exportState.tempPath = tempPath;
      exportState.writeStream = writeStream;
      let writeStreamError = null;
      const onWriteStreamError = (err) => {
        if (!writeStreamError) {
          writeStreamError = err || new Error('Export output stream error.');
        }
      };
      writeStream.on('error', onWriteStreamError);
      writeStream.once('close', () => {
        writeStream.removeListener('error', onWriteStreamError);
      });
      const zip = createZip64Writer(writeStream);

      const totalFiles = items.length;
      const totalBytes = estimatedBytes;
      let completedFiles = 0;
      let bytesWritten = 0;
      let lastProgressAt = 0;
      const manifestFiles = [];

      const reportProgress = (phase, currentFile, force = false) => {
        const now = Date.now();
        if (!force && now - lastProgressAt < PROGRESS_THROTTLE_MS) {
          return;
        }
        lastProgressAt = now;
        const percent = totalBytes > 0
          ? Math.min(99, Math.round((bytesWritten / totalBytes) * 100))
          : (totalFiles > 0 ? Math.min(99, Math.round((completedFiles / totalFiles) * 100)) : 0);
        emitProgress({
          phase,
          completedFiles,
          totalFiles,
          bytesWritten,
          totalBytes,
          percent,
          currentFile,
        });
      };

      try {
        for (const item of items) {
          throwIfExportAborted(controller.signal);

          reportProgress('archiving', item.entryName, true);
          let entryMeta;
          if (item.kind === 'file') {
            entryMeta = await zip.addFile(item.entryName, item.filePath, {
              signal: controller.signal,
              onBytes: (delta) => {
                bytesWritten += delta;
                reportProgress('archiving', item.entryName, false);
              },
            });
          } else {
            const buffer = item.kind === 'lazy' ? await item.produce() : item.buffer;
            throwIfExportAborted(controller.signal);
            if (!buffer) {
              // Source vanished since planning; skip the derived entry.
              bytesWritten += item.sizeBytes;
              continue;
            }
            entryMeta = await zip.addBuffer(item.entryName, buffer, {
              signal: controller.signal,
            });
            bytesWritten += entryMeta.sizeBytes;
          }

          manifestFiles.push({
            path: entryMeta.entryName,
            sizeBytes: entryMeta.sizeBytes,
            sha256: entryMeta.sha256,
            category: item.category,
            ...(item.sourcePath ? { sourcePath: item.sourcePath } : {}),
          });
          completedFiles += 1;
          reportProgress('archiving', item.entryName, true);
        }

        manifestFiles.sort((a, b) => (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0)));
        const totalUncompressedBytes = manifestFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
        const manifest = {
          schema: EXPORT_SCHEMA_VERSION,
          appVersion: typeof app.getVersion === 'function' ? app.getVersion() : '0.0.0',
          exportedAt: nowFn().toISOString(),
          platform,
          excluded: ['ai-addons', 'whisper-cache', 'search-index', 'tokens'],
          totals: {
            fileCount: manifestFiles.length,
            totalUncompressedBytes,
          },
          files: manifestFiles,
        };

        reportProgress('finalizing', 'manifest.json', true);
        await zip.addBuffer('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`, {
          signal: controller.signal,
        });
        await zip.finalize({ signal: controller.signal });
        if (writeStreamError) {
          throw writeStreamError;
        }
        // 'finish' only means data was flushed; rename after the descriptor is
        // closed so Windows AV/indexers and the OS never see an open file.
        if (!writeStream.closed) {
          await new Promise((resolve) => writeStream.once('close', resolve));
        }
        if (writeStreamError) {
          throw writeStreamError;
        }
        throwIfExportAborted(controller.signal);

        await fs.promises.rename(tempPath, targetPath);
        exportState.tempPath = null;

        emitProgress({
          phase: 'completed',
          completedFiles: totalFiles,
          totalFiles,
          bytesWritten: totalUncompressedBytes,
          totalBytes: totalUncompressedBytes,
          percent: 100,
          currentFile: '',
        });

        return {
          success: true,
          filePath: targetPath,
          fileCount: manifestFiles.length,
          totalBytes: totalUncompressedBytes,
        };
      } catch (err) {
        if (!writeStream.closed) {
          await new Promise((resolve) => {
            writeStream.once('close', resolve);
            if (!writeStream.destroyed) {
              writeStream.destroy();
            }
          });
        }
        await fs.promises.unlink(tempPath).catch(() => {});
        exportState.tempPath = null;

        if (controller.signal.aborted || (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))) {
          emitProgress({
            phase: 'cancelled',
            completedFiles,
            totalFiles,
            bytesWritten,
            totalBytes,
            percent: 0,
            currentFile: '',
          });
          return { success: false, cancelled: true };
        }

        emitProgress({
          phase: 'error',
          completedFiles,
          totalFiles,
          bytesWritten,
          totalBytes,
          percent: 0,
          currentFile: '',
        });
        return {
          success: false,
          code: 'EXPORT_FAILED',
          error: err && err.message ? err.message : 'Data export failed.',
        };
      }
    } finally {
      if (storageState.activeExport === exportState) {
        storageState.activeExport = null;
      }
    }
  }

  /**
   * Quit hook: abort an in-flight export and remove its partial temp archive
   * synchronously (best effort, never waits), so quitting never leaves a
   * `<dest>.*.zip.tmp` file in the folder the user chose.
   */
  function abortActiveExportForQuit() {
    const state = storageState.activeExport;
    if (!state) {
      return false;
    }
    if (state.controller && !state.controller.signal.aborted) {
      state.controller.abort();
    }
    const { writeStream, tempPath } = state;
    if (writeStream && tempPath && !writeStream.closed) {
      // The descriptor may open (or close) after this synchronous pass; remove
      // the file again once the stream has fully closed.
      writeStream.once('close', () => {
        fs.promises.rm(tempPath, { force: true }).catch(() => {});
      });
    }
    if (writeStream && !writeStream.destroyed) {
      try {
        writeStream.destroy();
      } catch (_) {
        // Best effort.
      }
    }
    if (tempPath) {
      try {
        fs.rmSync(tempPath, { force: true });
        state.tempPath = null;
      } catch (_) {
        // A still-open handle on Windows can refuse the unlink; the export's own
        // abort path retries asynchronously if the process lives long enough.
      }
    }
    return true;
  }

  function cancelDataExport() {
    if (storageState.activeExport && storageState.activeExport.controller && !storageState.activeExport.controller.signal.aborted) {
      storageState.activeExport.controller.abort();
    }
    return { success: true };
  }

  function registerIpcHandlers(ipcMain) {
    ipcMain.handle('get-storage-usage', async (event) => {
      if (typeof assertTrustedRendererSender === 'function') {
        assertTrustedRendererSender(event);
      }
      return getStorageUsage();
    });

    ipcMain.handle('open-data-folder', async (event) => {
      if (typeof assertTrustedRendererSender === 'function') {
        assertTrustedRendererSender(event);
      }
      return openDataFolder();
    });

    ipcMain.handle('clear-transient-caches', async (event) => {
      if (typeof assertTrustedRendererSender === 'function') {
        assertTrustedRendererSender(event);
      }
      return clearTransientCaches();
    });

    ipcMain.handle('remove-retired-whisper-cache', async (event, options = {}) => {
      if (typeof assertTrustedRendererSender === 'function') {
        assertTrustedRendererSender(event);
      }
      return removeRetiredWhisperCache(options);
    });

    ipcMain.handle('export-user-data-zip', async (event, options = {}) => {
      if (typeof assertTrustedRendererSender === 'function') {
        assertTrustedRendererSender(event);
      }
      return exportUserDataZip(event, options);
    });

    ipcMain.handle('cancel-data-export', async (event) => {
      if (typeof assertTrustedRendererSender === 'function') {
        assertTrustedRendererSender(event);
      }
      return cancelDataExport();
    });
  }

  return {
    getStorageUsage,
    openDataFolder,
    clearTransientCaches,
    removeRetiredWhisperCache,
    exportUserDataZip,
    cancelDataExport,
    abortActiveExportForQuit,
    hasActiveCacheMutation,
    waitForCacheMutationIdle,
    registerIpcHandlers,
  };
}

module.exports = {
  createStorageExportService,
  sanitizePortableSettings,
  normalizePortableMeetingRecord,
  redactHostPathsInDiagnosticText,
  renderChatThreadMarkdown,
  looksLikeAbsoluteHostPath,
  isSafeTransientCacheFile,
  EXPORT_SCHEMA_VERSION,
  EXPORT_PROGRESS_CHANNEL,
  DISK_SPACE_HEADROOM_BYTES,
};
