// Settings for storage: usage, clearing caches and the data export.

// ---- Settings: Storage & Data + ZIP64 Export Privacy Modal ----

let dataExportInProgress = false;
let dataExportTriggerElement = null;

function setStorageActionStatus(message, isError = false) {
  const el = document.getElementById('storage-action-status');
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.hidden = true;
    el.classList.remove('error');
    return;
  }
  el.textContent = message;
  el.hidden = false;
  el.classList.toggle('error', Boolean(isError));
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

/** Shows what Recently Deleted uses. Returns its bytes, because the total of main does not count them. */
async function refreshRecentlyDeletedStorage() {
  if (typeof hasRecentlyDeleted !== 'function' || !hasRecentlyDeleted()) return 0;
  const value = getRecentlyDeletedStorageRow().querySelector('.info-value');
  const reply = await refreshRecentlyDeleted();
  const isRead = window.recentlyDeletedHelpers.isList(reply);
  value.textContent = isRead
    ? (typeof formatStorageBytes === 'function' ? formatStorageBytes(reply.totalBytes) : String(reply.totalBytes))
    : 'Could not be read';
  return isRead ? reply.totalBytes : 0;
}

async function refreshStorageUsage() {
  if (!window.electronAPI || typeof window.electronAPI.getStorageUsage !== 'function') {
    return;
  }
  const refreshBtn = document.getElementById('storage-refresh-btn');
  if (refreshBtn) refreshBtn.disabled = true;
  try {
    const recentlyDeletedUsage = refreshRecentlyDeletedStorage();
    const usage = await window.electronAPI.getStorageUsage();
    const rows = typeof buildStorageBreakdownRows === 'function'
      ? buildStorageBreakdownRows(usage)
      : [];
    for (const row of rows) {
      const valueEl = document.querySelector(`[data-storage-category="${row.id}"]`);
      if (valueEl) {
        valueEl.textContent = row.formattedBytes;
      }
    }
    const totalEl = document.getElementById('storage-usage-total');
    if (totalEl) {
      const countedByMain = usage && usage.totalBytes != null
        ? usage.totalBytes
        : rows.reduce((sum, r) => sum + (r.bytes || 0), 0);
      const totalBytes = countedByMain + await recentlyDeletedUsage;
      totalEl.textContent = typeof formatStorageBytes === 'function'
        ? formatStorageBytes(totalBytes)
        : String(totalBytes);
    }
    renderRetiredWhisperCaches(usage);
  } catch (error) {
    console.error('Failed to get storage usage:', error);
    setStorageActionStatus(`Could not calculate storage usage: ${error.message || error}`, true);
  } finally {
    if (refreshBtn) refreshBtn.disabled = false;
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
  try {
    const result = await window.electronAPI.removeRetiredWhisperCache(row.id);
    if (result && result.success) {
      const freed = typeof formatStorageBytes === 'function'
        ? formatStorageBytes(result.freedBytes)
        : `${result.freedBytes || 0} B`;
      setStorageActionStatus(result.removed ? `Removed ${row.label} (${freed} freed).` : `${row.label} was already removed.`);
      await refreshStorageUsage();
    } else {
      setStorageActionStatus((result && result.error) || `Could not remove ${row.label} right now.`, true);
      if (button) button.disabled = false;
    }
  } catch (error) {
    setStorageActionStatus(`Could not remove ${row.label}: ${error.message || error}`, true);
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

function openDataExportZipModal(triggerElement = null) {
  const modal = document.getElementById('data-export-zip-modal');
  const progressEl = document.getElementById('data-export-zip-progress');
  const errorEl = document.getElementById('data-export-zip-error');
  const cancelBtn = document.getElementById('data-export-zip-cancel-btn');
  const cancelExportBtn = document.getElementById('data-export-zip-cancel-export-btn');
  const confirmBtn = document.getElementById('data-export-zip-confirm-btn');
  if (!modal) return;

  dataExportTriggerElement = triggerElement || document.activeElement;
  dataExportInProgress = false;
  if (progressEl) progressEl.hidden = true;
  if (errorEl) {
    errorEl.textContent = '';
    errorEl.hidden = true;
  }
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
  document.getElementById('data-export-zip-title')?.focus();
}

function closeDataExportZipModal({ restoreFocus = true } = {}) {
  if (dataExportInProgress) return;
  const modal = document.getElementById('data-export-zip-modal');
  if (!modal) return;
  modal.classList.add('hidden');
  const trigger = dataExportTriggerElement;
  dataExportTriggerElement = null;
  if (restoreFocus && trigger && typeof trigger.focus === 'function' && !trigger.disabled) {
    trigger.focus();
  }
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
          setStorageActionStatus(`Could not open data folder: ${result.error || 'unknown error'}`, true);
        }
      } catch (error) {
        setStorageActionStatus(`Could not open data folder: ${error.message || error}`, true);
      }
    });
  }

  const clearCachesBtn = document.getElementById('storage-clear-caches-btn');
  if (clearCachesBtn && clearCachesBtn.dataset.bound !== 'true') {
    clearCachesBtn.dataset.bound = 'true';
    clearCachesBtn.addEventListener('click', async () => {
      if (!window.electronAPI || typeof window.electronAPI.clearTransientCaches !== 'function') return;
      const confirmed = confirm(
        'Clear transient caches?\n\nThis removes leftover temporary download files. Any AI model download that was interrupted will start again from the beginning.\n\nRecordings, transcripts, summaries, chat history, and installed AI models will not be affected.',
      );
      if (!confirmed) return;
      clearCachesBtn.disabled = true;
      setStorageActionStatus('Clearing transient caches…');
      try {
        const result = await window.electronAPI.clearTransientCaches();
        if (result && result.success) {
          const freed = typeof formatStorageBytes === 'function'
            ? formatStorageBytes(result.freedBytes)
            : `${result.freedBytes || 0} B`;
          const count = Number(result.removedCount) || 0;
          setStorageActionStatus(
            count > 0
              ? `Cleared ${count} cached item${count === 1 ? '' : 's'} (${freed} freed).`
              : 'Transient caches are already clean.',
          );
          await refreshStorageUsage();
        } else {
          setStorageActionStatus((result && result.error) || 'Could not clear transient caches right now.', true);
        }
      } catch (error) {
        setStorageActionStatus(`Could not clear transient caches: ${error.message || error}`, true);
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
    const errorEl = document.getElementById('data-export-zip-error');

    if (window.electronAPI && typeof window.electronAPI.onDataExportProgress === 'function') {
      registerCleanup(window.electronAPI.onDataExportProgress((progress) => {
        if (dataExportInProgress) {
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
      if (errorEl) {
        errorEl.textContent = '';
        errorEl.hidden = true;
      }
      if (progressEl) progressEl.hidden = false;
      updateDataExportProgressUi({ phase: 'scanning', percent: 0, completedFiles: 0, totalFiles: 0 });
      if (cancelBtn) cancelBtn.hidden = true;
      if (confirmBtn) confirmBtn.hidden = true;
      if (cancelExportBtn) {
        cancelExportBtn.hidden = false;
        cancelExportBtn.disabled = false;
        cancelExportBtn.textContent = 'Cancel export';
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
          setStorageActionStatus([`Exported ${count} files${size} to ${destination}.`, ...notes].join(' '));
          return;
        }
        const message = (result && result.error) || 'Data export failed.';
        if (errorEl) {
          errorEl.textContent = message;
          errorEl.hidden = false;
        }
      } catch (error) {
        dataExportInProgress = false;
        if (errorEl) {
          errorEl.textContent = `Data export failed: ${error.message || error}`;
          errorEl.hidden = false;
        }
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
      }
    });

    modal.addEventListener('click', (event) => {
      if (event.target === modal && !dataExportInProgress) {
        closeDataExportZipModal({ restoreFocus: false });
      }
    });

    modal.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !dataExportInProgress) {
        event.preventDefault();
        closeDataExportZipModal();
      }
    });
  }
}
