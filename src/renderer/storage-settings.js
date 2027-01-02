// Settings for storage: usage, clearing caches and the data export.

// ---- Settings: Storage & Data + ZIP64 Export Privacy Modal ----

/** Only the newest request may show its numbers. */
let storageUsageRequest = 0;
let dataExportInProgress = false;
let dataExportTriggerElement = null;
/** Of a caller outside Settings, for the open window: runs when an export begins and returns what takes the focus then. */
let dataExportOnStarted = null;

const STORAGE_USAGE_FAULTS = {
  full: 'The disk is full. Free some space, then try again.',
  denied: 'A folder could not be read. Close other programs that may use AvaNevis files, then try again.',
  missing: 'A folder could not be found. Restart AvaNevis, then try again.',
};
const STORAGE_OPEN_FOLDER_FAULTS = {
  full: 'The disk is full. Free some space, then try again.',
  denied: 'The data folder could not be opened. Check its permissions and close any programs using it, then try again.',
  missing: 'The data folder could not be found. Restart AvaNevis, then try again.',
};
const STORAGE_CLEAR_CACHE_FAULTS = {
  full: 'The disk is full. Free some space, then try again.',
  denied: 'Not all temporary files could be cleared because a file is in use or access was denied. Close other programs that may use AvaNevis files, then try again.',
  missing: 'Temporary files could not be cleared because a file was not found. Refresh storage usage, then try again.',
};
const STORAGE_EXPORT_FAULTS = {
  full: 'No export file was written because the disk is full. Free some space, or choose another drive and try again.',
  denied: 'No export file was written because access was denied or a file is in use. Close other programs that may use it, or choose another folder and try again.',
  missing: 'No export file was written because a folder or file could not be found. Choose another folder and try again.',
};
/** Sentences main already sends in plain words, which stay as they are. */
const STORAGE_CLEAR_CACHE_PLAIN_TEXTS = [
  [/^Cannot clear temporary files while /],
  [/^AvaNevis is quitting\./],
];
const STORAGE_WHISPER_CACHE_PLAIN_TEXTS = [
  [/^Cannot remove model files while /],
  [/^This is not a retired Whisper model folder\.$/],
];
const STORAGE_EXPORT_PLAIN_TEXTS = [
  [/^A data export is already in progress\.$/],
  [/^AvaNevis is quitting\.$/],
  [/^Choose a destination folder outside AvaNevis data storage\.$/],
  [/^Not enough free disk space on the destination drive\./],
  [/^AvaNevis could not read the list of /],
  [/^The recordings folder cannot be reached\./],
  [/^The destination drive is full\./],
];

/** The status line says that the sizes could not be read. The next good reading takes that sentence away. */
let storageUsageFailureShown = false;

function setStorageActionStatus(message, isError = false, details = '') {
  storageUsageFailureShown = false;
  const el = document.getElementById('storage-action-status');
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.hidden = true;
    el.classList.remove('error');
    setErrorDetailsAfter(el, '');
    return;
  }
  el.textContent = message;
  el.hidden = false;
  el.classList.toggle('error', Boolean(isError));
  setErrorDetailsAfter(el, isError ? details : '');
}

function setDataExportError(message, details = '') {
  const errorEl = document.getElementById('data-export-zip-error');
  if (!errorEl) return;
  if (!message) {
    errorEl.textContent = '';
    errorEl.hidden = true;
    setErrorDetailsAfter(errorEl, '');
    return;
  }
  errorEl.textContent = message;
  errorEl.hidden = false;
  setErrorDetailsAfter(errorEl, details);
}

function showStorageFailure(error, { sentences = null, faults = null, texts = [], fallback = '' } = {}) {
  const allTexts = [
    ...(faults ? window.errorMessageHelpers.fileFaultTexts(faults) : []),
    ...texts,
  ];
  const { message, details } = window.errorMessageHelpers.describeError(error, { sentences, texts: allTexts, fallback });
  addLog(joinErrorDetails(message, details), 'error');
  setStorageActionStatus(message, true, details);
}

function showDataExportFailure(error) {
  const texts = [
    ...STORAGE_EXPORT_PLAIN_TEXTS,
    ...window.errorMessageHelpers.fileFaultTexts(STORAGE_EXPORT_FAULTS),
    [/\((?:EACCES|EPERM|EBUSY)\)/, STORAGE_EXPORT_FAULTS.denied],
    [/\(ENOENT\)/, STORAGE_EXPORT_FAULTS.missing],
  ];
  const { message, details } = window.errorMessageHelpers.describeError(error, {
    texts,
    fallback: 'No export file was written. Try again, or choose another folder.',
  });
  addLog(joinErrorDetails(message, details), 'error');
  setDataExportError(message, details);
}

/** The row of Recently Deleted, directly after Recordings. It leads there, also while nothing is in it. */
function getRecentlyDeletedStorageRow() {
  const recordings = document.querySelector('[data-storage-category="recordings"]').closest('.info-row');
  const known = recordings.parentElement.querySelector('.recently-deleted-storage');
  if (known) return known;
  const row = document.createElement('div');
  row.className = 'info-row recently-deleted-storage';
  const link = document.createElement('button');
  link.type = 'button';
  link.className = 'recently-deleted-storage-link';
  link.append('Recently Deleted', createRecentlyDeletedChevron());
  link.addEventListener('click', () => void openRecentlyDeleted({ fromSettings: link }));
  const value = document.createElement('span');
  value.className = 'info-value';
  value.textContent = 'Calculating…';
  row.append(link, value);
  recordings.after(row);
  return row;
}

/** Shows what Recently Deleted uses. Returns its bytes, because the total of main does not count them,
 * or null when it cannot be read. */
async function refreshRecentlyDeletedStorage(request) {
  const value = getRecentlyDeletedStorageRow().querySelector('.info-value');
  const reply = await refreshRecentlyDeleted();
  if (request !== storageUsageRequest) return null;
  const isRead = window.recentlyDeletedHelpers.isList(reply);
  value.textContent = isRead
    ? (typeof formatStorageBytes === 'function' ? formatStorageBytes(reply.totalBytes) : String(reply.totalBytes))
    : 'Could not be read';
  return isRead ? reply.totalBytes : null;
}

/** The line of the copy that lets transcriptions start sooner, below the models. It is there only while there is a copy. */
function showStartCopyStorage(row) {
  const models = document.querySelector('[data-storage-category="aiModels"]')?.closest('.info-row');
  const known = models?.parentElement.querySelector('.start-copy-storage');
  if (!row || row.isHidden) {
    known?.remove();
    return;
  }
  if (known) {
    known.querySelector('.info-value').textContent = row.formattedBytes;
    return;
  }
  const line = document.createElement('div');
  line.className = 'info-row start-copy-storage';
  const label = document.createElement('span');
  label.className = 'info-label';
  const note = document.createElement('small');
  note.className = 'storage-row-note';
  note.textContent = row.description;
  label.append(row.label, note);
  const value = document.createElement('span');
  value.className = 'info-value';
  value.textContent = row.formattedBytes;
  line.append(label, value);
  models?.after(line);
}

/** A line that still waits for its first size says that there is none. A size from before stays. */
function markStorageSizeUnread(el) {
  if (el?.textContent === 'Calculating…') el.textContent = 'Could not be read';
}

async function refreshStorageUsage() {
  if (!window.electronAPI || typeof window.electronAPI.getStorageUsage !== 'function') {
    return;
  }
  const refreshBtn = document.getElementById('storage-refresh-btn');
  if (refreshBtn) refreshBtn.disabled = true;
  storageUsageRequest += 1;
  const request = storageUsageRequest;
  try {
    const recentlyDeletedUsage = refreshRecentlyDeletedStorage(request);
    const usage = await window.electronAPI.getStorageUsage();
    if (request !== storageUsageRequest) return;
    if (storageUsageFailureShown) setStorageActionStatus('');
    const rows = typeof buildStorageBreakdownRows === 'function'
      ? buildStorageBreakdownRows(usage)
      : [];
    for (const row of rows) {
      const valueEl = document.querySelector(`[data-storage-category="${row.id}"]`);
      if (valueEl) {
        valueEl.textContent = row.formattedBytes;
      }
    }
    showStartCopyStorage(rows.find((row) => row.id === 'startCopy'));
    const totalEl = document.getElementById('storage-usage-total');
    if (totalEl) {
      const countedByMain = usage && usage.totalBytes != null
        ? usage.totalBytes
        : rows.reduce((sum, r) => sum + (r.bytes || 0), 0);
      const recentlyDeletedBytes = await recentlyDeletedUsage;
      if (request !== storageUsageRequest) return;
      const totalBytes = countedByMain + (recentlyDeletedBytes ?? 0);
      const total = typeof formatStorageBytes === 'function' ? formatStorageBytes(totalBytes) : String(totalBytes);
      totalEl.textContent = recentlyDeletedBytes === null ? `${total} without Recently Deleted` : total;
    }
    renderRetiredWhisperCaches(usage);
  } catch (error) {
    if (request !== storageUsageRequest) return;
    console.error('Failed to get storage usage:', error);
    showStorageFailure(error, { faults: STORAGE_USAGE_FAULTS, fallback: 'Could not calculate storage usage. Try again.' });
    storageUsageFailureShown = true;
    for (const { id } of buildStorageBreakdownRows()) markStorageSizeUnread(document.querySelector(`[data-storage-category="${id}"]`));
    markStorageSizeUnread(document.getElementById('storage-usage-total'));
  } finally {
    if (refreshBtn && request === storageUsageRequest) refreshBtn.disabled = false;
  }
}

function renderRetiredWhisperCaches(usage) {
  const section = document.getElementById('storage-retired-whisper');
  const list = document.getElementById('storage-retired-whisper-list');
  if (!section || !list) return;
  const rows = typeof buildRetiredWhisperCacheRows === 'function'
    ? buildRetiredWhisperCacheRows(usage)
    : [];
  list.replaceChildren();
  section.hidden = rows.length === 0;
  for (const row of rows) {
    const item = document.createElement('div');
    item.className = 'info-row';
    const label = document.createElement('span');
    label.className = 'info-label';
    label.textContent = row.label;
    if (row.path) label.title = row.path;
    const value = document.createElement('span');
    value.className = 'info-value';
    value.textContent = row.formattedBytes;
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'btn btn-secondary btn-small';
    removeBtn.textContent = 'Remove';
    removeBtn.setAttribute('aria-label', `Remove ${row.label} (${row.formattedBytes})`);
    removeBtn.addEventListener('click', () => {
      void removeRetiredWhisperCacheRow(row, removeBtn);
    });
    item.append(label, value, removeBtn);
    list.appendChild(item);
  }
}

async function removeRetiredWhisperCacheRow(row, button) {
  if (!window.electronAPI || typeof window.electronAPI.removeRetiredWhisperCache !== 'function') return;
  const confirmed = confirm(
    `Remove ${row.label} (${row.formattedBytes})?\n\n`
    + `This deletes ${row.path || 'the model folder'} from the shared Hugging Face cache. `
    + 'AvaNevis no longer uses it. If another app on this computer uses this Whisper model, it will need to download it again.\n\n'
    + 'Recordings, transcripts, summaries, and other models are not affected.',
  );
  if (!confirmed) return;
  if (button) button.disabled = true;
  setStorageActionStatus(`Removing ${row.label}…`);
  const whisperFailureOptions = {
    sentences: {
      RETIRED_WHISPER_CACHE_REFUSED: `${row.label} was not removed because its folder could not be verified. Nothing was deleted; remove it yourself if you no longer need it.`,
    },
    faults: {
      full: 'The disk is full. Free some space, then try again.',
      denied: `${row.label} could not be removed because a file is in use or access was denied. Close other programs that may use it, then try again.`,
      missing: `${row.label} could not be found. Refresh storage usage to see what is still on disk.`,
    },
    texts: STORAGE_WHISPER_CACHE_PLAIN_TEXTS,
    fallback: `${row.label} could not be removed. Refresh storage usage to check what is left, then try again.`,
  };
  try {
    const result = await window.electronAPI.removeRetiredWhisperCache(row.id);
    if (result && result.success) {
      const freed = typeof formatStorageBytes === 'function'
        ? formatStorageBytes(result.freedBytes)
        : `${result.freedBytes || 0} B`;
      setStorageActionStatus(result.removed ? `Removed ${row.label} (${freed} freed).` : `${row.label} was already removed.`);
      await refreshStorageUsage();
    } else {
      showStorageFailure(result, whisperFailureOptions);
      if (button) button.disabled = false;
    }
  } catch (error) {
    showStorageFailure(error, whisperFailureOptions);
    if (button) button.disabled = false;
  }
}

function updateDataExportProgressUi(progress) {
  const progressBar = document.getElementById('data-export-zip-progress-bar');
  const progressTrack = document.getElementById('data-export-zip-progress-track');
  const progressText = document.getElementById('data-export-zip-progress-text');
  if (!progress || typeof progress !== 'object') return;
  const pct = Number.isFinite(Number(progress.percent))
    ? Math.max(0, Math.min(100, Math.round(Number(progress.percent))))
    : 0;
  if (progressBar) progressBar.style.width = `${pct}%`;
  if (progressTrack) progressTrack.setAttribute('aria-valuenow', String(pct));
  if (progressText) {
    const completed = Number(progress.completedFiles) || 0;
    const total = Number(progress.totalFiles) || 0;
    const phaseLabel = progress.phase === 'finalizing'
      ? 'Finalizing archive…'
      : progress.phase === 'scanning'
        ? 'Scanning local data…'
        : total > 0
          ? `Archiving (${completed}/${total}) — ${progress.currentFile || ''}`.trim()
          : `Exporting… ${pct}%`;
    progressText.textContent = phaseLabel;
  }
}

function openDataExportZipModal(triggerElement = null, { onStarted = null } = {}) {
  const modal = document.getElementById('data-export-zip-modal');
  const progressEl = document.getElementById('data-export-zip-progress');
  const cancelBtn = document.getElementById('data-export-zip-cancel-btn');
  const cancelExportBtn = document.getElementById('data-export-zip-cancel-export-btn');
  const confirmBtn = document.getElementById('data-export-zip-confirm-btn');
  if (!modal) return;

  dataExportTriggerElement = triggerElement || document.activeElement;
  dataExportOnStarted = onStarted;
  dataExportInProgress = false;
  if (progressEl) progressEl.hidden = true;
  setDataExportError('');
  if (cancelBtn) {
    cancelBtn.hidden = false;
    cancelBtn.disabled = false;
  }
  if (cancelExportBtn) {
    cancelExportBtn.hidden = true;
    cancelExportBtn.disabled = false;
  }
  if (confirmBtn) {
    confirmBtn.hidden = false;
    confirmBtn.disabled = false;
  }
  modal.classList.remove('hidden');
  document.addEventListener('keydown', handleDataExportKeydown);
  document.getElementById('data-export-zip-title')?.focus();
}

function closeDataExportZipModal({ restoreFocus = true } = {}) {
  if (dataExportInProgress) return;
  const modal = document.getElementById('data-export-zip-modal');
  if (!modal) return;
  modal.classList.add('hidden');
  document.removeEventListener('keydown', handleDataExportKeydown);
  const trigger = dataExportTriggerElement;
  dataExportTriggerElement = null;
  if (restoreFocus && trigger && typeof trigger.focus === 'function' && !trigger.disabled) {
    trigger.focus();
  }
}

/**
 * On the document while the export window is open: a click on plain text moves the focus to <body>, where the window
 * would miss Escape and Tab. Tab stays in the window, also while nothing in it can be pressed.
 */
function handleDataExportKeydown(event) {
  if (event.key === 'Escape' && !dataExportInProgress) {
    event.preventDefault();
    closeDataExportZipModal();
    return;
  }
  if (event.key !== 'Tab') return;
  const modal = document.getElementById('data-export-zip-modal');
  const focusables = getOnboardingModalFocusableElements(modal);
  const { action, targetIndex } = resolveOnboardingFocusTrapAction({
    key: event.key, shiftKey: event.shiftKey, activeIndex: focusables.indexOf(document.activeElement), focusableCount: focusables.length,
  });
  if (action === 'focus') focusables[targetIndex].focus();
  if (action === 'focus' || focusables.length === 0) event.preventDefault();
}

/** "Clear temporary files" also takes what stopped downloads had saved, so no card may offer to go on with it. */
async function refreshSavedDownloads() {
  forgetAllStartedDownloads();
  await Promise.allSettled([
    refreshTinyAsrEngineStatus(), refreshTranscriptionEngineStatus(), refreshQwen3AsrEngineStatus({ includeStorage: false }), refreshAiAddonSettings(),
  ]);
  renderLanguagePage();
}

function setupStorageAndZipExportSettings() {
  const refreshBtn = document.getElementById('storage-refresh-btn');
  if (refreshBtn && refreshBtn.dataset.bound !== 'true') {
    refreshBtn.dataset.bound = 'true';
    refreshBtn.addEventListener('click', () => {
      setStorageActionStatus('');
      void refreshStorageUsage();
    });
  }

  const openFolderBtn = document.getElementById('storage-open-folder-btn');
  if (openFolderBtn && openFolderBtn.dataset.bound !== 'true') {
    openFolderBtn.dataset.bound = 'true';
    openFolderBtn.addEventListener('click', async () => {
      if (!window.electronAPI || typeof window.electronAPI.openDataFolder !== 'function') return;
      try {
        const result = await window.electronAPI.openDataFolder();
        if (result && result.success === false) {
          showStorageFailure(result, { faults: STORAGE_OPEN_FOLDER_FAULTS, fallback: 'The data folder could not be opened. Try again.' });
        }
      } catch (error) {
        showStorageFailure(error, { faults: STORAGE_OPEN_FOLDER_FAULTS, fallback: 'The data folder could not be opened. Try again.' });
      }
    });
  }

  const clearCachesBtn = document.getElementById('storage-clear-caches-btn');
  if (clearCachesBtn && clearCachesBtn.dataset.bound !== 'true') {
    clearCachesBtn.dataset.bound = 'true';
    clearCachesBtn.addEventListener('click', async () => {
      if (!window.electronAPI || typeof window.electronAPI.clearTransientCaches !== 'function') return;
      const confirmed = confirm(
        'Clear temporary files?\n\nRemoves leftover download files. Interrupted model downloads start again from the beginning.\n\nRecordings, transcripts, summaries, chats, and installed models are not affected.',
      );
      if (!confirmed) return;
      clearCachesBtn.disabled = true;
      setStorageActionStatus('Clearing temporary files…');
      try {
        const result = await window.electronAPI.clearTransientCaches();
        if (result && result.success) {
          const freed = typeof formatStorageBytes === 'function'
            ? formatStorageBytes(result.freedBytes)
            : `${result.freedBytes || 0} B`;
          const count = Number(result.removedCount) || 0;
          setStorageActionStatus(
            count > 0
              ? `Temporary files cleared (${freed} freed).`
              : 'No temporary files to clear.',
          );
          await refreshStorageUsage();
          if (count > 0) await refreshSavedDownloads();
        } else {
          showStorageFailure(result, {
            faults: STORAGE_CLEAR_CACHE_FAULTS,
            texts: STORAGE_CLEAR_CACHE_PLAIN_TEXTS,
            fallback: 'Temporary files could not be cleared. Refresh storage usage to see what is left, then try again.',
          });
        }
      } catch (error) {
        showStorageFailure(error, {
          faults: STORAGE_CLEAR_CACHE_FAULTS,
          texts: STORAGE_CLEAR_CACHE_PLAIN_TEXTS,
          fallback: 'Temporary files could not be cleared. Refresh storage usage to see what is left, then try again.',
        });
      } finally {
        clearCachesBtn.disabled = false;
      }
    });
  }

  const exportZipBtn = document.getElementById('storage-export-zip-btn');
  if (exportZipBtn && exportZipBtn.dataset.bound !== 'true') {
    exportZipBtn.dataset.bound = 'true';
    exportZipBtn.addEventListener('click', () => {
      openDataExportZipModal(exportZipBtn);
    });
  }

  const modal = document.getElementById('data-export-zip-modal');
  if (modal && modal.dataset.bound !== 'true') {
    modal.dataset.bound = 'true';

    const cancelBtn = document.getElementById('data-export-zip-cancel-btn');
    const cancelExportBtn = document.getElementById('data-export-zip-cancel-export-btn');
    const confirmBtn = document.getElementById('data-export-zip-confirm-btn');
    const progressEl = document.getElementById('data-export-zip-progress');

    if (window.electronAPI && typeof window.electronAPI.onDataExportProgress === 'function') {
      registerCleanup(window.electronAPI.onDataExportProgress((progress) => {
        if (dataExportInProgress) {
          // The first message comes once a file was chosen.
          if (progress?.phase === 'scanning' && dataExportOnStarted) dataExportTriggerElement = dataExportOnStarted();
          updateDataExportProgressUi(progress);
        }
      }));
    }

    cancelBtn?.addEventListener('click', () => closeDataExportZipModal());

    cancelExportBtn?.addEventListener('click', async () => {
      if (!dataExportInProgress || !window.electronAPI || typeof window.electronAPI.cancelDataExport !== 'function') {
        return;
      }
      cancelExportBtn.disabled = true;
      cancelExportBtn.textContent = 'Cancelling…';
      // A disabled button loses the focus, and then the keys no longer reach this window.
      document.getElementById('data-export-zip-title')?.focus();
      try {
        await window.electronAPI.cancelDataExport();
      } catch (_err) {
        // Handled by export promise resolution.
      }
    });

    confirmBtn?.addEventListener('click', async () => {
      if (dataExportInProgress || !window.electronAPI || typeof window.electronAPI.exportUserDataZip !== 'function') {
        return;
      }
      dataExportInProgress = true;
      setDataExportError('');
      if (progressEl) progressEl.hidden = false;
      updateDataExportProgressUi({ phase: 'scanning', percent: 0, completedFiles: 0, totalFiles: 0 });
      if (cancelBtn) cancelBtn.hidden = true;
      if (confirmBtn) confirmBtn.hidden = true;
      if (cancelExportBtn) {
        cancelExportBtn.hidden = false;
        cancelExportBtn.disabled = false;
        cancelExportBtn.textContent = 'Cancel export';
        cancelExportBtn.focus();
      }

      const settingsSnapshot = typeof buildPortableSettingsSnapshot === 'function'
        ? buildPortableSettingsSnapshot(loadSettings())
        : {};

      try {
        const result = await window.electronAPI.exportUserDataZip({ settingsSnapshot });
        dataExportInProgress = false;
        if (result && result.cancelled) {
          closeDataExportZipModal();
          setStorageActionStatus('Data export cancelled.');
          return;
        }
        if (result && result.success) {
          closeDataExportZipModal();
          const count = Number(result.fileCount) || 0;
          const totalBytes = result.totalBytes != null ? result.totalBytes : result.totalUncompressedBytes;
          const size = typeof formatStorageBytes === 'function' && totalBytes != null
            ? ` (${formatStorageBytes(totalBytes)})`
            : '';
          const destination = result.filePath || result.path || 'ZIP archive';
          const notes = (result.warnings || []).map((warning) => warning.message);
          const said = [`Exported ${count} files${size} to ${destination}.`, ...notes].join(' ');
          setStorageActionStatus(said);
          // That line stands in Settings.
          if (dataExportOnStarted) showAppToast(said, 'success', 10000);
          return;
        }
        showDataExportFailure(result);
      } catch (error) {
        dataExportInProgress = false;
        showDataExportFailure(error);
      } finally {
        dataExportInProgress = false;
        if (progressEl) progressEl.hidden = true;
        if (cancelBtn) cancelBtn.hidden = false;
        if (confirmBtn) confirmBtn.hidden = false;
        if (cancelExportBtn) {
          cancelExportBtn.hidden = true;
          cancelExportBtn.disabled = false;
          cancelExportBtn.textContent = 'Cancel export';
        }
        if (!modal.classList.contains('hidden')) confirmBtn.focus();
      }
    });

    modal.addEventListener('click', (event) => {
      if (event.target === modal && !dataExportInProgress) {
        closeDataExportZipModal({ restoreFocus: false });
      }
    });
  }
}
