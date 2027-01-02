(function initDownloadsIndicatorHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(() => require('./formatters'), () => require('./transcription-error-helpers'), () => require('./ai-addon-error-helpers'));
    return;
  }

  root.downloadsIndicatorHelpers = factory(() => root.formatters, () => root.transcriptionErrorHelpers, () => root.aiAddonErrorHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildDownloadsIndicatorHelpers(getFormatters, getTranscriptionErrorHelpers, getAiAddonErrorHelpers) {
  'use strict';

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

  const FAILED_STATES = new Set(['error', 'failed']);
  const CLEAN_TERMINAL_STATES = new Set(['ready', 'completed', 'cancelled', 'canceled', 'notConfigured', 'unsupported']);

  const PARAKEET_ACTIVE_PHASES = new Set([
    'checking-device',
    'downloading',
    'verifying',
    'waiting-for-validation',
    'validating',
  ]);

  const QWEN3_ASR_ACTIVE_PHASES = new Set([
    'checking-device',
    'downloading',
    'downloading-model',
    'downloading-runtime',
    'extracting',
    'extracting-runtime',
    'verifying',
    'waiting-for-validation',
    'validating',
    'finalizing',
  ]);

  const PARAKEET_PHASE_MESSAGES = Object.freeze({
    'checking-device': 'Checking graphics card (CUDA driver)…',
    downloading: 'Downloading Parakeet v3…',
    verifying: 'Checking download…',
    'waiting-for-validation': 'Waiting for other work',
    validating: 'Checking download…',
  });

  const AI_ADDON_PHASE_MESSAGES = Object.freeze({
    downloading: 'Downloading…',
    'downloading-runtime': 'Downloading…',
    'downloading-dependencies': 'Downloading…',
    extracting: 'Unpacking files…',
    'extracting-runtime': 'Unpacking files…',
    validating: 'Checking download…',
  });

  function formatCompactSpeed(speedBytesPerSec) {
    const speed = Number(speedBytesPerSec);
    if (!Number.isFinite(speed) || speed <= 0) return '';
    const kb = 1000;
    const mb = kb * 1000;
    const gb = mb * 1000;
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

  // The top bar names what a download is for. Model names stand in Settings, where "View in Settings" leads.
  const SPEECH_LABEL = 'Speech transcription';

  function resolveAiAddonLabel(feature) {
    return feature === 'diarization' ? 'Speaker Identification' : 'Summaries & Chat';
  }

  function resolveSpeechLabel(operation) {
    return String(operation || '').trim().toLowerCase() === 'repair' ? `${SPEECH_LABEL} (Repair)` : SPEECH_LABEL;
  }

  /** "TinyASR Persian" names its language, which is what the download is for. */
  function resolveTinyAsrLabel(name, operation) {
    const language = String(name || '').replace(/^TinyASR\s*/, '').trim();
    return language ? resolveSpeechLabel(operation).replace(SPEECH_LABEL, language) : resolveSpeechLabel(operation);
  }

  // "Check setup" tests what is already installed. It downloads nothing, so it is never listed here.
  function isCheckOnly(operation) {
    return String(operation || '').trim().toLowerCase() === 'validate';
  }

  // The set-ups that go on where they stopped. Another entry, such as a CUDA upgrade, can only be cancelled.
  const PAUSABLE_SOURCES = new Set(['parakeet', 'qwen3-asr', 'tinyasr', 'diarization', 'summary']);
  const canPauseDownload = (entry) => PAUSABLE_SOURCES.has(entry.source);
  const readContinuing = ({ continuedFromBytes, startedAgain }) => ({
    ...(continuedFromBytes > 0 ? { continuedFromBytes } : {}), ...(startedAgain ? { startedAgain } : {}),
  });

  function isCancelledPhase(phase) {
    const normalized = String(phase || '').toLowerCase();
    return normalized === 'cancelled' || normalized === 'canceled';
  }

  function isFailure(entry) {
    return Boolean(entry && entry.status === 'error');
  }

  // An attempt that already failed never lends its model, start time or message to the next one.
  function getLiveEntry(entry) {
    return entry && !isFailure(entry) ? entry : null;
  }

  // Parakeet and Speaker Identification are single targets; Summaries & Chat has one per model.
  // An unknown model on either side counts as the same target.
  function isSameTarget(source, modelIdA, modelIdB) {
    return source !== 'summary' || !modelIdA || !modelIdB || modelIdA === modelIdB;
  }

  // Only one summary setup runs at a time, so it uses the 'summary' slot. A pinned failure for a
  // different model is kept under its own ID instead of being overwritten by the new attempt.
  function shelveOtherModelFailure(state, id, modelId) {
    const existing = state.entries[id];
    if (!isFailure(existing) || isSameTarget(id, existing.modelId, modelId)) {
      return state;
    }
    const shelvedId = `${id}:${existing.modelId}`;
    const entries = { ...state.entries, [shelvedId]: { ...existing, id: shelvedId } };
    delete entries[id];
    return { entries };
  }

  // A new attempt owns the slot: its own earlier failure goes, other models' failures stay pinned.
  function beginDownloadAttempt(state, id, options = {}) {
    const currentState = state && state.entries ? state : createDownloadsIndicatorState();
    if (!id) return currentState;
    const modelId = options.modelId || null;
    let nextState = shelveOtherModelFailure(currentState, id, modelId);
    if (modelId) {
      nextState = cloneStateWithEntry(nextState, `${id}:${modelId}`, null);
    }
    return isFailure(nextState.entries[id]) ? cloneStateWithEntry(nextState, id, null) : nextState;
  }

  // Clears failures made stale by a later success or removal of the same target, including a
  // multi-step failure (CUDA migration) that stopped on that target. Never touches live entries.
  function clearResolvedFailures(state, source, options = {}) {
    const currentState = state && state.entries ? state : createDownloadsIndicatorState();
    const modelId = options.modelId || null;
    const entries = {};
    let changed = false;
    for (const [id, entry] of Object.entries(currentState.entries)) {
      const resolver = entry.resolvedBy;
      const resolved = isFailure(entry) && (
        (entry.source === source && isSameTarget(source, entry.modelId, modelId))
        || Boolean(resolver && resolver.source === source && isSameTarget(source, resolver.modelId, modelId))
      );
      if (resolved) changed = true;
      else entries[id] = entry;
    }
    return changed ? { entries } : currentState;
  }

  // Cancelled or finished work leaves the slot, unless the slot holds another model's failure.
  function releaseSlot(state, id, modelId) {
    const existing = state.entries[id];
    if (isFailure(existing) && !isSameTarget(id, existing.modelId, modelId)) {
      return state;
    }
    return cloneStateWithEntry(state, id, null);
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
    const live = getLiveEntry(currentState.entries[feature]);
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const phase = String(progress.phase || '').trim();
    const status = String(progress.status || '').trim();
    const modelId = (typeof progress.modelId === 'string' && progress.modelId.trim())
      ? progress.modelId.trim()
      : (live ? live.modelId : null);
    const label = resolveAiAddonLabel(feature);
    const settingsTarget = feature === 'diarization' ? 'diarization' : 'summary';

    const checkOnly = isCheckOnly(progress.operation);

    if (isCancelledPhase(phase)) {
      return checkOnly ? currentState : releaseSlot(currentState, feature, modelId);
    }

    if (phase === 'error' || status === 'error') {
      if (checkOnly) return currentState;
      return cloneStateWithEntry(beginDownloadAttempt(currentState, feature, { modelId }), feature, {
        id: feature,
        source: feature,
        label,
        modelId,
        operationId: null,
        operation: live ? live.operation : null,
        status: 'error',
        phase: 'error',
        percent: null,
        downloadedBytes: null,
        totalBytes: null,
        speedBytesPerSec: null,
        etaSeconds: null,
        message: String(progress.message || '').trim(),
        cancellable: false,
        settingsTarget,
        startedAt: live ? live.startedAt : now,
        updatedAt: now,
      });
    }

    if (AI_ADDON_TERMINAL_CLEAN_STATUSES.has(status) || AI_ADDON_TERMINAL_CLEAN_PHASES.has(phase)) {
      const releasedState = releaseSlot(currentState, feature, modelId);
      return status === 'unsupported' || phase === 'unsupported'
        ? releasedState
        : clearResolvedFailures(releasedState, feature, { modelId });
    }

    if (checkOnly || !AI_ADDON_ACTIVE_PHASES.has(phase)) {
      return currentState;
    }

    const keepCancelling = Boolean(live && live.status === 'cancelling');
    // Past the point of no return, a run stays uncancellable until it ends.
    const canCancel = !keepCancelling && progress.cancellable !== false && !(live && live.cancellable === false);
    const downloadedBytes = normalizeNonNegativeInt(progress.downloadedBytes);
    const totalBytes = normalizePositiveInt(progress.totalBytes);
    const speedBytesPerSec = normalizePositiveInt(progress.speedBytesPerSec);
    const etaSeconds = normalizeNonNegativeInt(progress.etaSeconds);

    let percent = clampPercent(progress.percent);
    if (percent === null && downloadedBytes !== null && totalBytes !== null) {
      percent = clampPercent((downloadedBytes / totalBytes) * 100);
    }

    return cloneStateWithEntry(beginDownloadAttempt(currentState, feature, { modelId }), feature, {
      id: feature,
      source: feature,
      label,
      modelId,
      operationId: null,
      operation: progress.operation || (live ? live.operation : 'setup'),
      status: keepCancelling ? 'cancelling' : 'active',
      phase,
      percent,
      downloadedBytes,
      totalBytes,
      speedBytesPerSec,
      etaSeconds,
      ...readContinuing(progress),
      message: keepCancelling
        ? (live.message || 'Cancelling…')
        : (String(progress.message || '').trim() || AI_ADDON_PHASE_MESSAGES[phase] || 'Working…'),
      cancellable: canCancel,
      settingsTarget,
      startedAt: live ? live.startedAt : now,
      updatedAt: now,
    });
  }

  function applyParakeetSetupProgress(state, event, options = {}) {
    if (!event || typeof event !== 'object') {
      return state || createDownloadsIndicatorState();
    }

    const currentState = state && state.entries ? state : createDownloadsIndicatorState();
    const existing = currentState.entries.parakeet || null;
    const live = getLiveEntry(existing);
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const phase = String(event.phase || '').trim().toLowerCase();
    const status = String(event.status || '').trim().toLowerCase();
    const eventOperationId = (typeof event.operationId === 'string' && event.operationId.trim())
      ? event.operationId.trim()
      : null;
    const operationId = eventOperationId || (live ? live.operationId : null);
    const operation = (typeof event.operation === 'string' && event.operation.trim())
      ? event.operation.trim().toLowerCase()
      : (live ? live.operation : 'install');
    const label = resolveSpeechLabel(operation);

    const checkOnly = isCheckOnly(event.operation);

    if (isCancelledPhase(phase) || event.code === 'AI_ADDON_SETUP_CANCELLED' || event.code === 'PARAKEET_SETUP_CANCELLED') {
      return checkOnly ? currentState : cloneStateWithEntry(currentState, 'parakeet', null);
    }

    if (phase === 'error' || phase === 'failed' || status === 'error') {
      if (checkOnly) return currentState;
      return cloneStateWithEntry(currentState, 'parakeet', {
        id: 'parakeet',
        source: 'parakeet',
        label,
        modelId: null,
        operationId: eventOperationId,
        operation,
        status: 'error',
        phase: 'error',
        percent: null,
        downloadedBytes: null,
        totalBytes: null,
        speedBytesPerSec: null,
        etaSeconds: null,
        code: event.code || null,
        message: String(event.message || '').trim(),
        cancellable: false,
        settingsTarget: 'transcription',
        startedAt: live ? live.startedAt : now,
        updatedAt: now,
      });
    }

    if (phase === 'completed' || phase === 'ready' || status === 'ready') {
      return clearResolvedFailures(cloneStateWithEntry(currentState, 'parakeet', null), 'parakeet');
    }

    if (checkOnly || !PARAKEET_ACTIVE_PHASES.has(phase)) {
      return currentState;
    }

    // A late progress tick from the attempt that already failed must not revive it.
    if (isFailure(existing) && eventOperationId && existing.operationId === eventOperationId) {
      return currentState;
    }

    const sameOperation = !operationId || !live || !live.operationId || live.operationId === operationId;
    const keepCancelling = Boolean(live && live.status === 'cancelling' && sameOperation);
    const canCancel = !keepCancelling && event.cancellable !== false
      && !(live && sameOperation && live.cancellable === false);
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
      ...(phase === 'downloading' ? readContinuing(event) : {}),
      message: keepCancelling
        ? (live.message || 'Cancelling…')
        : (String(event.message || '').trim() || PARAKEET_PHASE_MESSAGES[phase] || 'Working…'),
      cancellable: canCancel,
      settingsTarget: 'transcription',
      startedAt: live && sameOperation ? live.startedAt : now,
      updatedAt: now,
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
    const currentState = beginDownloadAttempt(state, id, { modelId: options.modelId });
    const existing = currentState.entries[id] || null;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const source = options.source || (existing ? existing.source : String(id));
    const label = options.label
      || (existing ? existing.label : null)
      || (source === 'parakeet'
        ? resolveSpeechLabel(options.operation)
        : (source === 'diarization' || source === 'summary'
          ? resolveAiAddonLabel(source)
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
      code: options.code || null,
      message: String(options.message || '').trim(),
      cancellable: false,
      settingsTarget,
      startedAt: existing ? existing.startedAt : now,
      updatedAt: now,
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
    const live = getLiveEntry(existing);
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

    const engine = typeof entry.engine === 'string' && entry.engine.trim()
      ? entry.engine.trim()
      : (existing && existing.engine ? existing.engine : null);

    return cloneStateWithEntry(currentState, id, {
      id,
      source: String(entry.source || (existing ? existing.source : 'custom')),
      ...(engine ? { engine } : {}),
      label: String(entry.label || (existing ? existing.label : id)),
      modelId: entry.modelId !== undefined ? entry.modelId : (live ? live.modelId : null),
      operationId: entry.operationId !== undefined ? entry.operationId : (live ? live.operationId : null),
      operation: entry.operation !== undefined ? entry.operation : (live ? live.operation : null),
      status: isError ? 'error' : (isCancelling ? 'cancelling' : 'active'),
      phase: phase || (isError ? 'error' : 'downloading'),
      percent,
      downloadedBytes: isError ? null : downloadedBytes,
      totalBytes: isError ? null : totalBytes,
      speedBytesPerSec: isError ? null : speedBytesPerSec,
      etaSeconds: isError ? null : etaSeconds,
      ...(isError ? {} : readContinuing(entry)),
      message: String(entry.message || (live && !isError ? live.message : '')).trim() || (isError ? (engine ? '' : 'Download failed.') : 'Working…'),
      cancellable: isError || isCancelling ? false : (entry.cancellable !== false),
      settingsTarget: String(entry.settingsTarget || (existing ? existing.settingsTarget : 'ai-addons')),
      startedAt: live ? live.startedAt : (Number.isFinite(entry.startedAt) ? entry.startedAt : now),
      updatedAt: now,
      ...(isError && entry.resolvedBy ? { resolvedBy: entry.resolvedBy } : {}),
      ...(isError ? { code: entry.code || null, errorDetails: String(entry.errorDetails || '') } : {}),
      ...(!isError && entry.covers ? { covers: entry.covers } : {}),
    });
  }

  /** One entry for each TinyASR model, from a progress event of main or a row of its snapshot. A check is not listed. */
  function applyTinyAsrProgress(state, event, options = {}) {
    const currentState = state && state.entries ? state : createDownloadsIndicatorState();
    if (!event || !event.modelId || isCheckOnly(event.operation)) return currentState;
    const id = `tinyasr:${event.modelId}`;
    const phase = String(event.phase || '').toLowerCase();
    const existing = currentState.entries[id];
    // The answer to a cancel takes a moment, and the download still reports until then.
    const isCancelling = existing?.status === 'cancelling' && existing.operationId === event.operationId;
    const running = isCancelling || event.status === 'cancelling' ? 'cancelling' : 'active';
    return upsertCustomDownloadEntry(currentState, {
      id,
      source: 'tinyasr',
      engine: 'tinyasr',
      label: resolveTinyAsrLabel(event.label, event.operation),
      modelId: event.modelId,
      operationId: event.operationId,
      operation: event.operation,
      phase,
      status: ['completed', 'error'].includes(phase) ? phase : running,
      percent: event.percent,
      // After the download its message says what happens.
      ...(phase.startsWith('downloading') ? {
        downloadedBytes: event.downloadedBytes, totalBytes: event.totalBytes, speedBytesPerSec: event.speedBytesPerSec, etaSeconds: event.etaSeconds,
        ...readContinuing(event),
      } : {}),
      message: isCancelling ? existing.message : event.message,
      code: event.code,
      cancellable: event.cancellable,
      startedAt: event.startedAt,
      settingsTarget: 'transcription',
    }, options);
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
    const managedSources = new Set(['parakeet', 'qwen3-asr', 'tinyasr', 'diarization', 'summary']);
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
      const isQwen = item.source === 'qwen3-asr' || item.feature === 'qwen3-asr' || item.engine === 'qwen3-asr';
      const source = isQwen ? 'qwen3-asr' : String(item.source || item.feature || '').trim();
      // The snapshot only restores running work. Failures come from live events, so a refresh can
      // neither resurrect a dismissed failure nor turn finished work back into a running download.
      const itemStates = [String(item.status || '').trim(), String(item.phase || '').trim()];
      if (itemStates.some((value) => FAILED_STATES.has(value))
          || (managedSources.has(source) && itemStates.some((value) => CLEAN_TERMINAL_STATES.has(value)))) {
        continue;
      }
      if (source === 'qwen3-asr') {
        if (isCheckOnly(item.operation)) continue;
        // Main names the model in its id. The live events use one entry for the engine.
        const id = 'qwen3-asr';
        const modelId = (typeof item.modelId === 'string' && item.modelId.trim()) ? item.modelId.trim() : null;
        const operationId = (typeof item.operationId === 'string' && item.operationId.trim()) ? item.operationId.trim() : null;
        const operation = (typeof item.operation === 'string' && item.operation.trim())
          ? item.operation.trim().toLowerCase()
          : 'install';
        const rawPhase = String(item.phase || 'downloading').trim().toLowerCase();
        const phase = QWEN3_ASR_ACTIVE_PHASES.has(rawPhase) ? rawPhase : 'downloading';
        const isCancelling = String(item.status || '').trim().toLowerCase() === 'cancelling';
        const downloadedBytes = normalizeNonNegativeInt(item.downloadedBytes);
        const totalBytes = normalizePositiveInt(item.totalBytes);
        const speedBytesPerSec = normalizePositiveInt(item.speedBytesPerSec);
        const etaSeconds = normalizeNonNegativeInt(item.etaSeconds);
        let percent = clampPercent(item.percent);
        if (percent === null && downloadedBytes !== null && totalBytes !== null) {
          percent = clampPercent((downloadedBytes / totalBytes) * 100);
        }
        const label = (typeof item.label === 'string' && item.label.trim())
          ? item.label.trim()
          : resolveSpeechLabel(operation);
        nextState = cloneStateWithEntry(nextState, id, {
          id,
          source: 'qwen3-asr',
          engine: 'qwen3-asr',
          label,
          modelId,
          operationId,
          operation,
          status: isCancelling ? 'cancelling' : 'active',
          phase,
          percent,
          downloadedBytes,
          totalBytes,
          speedBytesPerSec,
          etaSeconds,
          ...readContinuing(item),
          message: isCancelling
            ? (String(item.message || '').trim() || 'Cancelling…')
            : (String(item.message || '').trim() || `Downloading ${label}…`),
          cancellable: isCancelling ? false : (item.cancellable !== false),
          settingsTarget: 'transcription',
          startedAt: Number.isFinite(item.startedAt) ? item.startedAt : now,
          updatedAt: now,
        });
      } else if (source === 'tinyasr') {
        nextState = applyTinyAsrProgress(nextState, item, { now });
      } else if (source === 'parakeet') {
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
          ...readContinuing(item),
          message: item.message,
          cancellable: item.cancellable,
        }, { ...options, now: Number.isFinite(item.startedAt) ? item.startedAt : now });
        if (item.status === 'cancelling') {
          nextState = markDownloadCancelling(nextState, 'parakeet', {
            now,
            message: item.message || 'Cancelling…',
          });
        }
      } else if (source === 'diarization' || source === 'summary') {
        const phase = String(item.phase || 'downloading').trim();
        nextState = applyAiAddonProgress(nextState, {
          feature: source,
          operation: item.operation,
          modelId: item.modelId,
          phase: AI_ADDON_ACTIVE_PHASES.has(phase) ? phase : 'downloading',
          percent: item.percent,
          downloadedBytes: item.downloadedBytes,
          totalBytes: item.totalBytes,
          speedBytesPerSec: item.speedBytesPerSec,
          etaSeconds: item.etaSeconds,
          ...readContinuing(item),
          message: item.message,
          cancellable: item.cancellable,
        }, { ...options, now: Number.isFinite(item.startedAt) ? item.startedAt : now });
        if (item.status === 'cancelling') {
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

  /** What a failed row says, and the technical text for its Details. The entry keeps the text of main. */
  function describeEntryFailure(entry) {
    if (['parakeet', 'qwen3-asr', 'tinyasr'].includes(entry.source)) {
      return getTranscriptionErrorHelpers().describeEngineError(entry, {
        engine: entry.source, action: entry.operation === 'repair' ? 'repair' : 'install',
      });
    }
    if (entry.source === 'diarization' || entry.source === 'summary') {
      return getAiAddonErrorHelpers().describeAddonError(entry, { feature: entry.source, action: 'setup' });
    }
    return { message: entry.message, details: entry.errorDetails || '' };
  }

  /**
   * A speech row names what it is for and says "Download failed", so its sentence gives only the reason and the step.
   * A Summaries & Chat row keeps the model: a CUDA upgrade fails at one of several.
   */
  const NOT_DONE_LEAD = /^.*? was not (?:set up|repaired)\.\s*/;

  function formatEntryDetailText(entry, options = {}) {
    if (entry.status === 'error') {
      const { message } = describeEntryFailure(entry);
      return ['parakeet', 'qwen3-asr', 'tinyasr'].includes(entry.source) ? message.replace(NOT_DONE_LEAD, '') : message;
    }
    if (entry.status === 'cancelling') {
      return entry.message || 'Cancelling…';
    }

    const fmtBytes = typeof options.formatCompactBytes === 'function'
      ? options.formatCompactBytes
      : getFormatters().formatCompactBytesForProgress;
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
      // The amount says from where a download goes on; only a drop of it needs words.
      const parts = entry.startedAgain ? [getFormatters().describeContinuing(entry)] : [];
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
    // A multi-step upgrade is one download to the user: the sub-step it is running is not listed on its
    // own, its transfer details appear on the upgrade instead.
    const allEntries = Object.values(currentState.entries);
    const coveredBy = new Map();
    for (const parent of allEntries) {
      if (!parent.covers) continue;
      for (const entry of allEntries) {
        if (entry !== parent && entry.source === parent.covers.source
            && isSameTarget(entry.source, entry.modelId, parent.covers.modelId)) {
          coveredBy.set(entry, parent);
        }
      }
    }
    const rawEntries = allEntries.filter((entry) => !coveredBy.has(entry));
    const getDetailText = (entry) => {
      const text = formatEntryDetailText(entry, options);
      if (entry.status !== 'active') return text;
      const subStep = [...coveredBy].find(([child, parent]) => parent === entry && child.status === 'active' && child.downloadedBytes !== null);
      return subStep ? `${text} · ${formatEntryDetailText(subStep[0], options)}` : text;
    };

    const activeEntries = rawEntries
      .filter((entry) => entry.status === 'active' || entry.status === 'cancelling')
      .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));

    const errorEntries = rawEntries
      .filter((entry) => entry.status === 'error')
      .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));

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

    // Running downloads own the label and bar; failures alongside them get their own tag.
    const pillFailedLabel = activeCount > 0 && errorCount > 0 ? `${errorCount} failed` : '';

    let pillAriaLabel = 'Downloads';
    if (activeCount > 0) {
      const pct = overallPercent !== null ? `, ${overallPercent}% complete` : ', in progress';
      const errSuffix = errorCount > 0 ? `, ${errorCount} failed` : '';
      pillAriaLabel = `${pillLabel}${pct}${errSuffix}. Open Downloads`;
    } else if (errorCount > 0) {
      pillAriaLabel = `${pillLabel}. Open Downloads`;
    }

    const items = ordered.map((entry) => {
      const isError = entry.status === 'error';
      const isCancelling = entry.status === 'cancelling';
      const itemIndeterminate = !isError && entry.percent === null;
      return {
        id: entry.id,
        source: entry.source,
        engine: entry.engine || null,
        label: entry.label,
        status: entry.status,
        phase: entry.phase,
        operationId: entry.operationId || null,
        modelId: entry.modelId || null,
        settingsTarget: entry.settingsTarget || 'ai-addons',
        percent: entry.percent,
        percentLabel: entry.percent !== null ? `${entry.percent}%` : '',
        indeterminate: itemIndeterminate,
        detailText: getDetailText(entry),
        errorDetails: isError ? describeEntryFailure(entry).details : '',
        canCancel: entry.status === 'active' && Boolean(entry.cancellable),
        canPause: canPauseDownload(entry),
        isCancelling,
        isError,
      };
    });

    return {
      visible,
      activeCount,
      errorCount,
      totalCount,
      hasErrors,
      overallPercent,
      indeterminate,
      pillLabel,
      pillFailedLabel,
      pillAriaLabel,
      popoverSummary,
      items,
    };
  }

  return {
    canPauseDownload,
    AI_ADDON_ACTIVE_PHASES,
    PARAKEET_ACTIVE_PHASES,
    QWEN3_ASR_ACTIVE_PHASES,
    createDownloadsIndicatorState,
    applyAiAddonProgress,
    applyParakeetSetupProgress,
    applyTinyAsrProgress,
    markDownloadCancelling,
    markDownloadFailed,
    clearDownloadEntry,
    beginDownloadAttempt,
    clearResolvedFailures,
    upsertCustomDownloadEntry,
    removeCustomDownloadEntry,
    hydrateActiveDownloadsSnapshot,
    buildDownloadsIndicatorView,
    computeOverallPercent,
  };
}));
