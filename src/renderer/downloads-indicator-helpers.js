(function initDownloadsIndicatorHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.downloadsIndicatorHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildDownloadsIndicatorHelpers() {
  'use strict';

  const FAILURE_AUTO_CLEAR_MS = 10000;

  const AI_ADDON_ACTIVE_PHASES = new Set([
    'downloading',
    'downloading-runtime',
    'downloading-dependencies',
    'extracting',
    'extracting-runtime',
    'validating',
  ]);

  const AI_ADDON_TERMINAL_CLEAN_STATUSES = new Set([
    'ready',
    'notConfigured',
    'unsupported',
  ]);

  const AI_ADDON_TERMINAL_CLEAN_PHASES = new Set([
    'ready',
    'completed',
    'notConfigured',
    'unsupported',
  ]);

  const PARAKEET_ACTIVE_PHASES = new Set([
    'checking-device',
    'downloading',
    'verifying',
    'waiting-for-validation',
    'validating',
  ]);

  const PARAKEET_PHASE_MESSAGES = Object.freeze({
    'checking-device': 'Checking GPU and CUDA driver…',
    downloading: 'Downloading Parakeet v3…',
    verifying: 'Verifying downloaded files…',
    'waiting-for-validation': 'Waiting for AI work to finish…',
    validating: 'Testing Parakeet v3…',
  });

  const AI_ADDON_PHASE_MESSAGES = Object.freeze({
    downloading: 'Downloading…',
    'downloading-runtime': 'Downloading runtime…',
    'downloading-dependencies': 'Downloading dependencies…',
    extracting: 'Extracting files…',
    'extracting-runtime': 'Extracting runtime…',
    validating: 'Validating setup…',
  });

  function formatCompactBytes(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value <= 0) return '0 B';
    const kb = 1024;
    const mb = kb * 1024;
    const gb = mb * 1024;
    if (value < kb) return `${Math.round(value)} B`;
    if (value < mb) return `${Math.round(value / kb)} KB`;
    if (value < gb) {
      const mbs = value / mb;
      return mbs < 10 ? `${mbs.toFixed(1)} MB` : `${Math.round(mbs)} MB`;
    }
    return `${(value / gb).toFixed(2)} GB`;
  }

  function formatCompactSpeed(speedBytesPerSec) {
    const speed = Number(speedBytesPerSec);
    if (!Number.isFinite(speed) || speed <= 0) return '';
    const kb = 1024;
    const mb = kb * 1024;
    const gb = mb * 1024;
    if (speed < kb) return `${Math.round(speed)} B/s`;
    if (speed < mb) return `${Math.round(speed / kb)} KB/s`;
    if (speed < gb) return `${(speed / mb).toFixed(1)} MB/s`;
    return `${(speed / gb).toFixed(2)} GB/s`;
  }

  function formatCompactEta(etaSeconds) {
    if (etaSeconds == null || etaSeconds === '') return '';
    const value = Number(etaSeconds);
    if (!Number.isFinite(value) || value < 0) return '';
    if (value < 1) return '< 1s left';
    const total = Math.round(value);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m left` : `${hours}h left`;
    if (minutes > 0) return seconds > 0 ? `${minutes}m ${seconds}s left` : `${minutes}m left`;
    return `${seconds}s left`;
  }

  function clampPercent(value) {
    if (value == null || value === '') return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    return Math.max(0, Math.min(100, Math.round(numeric)));
  }

  function normalizeNonNegativeInt(value) {
    if (value == null || value === '') return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric < 0) return null;
    return Math.floor(numeric);
  }

  function normalizePositiveInt(value) {
    if (value == null || value === '') return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    return Math.floor(numeric);
  }

  function createDownloadsIndicatorState() {
    return { entries: {} };
  }

  function cloneStateWithEntry(state, id, nextEntry) {
    const entries = state && state.entries ? { ...state.entries } : {};
    if (nextEntry == null) {
      if (!Object.prototype.hasOwnProperty.call(entries, id)) {
        return state || createDownloadsIndicatorState();
      }
      delete entries[id];
    } else {
      entries[id] = nextEntry;
    }
    return { entries };
  }

  function resolveAiAddonLabel(feature, modelId, resolveModelLabel) {
    if (feature === 'diarization') {
      return 'Speaker Identification';
    }
    const modelName = modelId && typeof resolveModelLabel === 'function'
      ? String(resolveModelLabel(modelId) || '').trim()
      : '';
    return modelName ? `Summaries & Chat (${modelName})` : 'Summaries & Chat';
  }

  function resolveParakeetLabel(operation) {
    const op = String(operation || '').toLowerCase();
    if (op === 'repair') return 'Parakeet v3 (Repair)';
    if (op === 'validate') return 'Parakeet v3 (Check)';
    return 'Parakeet v3';
  }

  function isCancelledPhase(phase) {
    const normalized = String(phase || '').toLowerCase();
    return normalized === 'cancelled' || normalized === 'canceled';
  }

  function applyAiAddonProgress(state, progress, options = {}) {
    if (!progress || typeof progress !== 'object') {
      return state || createDownloadsIndicatorState();
    }
    const feature = progress.feature;
    if (feature !== 'diarization' && feature !== 'summary') {
      return state || createDownloadsIndicatorState();
    }

    const currentState = state && state.entries ? state : createDownloadsIndicatorState();
    const existing = currentState.entries[feature] || null;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const phase = String(progress.phase || '').trim();
    const status = String(progress.status || '').trim();
    const modelId = (typeof progress.modelId === 'string' && progress.modelId.trim())
      ? progress.modelId.trim()
      : (existing ? existing.modelId : null);
    const label = resolveAiAddonLabel(feature, modelId, options.resolveModelLabel);
    const settingsTarget = feature === 'diarization' ? 'diarization' : 'summary';

    if (isCancelledPhase(phase)) {
      return cloneStateWithEntry(currentState, feature, null);
    }

    if (phase === 'error' || status === 'error') {
      return cloneStateWithEntry(currentState, feature, {
        id: feature,
        source: feature,
        label,
        modelId,
        operationId: null,
        operation: existing ? existing.operation : null,
        status: 'error',
        phase: 'error',
        percent: null,
        downloadedBytes: null,
        totalBytes: null,
        speedBytesPerSec: null,
        etaSeconds: null,
        message: String(progress.message || '').trim() || `${label} setup failed.`,
        cancellable: false,
        settingsTarget,
        startedAt: existing ? existing.startedAt : now,
        updatedAt: now,
        errorAt: now,
      });
    }

    if (AI_ADDON_TERMINAL_CLEAN_STATUSES.has(status) || AI_ADDON_TERMINAL_CLEAN_PHASES.has(phase)) {
      return cloneStateWithEntry(currentState, feature, null);
    }

    if (!AI_ADDON_ACTIVE_PHASES.has(phase)) {
      return currentState;
    }

    const keepCancelling = Boolean(existing && existing.status === 'cancelling');
    const downloadedBytes = normalizeNonNegativeInt(progress.downloadedBytes);
    const totalBytes = normalizePositiveInt(progress.totalBytes);
    const speedBytesPerSec = normalizePositiveInt(progress.speedBytesPerSec);
    const etaSeconds = normalizeNonNegativeInt(progress.etaSeconds);

    let percent = clampPercent(progress.percent);
    if (percent === null && downloadedBytes !== null && totalBytes !== null) {
      percent = clampPercent((downloadedBytes / totalBytes) * 100);
    }

    return cloneStateWithEntry(currentState, feature, {
      id: feature,
      source: feature,
      label,
      modelId,
      operationId: null,
      operation: existing ? existing.operation : 'setup',
      status: keepCancelling ? 'cancelling' : 'active',
      phase,
      percent,
      downloadedBytes,
      totalBytes,
      speedBytesPerSec,
      etaSeconds,
      message: keepCancelling
        ? (existing.message || 'Cancelling…')
        : (String(progress.message || '').trim() || AI_ADDON_PHASE_MESSAGES[phase] || 'Working…'),
      cancellable: !keepCancelling,
      settingsTarget,
      startedAt: existing ? existing.startedAt : now,
      updatedAt: now,
      errorAt: null,
    });
  }

  function applyParakeetSetupProgress(state, event, options = {}) {
    if (!event || typeof event !== 'object') {
      return state || createDownloadsIndicatorState();
    }

    const currentState = state && state.entries ? state : createDownloadsIndicatorState();
    const existing = currentState.entries.parakeet || null;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const phase = String(event.phase || '').trim().toLowerCase();
    const status = String(event.status || '').trim().toLowerCase();
    const operationId = (typeof event.operationId === 'string' && event.operationId.trim())
      ? event.operationId.trim()
      : (existing ? existing.operationId : null);
    const operation = (typeof event.operation === 'string' && event.operation.trim())
      ? event.operation.trim().toLowerCase()
      : (existing ? existing.operation : 'install');
    const label = resolveParakeetLabel(operation);

    if (isCancelledPhase(phase) || event.code === 'AI_ADDON_SETUP_CANCELLED' || event.code === 'PARAKEET_SETUP_CANCELLED') {
      return cloneStateWithEntry(currentState, 'parakeet', null);
    }

    if (phase === 'error' || phase === 'failed' || status === 'error') {
      return cloneStateWithEntry(currentState, 'parakeet', {
        id: 'parakeet',
        source: 'parakeet',
        label,
        modelId: null,
        operationId,
        operation,
        status: 'error',
        phase: 'error',
        percent: null,
        downloadedBytes: null,
        totalBytes: null,
        speedBytesPerSec: null,
        etaSeconds: null,
        message: String(event.message || '').trim() || 'Parakeet v3 setup failed.',
        cancellable: false,
        settingsTarget: 'transcription',
        startedAt: existing ? existing.startedAt : now,
        updatedAt: now,
        errorAt: now,
      });
    }

    if (phase === 'completed' || phase === 'ready' || status === 'ready') {
      return cloneStateWithEntry(currentState, 'parakeet', null);
    }

    if (!PARAKEET_ACTIVE_PHASES.has(phase)) {
      return currentState;
    }

    const sameOperation = !operationId || !existing || !existing.operationId || existing.operationId === operationId;
    const keepCancelling = Boolean(existing && existing.status === 'cancelling' && sameOperation);
    const downloadedBytes = normalizeNonNegativeInt(event.downloadedBytes);
    const totalBytes = normalizePositiveInt(event.totalBytes);
    const speedBytesPerSec = normalizePositiveInt(event.speedBytesPerSec);
    const etaSeconds = normalizeNonNegativeInt(event.etaSeconds);

    let percent = null;
    if (phase === 'downloading') {
      if (downloadedBytes !== null && totalBytes !== null) {
        percent = clampPercent((downloadedBytes / totalBytes) * 100);
      } else {
        percent = clampPercent(event.percent);
      }
    }

    return cloneStateWithEntry(currentState, 'parakeet', {
      id: 'parakeet',
      source: 'parakeet',
      label,
      modelId: null,
      operationId,
      operation,
      status: keepCancelling ? 'cancelling' : 'active',
      phase,
      percent,
      downloadedBytes: phase === 'downloading' ? downloadedBytes : null,
      totalBytes: phase === 'downloading' ? totalBytes : null,
      speedBytesPerSec: phase === 'downloading' ? speedBytesPerSec : null,
      etaSeconds: phase === 'downloading' ? etaSeconds : null,
      message: keepCancelling
        ? (existing.message || 'Cancelling…')
        : (String(event.message || '').trim() || PARAKEET_PHASE_MESSAGES[phase] || 'Working…'),
      cancellable: !keepCancelling,
      settingsTarget: 'transcription',
      startedAt: existing && sameOperation ? existing.startedAt : now,
      updatedAt: now,
      errorAt: null,
    });
  }

  function markDownloadCancelling(state, id, options = {}) {
    const currentState = state && state.entries ? state : createDownloadsIndicatorState();
    const existing = currentState.entries[id];
    if (!existing || existing.status === 'error') {
      return currentState;
    }
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    return cloneStateWithEntry(currentState, id, {
      ...existing,
      status: 'cancelling',
      cancellable: false,
      message: String(options.message || '').trim() || 'Cancelling…',
      updatedAt: now,
    });
  }

  function markDownloadFailed(state, id, options = {}) {
    if (!id) return state || createDownloadsIndicatorState();
    const currentState = state && state.entries ? state : createDownloadsIndicatorState();
    const existing = currentState.entries[id] || null;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const source = options.source || (existing ? existing.source : String(id));
    const label = options.label
      || (existing ? existing.label : null)
      || (source === 'parakeet'
        ? resolveParakeetLabel(options.operation)
        : (source === 'diarization' || source === 'summary'
          ? resolveAiAddonLabel(source, options.modelId, options.resolveModelLabel)
          : String(id)));
    const settingsTarget = options.settingsTarget
      || (existing ? existing.settingsTarget : null)
      || (source === 'parakeet' ? 'transcription' : (source === 'diarization' ? 'diarization' : 'summary'));
    return cloneStateWithEntry(currentState, id, {
      id,
      source,
      label,
      modelId: options.modelId !== undefined ? options.modelId : (existing ? existing.modelId : null),
      operationId: options.operationId !== undefined ? options.operationId : (existing ? existing.operationId : null),
      operation: options.operation !== undefined ? options.operation : (existing ? existing.operation : null),
      status: 'error',
      phase: 'error',
      percent: null,
      downloadedBytes: null,
      totalBytes: null,
      speedBytesPerSec: null,
      etaSeconds: null,
      message: String(options.message || '').trim() || `${label} failed.`,
      cancellable: false,
      settingsTarget,
      startedAt: existing ? existing.startedAt : now,
      updatedAt: now,
      errorAt: now,
    });
  }

  function clearDownloadEntry(state, id) {
    if (!id) return state || createDownloadsIndicatorState();
    const currentState = state && state.entries ? state : createDownloadsIndicatorState();
    return cloneStateWithEntry(currentState, id, null);
  }

  function upsertCustomDownloadEntry(state, entry, options = {}) {
    if (!entry || typeof entry !== 'object' || !entry.id) {
      return state || createDownloadsIndicatorState();
    }
    const currentState = state && state.entries ? state : createDownloadsIndicatorState();
    const id = String(entry.id).trim();
    if (!id) return currentState;

    const status = String(entry.status || 'active').trim().toLowerCase();
    const phase = String(entry.phase || '').trim().toLowerCase();
    if (status === 'completed' || status === 'ready' || status === 'cancelled' || status === 'canceled' || isCancelledPhase(phase)) {
      return cloneStateWithEntry(currentState, id, null);
    }

    const existing = currentState.entries[id] || null;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const isError = status === 'error' || phase === 'error';
    const isCancelling = !isError && status === 'cancelling';
    const downloadedBytes = normalizeNonNegativeInt(entry.downloadedBytes);
    const totalBytes = normalizePositiveInt(entry.totalBytes);
    const speedBytesPerSec = normalizePositiveInt(entry.speedBytesPerSec);
    const etaSeconds = normalizeNonNegativeInt(entry.etaSeconds);

    let percent = isError ? null : clampPercent(entry.percent);
    if (!isError && percent === null && downloadedBytes !== null && totalBytes !== null) {
      percent = clampPercent((downloadedBytes / totalBytes) * 100);
    }

    return cloneStateWithEntry(currentState, id, {
      id,
      source: String(entry.source || (existing ? existing.source : 'custom')),
      label: String(entry.label || (existing ? existing.label : id)),
      modelId: entry.modelId !== undefined ? entry.modelId : (existing ? existing.modelId : null),
      operationId: entry.operationId !== undefined ? entry.operationId : (existing ? existing.operationId : null),
      operation: entry.operation !== undefined ? entry.operation : (existing ? existing.operation : null),
      status: isError ? 'error' : (isCancelling ? 'cancelling' : 'active'),
      phase: phase || (isError ? 'error' : 'downloading'),
      percent,
      downloadedBytes: isError ? null : downloadedBytes,
      totalBytes: isError ? null : totalBytes,
      speedBytesPerSec: isError ? null : speedBytesPerSec,
      etaSeconds: isError ? null : etaSeconds,
      message: String(entry.message || (existing ? existing.message : '')).trim() || (isError ? 'Download failed.' : 'Working…'),
      cancellable: isError || isCancelling ? false : (entry.cancellable !== false),
      settingsTarget: String(entry.settingsTarget || (existing ? existing.settingsTarget : 'ai-addons')),
      startedAt: existing ? existing.startedAt : (Number.isFinite(entry.startedAt) ? entry.startedAt : now),
      updatedAt: now,
      errorAt: isError ? now : null,
    });
  }

  function removeCustomDownloadEntry(state, id) {
    return clearDownloadEntry(state, id);
  }

  function hydrateActiveDownloadsSnapshot(state, snapshot, options = {}) {
    const currentState = state && state.entries ? state : createDownloadsIndicatorState();
    if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.items)) {
      return currentState;
    }

    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const managedSources = new Set(['parakeet', 'diarization', 'summary']);
    const nextEntries = {};

    // Preserve error entries and custom (non-managed) entries; managed active entries are reconciled from main's authoritative snapshot.
    for (const [id, entry] of Object.entries(currentState.entries)) {
      if (entry.status === 'error' || !managedSources.has(entry.source)) {
        nextEntries[id] = entry;
      }
    }

    let nextState = { entries: nextEntries };
    for (const item of snapshot.items) {
      if (!item || typeof item !== 'object') continue;
      const source = String(item.source || item.feature || '').trim();
      if (source === 'parakeet') {
        const phase = String(item.phase || 'downloading').trim().toLowerCase();
        nextState = applyParakeetSetupProgress(nextState, {
          operationId: item.operationId,
          operation: item.operation || 'install',
          phase: PARAKEET_ACTIVE_PHASES.has(phase) ? phase : 'downloading',
          downloadedBytes: item.downloadedBytes,
          totalBytes: item.totalBytes,
          percent: item.percent,
          speedBytesPerSec: item.speedBytesPerSec,
          etaSeconds: item.etaSeconds,
          message: item.message,
        }, { ...options, now: Number.isFinite(item.startedAt) ? item.startedAt : now });
        if (item.status === 'cancelling' || item.cancellable === false) {
          nextState = markDownloadCancelling(nextState, 'parakeet', {
            now,
            message: item.message || 'Cancelling…',
          });
        }
      } else if (source === 'diarization' || source === 'summary') {
        const phase = String(item.phase || 'downloading').trim();
        nextState = applyAiAddonProgress(nextState, {
          feature: source,
          modelId: item.modelId,
          phase: AI_ADDON_ACTIVE_PHASES.has(phase) ? phase : 'downloading',
          percent: item.percent,
          downloadedBytes: item.downloadedBytes,
          totalBytes: item.totalBytes,
          speedBytesPerSec: item.speedBytesPerSec,
          etaSeconds: item.etaSeconds,
          message: item.message,
        }, { ...options, now: Number.isFinite(item.startedAt) ? item.startedAt : now });
        if (item.status === 'cancelling' || item.cancellable === false) {
          nextState = markDownloadCancelling(nextState, source, {
            now,
            message: item.message || 'Cancelling…',
          });
        }
      } else if (item.id) {
        nextState = upsertCustomDownloadEntry(nextState, item, { now });
      }
    }

    return nextState;
  }

  function pruneExpiredErrorEntries(state, options = {}) {
    const currentState = state && state.entries ? state : createDownloadsIndicatorState();
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const maxAgeMs = Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0
      ? options.maxAgeMs
      : FAILURE_AUTO_CLEAR_MS;

    let changed = false;
    const nextEntries = {};
    for (const [id, entry] of Object.entries(currentState.entries)) {
      if (entry.status === 'error' && Number.isFinite(entry.errorAt) && (now - entry.errorAt) >= maxAgeMs) {
        changed = true;
        continue;
      }
      nextEntries[id] = entry;
    }
    return changed ? { entries: nextEntries } : currentState;
  }

  function formatEntryDetailText(entry, options = {}) {
    if (entry.status === 'error') {
      return entry.message || 'Download failed.';
    }
    if (entry.status === 'cancelling') {
      return entry.message || 'Cancelling…';
    }

    const fmtBytes = typeof options.formatCompactBytes === 'function'
      ? options.formatCompactBytes
      : formatCompactBytes;
    const fmtSpeed = typeof options.formatSpeed === 'function'
      ? options.formatSpeed
      : formatCompactSpeed;
    const fmtEta = typeof options.formatEta === 'function'
      ? options.formatEta
      : formatCompactEta;

    const hasDownloaded = entry.downloadedBytes !== null && entry.downloadedBytes >= 0;
    const hasTotal = entry.totalBytes !== null && entry.totalBytes > 0;
    const speedLabel = fmtSpeed(entry.speedBytesPerSec);
    const etaLabel = hasTotal ? fmtEta(entry.etaSeconds) : '';

    if (hasDownloaded || hasTotal || speedLabel || etaLabel) {
      const parts = [];
      if (hasDownloaded && hasTotal) {
        parts.push(`${fmtBytes(entry.downloadedBytes)} / ${fmtBytes(entry.totalBytes)}`);
      } else if (hasDownloaded && entry.downloadedBytes > 0) {
        parts.push(fmtBytes(entry.downloadedBytes));
      }
      if (speedLabel) parts.push(speedLabel);
      if (etaLabel) parts.push(etaLabel);
      if (parts.length > 0) {
        return parts.join(' · ');
      }
    }

    return entry.message || 'Working…';
  }

  function computeOverallPercent(activeEntries) {
    if (!activeEntries.length) return null;

    const allByteWeighted = activeEntries.every(
      (entry) => entry.percent !== null && entry.totalBytes !== null && entry.totalBytes > 0 && entry.downloadedBytes !== null,
    );
    if (allByteWeighted) {
      const downloadedSum = activeEntries.reduce((sum, entry) => sum + entry.downloadedBytes, 0);
      const totalSum = activeEntries.reduce((sum, entry) => sum + entry.totalBytes, 0);
      if (totalSum > 0) {
        return clampPercent((downloadedSum / totalSum) * 100);
      }
    }

    const determinatePercents = activeEntries
      .map((entry) => entry.percent)
      .filter((value) => value !== null);
    if (!determinatePercents.length) {
      return null;
    }

    const sum = determinatePercents.reduce((acc, value) => acc + value, 0);
    return clampPercent(sum / determinatePercents.length);
  }

  function buildDownloadsIndicatorView(state, options = {}) {
    const currentState = state && state.entries ? state : createDownloadsIndicatorState();
    const rawEntries = Object.values(currentState.entries);

    const activeEntries = rawEntries
      .filter((entry) => entry.status === 'active' || entry.status === 'cancelling')
      .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));

    const errorEntries = rawEntries
      .filter((entry) => entry.status === 'error')
      .sort((a, b) => (a.errorAt || a.updatedAt || 0) - (b.errorAt || b.updatedAt || 0));

    const ordered = [...activeEntries, ...errorEntries];
    const activeCount = activeEntries.length;
    const errorCount = errorEntries.length;
    const totalCount = ordered.length;
    const visible = totalCount > 0;
    const hasErrors = errorCount > 0;
    const overallPercent = computeOverallPercent(activeEntries);
    const indeterminate = activeCount > 0 && overallPercent === null;

    let pillLabel = '';
    if (activeCount > 0) {
      pillLabel = activeCount === 1 ? '1 download' : `${activeCount} downloads`;
    } else if (errorCount > 0) {
      pillLabel = errorCount === 1 ? 'Download failed' : `${errorCount} downloads failed`;
    }

    const summaryParts = [];
    if (activeCount > 0) summaryParts.push(`${activeCount} active`);
    if (errorCount > 0) summaryParts.push(`${errorCount} failed`);
    const popoverSummary = summaryParts.join(' · ');

    const pillCountLabel = activeCount > 0
      ? String(activeCount)
      : (errorCount > 0 ? String(errorCount) : '');

    let pillAriaLabel = 'Downloads';
    if (activeCount > 0) {
      const pct = overallPercent !== null ? `, ${overallPercent}% complete` : ', in progress';
      const errSuffix = errorCount > 0 ? `, ${errorCount} failed` : '';
      pillAriaLabel = `${pillLabel}${pct}${errSuffix}. Open downloads details`;
    } else if (errorCount > 0) {
      pillAriaLabel = `${pillLabel}. Open downloads details`;
    }

    const items = ordered.map((entry) => {
      const isError = entry.status === 'error';
      const isCancelling = entry.status === 'cancelling';
      const itemIndeterminate = !isError && entry.percent === null;
      return {
        id: entry.id,
        source: entry.source,
        label: entry.label,
        status: entry.status,
        phase: entry.phase,
        operationId: entry.operationId || null,
        modelId: entry.modelId || null,
        settingsTarget: entry.settingsTarget || 'ai-addons',
        percent: entry.percent,
        percentLabel: entry.percent !== null ? `${entry.percent}%` : '',
        indeterminate: itemIndeterminate,
        detailText: formatEntryDetailText(entry, options),
        canCancel: entry.status === 'active' && Boolean(entry.cancellable),
        isCancelling,
        isError,
      };
    });

    const primarySettingsTarget = ordered.length > 0
      ? (ordered[0].settingsTarget || 'ai-addons')
      : 'ai-addons';

    return {
      visible,
      activeCount,
      errorCount,
      totalCount,
      hasErrors,
      overallPercent,
      indeterminate,
      pillLabel,
      pillCountLabel,
      pillAriaLabel,
      popoverSummary,
      primarySettingsTarget,
      items,
    };
  }

  return {
    FAILURE_AUTO_CLEAR_MS,
    AI_ADDON_ACTIVE_PHASES,
    PARAKEET_ACTIVE_PHASES,
    createDownloadsIndicatorState,
    applyAiAddonProgress,
    applyParakeetSetupProgress,
    markDownloadCancelling,
    markDownloadFailed,
    clearDownloadEntry,
    upsertCustomDownloadEntry,
    removeCustomDownloadEntry,
    hydrateActiveDownloadsSnapshot,
    pruneExpiredErrorEntries,
    buildDownloadsIndicatorView,
  };
}));
