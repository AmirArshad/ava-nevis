'use strict';

// The user-data export run: save dialog, temp archive, progress, manifest and clean-up.

const { SOURCE_UNREADABLE, createZip64Writer } = require('../zip64-writer');
const { SYNC_UNSUPPORTED_CODES } = require('../../main-process/sync-codes');
const { buildExportWarnings } = require('./export-omissions');

const EXPORT_SCHEMA_VERSION = 'avanevis-export-v1';

const DISK_SPACE_HEADROOM_BYTES = 64 * 1024 * 1024; // 64 MiB
const PROGRESS_THROTTLE_MS = 50;

function formatDateStamp(date) {
  const d = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/** The result of an export that failed. System errors hold folder names, so only their code is shown. */
function describeExportFailure(err) {
  if (err?.forUser) {
    return { success: false, code: err.code, error: err.message };
  }
  console.error('Data export failed:', err);
  if (err?.code === 'ENOSPC') {
    return { success: false, code: 'EXPORT_FAILED', error: 'The destination drive is full. Free up space, then export again.' };
  }
  const reason = err?.code ? ` (${err.code})` : '';
  return { success: false, code: 'EXPORT_FAILED', error: `The ZIP could not be written${reason}. Try again, or choose another folder.` };
}

function createExportArchive(context) {
  const {
    storageState, app, path, fs, dialog, BrowserWindow, sendToRenderer, platform, nowFn, getUserDataDir,
    checkDestinationFreeSpace, isDestinationInsideUserData, throwIfExportAborted, isExportAbortError,
    buildExportPlan, isQuitCommitted,
  } = context;

  function askForDestination(event) {
    const win = BrowserWindow && event && event.sender && typeof BrowserWindow.fromWebContents === 'function'
      ? BrowserWindow.fromWebContents(event.sender)
      : null;
    const defaultFileName = `avanevis-export-${formatDateStamp(nowFn())}.zip`;
    return dialog.showSaveDialog(win, {
      title: 'Export AvaNevis Data',
      defaultPath: defaultFileName,
      filters: [
        { name: 'ZIP Archive', extensions: ['zip'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
  }

  function buildManifest({ files, totalUncompressedBytes, warnings }) {
    return {
      schema: EXPORT_SCHEMA_VERSION,
      appVersion: typeof app.getVersion === 'function' ? app.getVersion() : '0.0.0',
      exportedAt: nowFn().toISOString(),
      platform,
      excluded: ['ai-addons', 'whisper-cache', 'search-index', 'tokens'],
      totals: {
        fileCount: files.length,
        totalUncompressedBytes,
      },
      files,
      warnings,
    };
  }

  /** Names a planned item that is not in the ZIP. A derived text goes with its transcript, which is named already. */
  function noteSkippedItem(notes, item, unreadable) {
    const placeOf = (entryName) => entryName.replace(/^recordings\//, '');
    if (!unreadable) {
      if (!item.derived) notes.missing.push(path.posix.basename(item.entryName));
    } else if (!item.derived || !notes.unreadable.includes(placeOf(item.derivedFrom))) {
      notes.unreadable.push(placeOf(item.sourcePath || item.entryName));
    }
  }

  /** The new ZIP may take the place of an older backup, so it has to be on the disk first. */
  async function syncToDisk(filePath) {
    const handle = await fs.promises.open(filePath, 'r+');
    try {
      await handle.sync().catch((error) => {
        if (!SYNC_UNSUPPORTED_CODES.has(error?.code)) throw error;
      });
    } finally {
      await handle.close();
    }
  }

  async function exportUserDataZip(event, options = {}) {
    if (storageState.activeExport) {
      return {
        success: false,
        code: 'EXPORT_ALREADY_IN_PROGRESS',
        error: 'A data export is already in progress.',
      };
    }

    if (isQuitCommitted()) {
      return { success: false, code: 'QUIT_IN_PROGRESS', error: 'AvaNevis is quitting.' };
    }

    const controller = new AbortController();
    let markFinished;
    storageState.activeExport = {
      controller,
      tempPath: null,
      writeStream: null,
      waitsForUser: true, // Until the save dialog closes nothing is written, so a quit does not wait.
      finished: new Promise((resolve) => { markFinished = resolve; }),
    };
    const exportState = storageState.activeExport;

    const emitProgress = (payload) => {
      try {
        sendToRenderer('data-export-progress', payload);
      } catch (_) {
        // Renderer notification errors must not break export.
      }
    };

    try {
      const dialogResult = await askForDestination(event);

      if (!dialogResult || dialogResult.canceled || !dialogResult.filePath || controller.signal.aborted || isQuitCommitted()) {
        return { success: false, cancelled: true };
      }
      exportState.waitsForUser = false;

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
      const { items, estimatedBytes, notes, confirmRecordingsFolder } = plan;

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
      // Appending, because the writer can cut off an entry that it could not finish.
      const writeStream = fs.createWriteStream(tempPath, { flags: 'ax' });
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
      const zip = createZip64Writer(writeStream, { truncateOutput: (size) => fs.promises.truncate(tempPath, size) });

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
          const bytesBefore = bytesWritten;
          let entryMeta = null;
          let unreadable = false;
          try {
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
              entryMeta = buffer && await zip.addBuffer(item.entryName, buffer, {
                signal: controller.signal,
                mtime: item.mtime,
              });
              bytesWritten += entryMeta ? entryMeta.sizeBytes : 0;
            }
          } catch (err) {
            if (!err || err.code !== SOURCE_UNREADABLE) throw err;
            unreadable = true;
          }
          if (!entryMeta) {
            noteSkippedItem(notes, item, unreadable);
            bytesWritten = bytesBefore + item.sizeBytes;
            continue;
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

        await confirmRecordingsFolder();
        manifestFiles.sort((a, b) => (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0)));
        const totalUncompressedBytes = manifestFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
        const warnings = buildExportWarnings(notes);
        const manifest = buildManifest({ files: manifestFiles, totalUncompressedBytes, warnings });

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

        await syncToDisk(tempPath);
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
          warnings,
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
        return describeExportFailure(err);
      }
    } catch (err) {
      return describeExportFailure(err);
    } finally {
      if (storageState.activeExport === exportState) {
        storageState.activeExport = null;
      }
      markFinished();
    }
  }

  return { exportUserDataZip };
}

module.exports = { EXPORT_SCHEMA_VERSION, DISK_SPACE_HEADROOM_BYTES, createExportArchive };
