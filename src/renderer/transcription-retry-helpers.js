/**
 * Which engine a Retry uses, and what the user reads about it. Main checks every request again
 * (src/main/transcription/job-ipc.js); tests/js/transcription-retry-engine.test.js holds both together.
 */
(function initTranscriptionRetryHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./transcription-engine-helpers'));
    return;
  }

  root.transcriptionRetryHelpers = factory(root.transcriptionEngineHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildTranscriptionRetryHelpers(engineHelpers) {
  const {
    ENGINE_PARAKEET,
    ENGINE_QWEN3_ASR,
    describeQwen3AsrModel,
    isSupportedTranscriptionLanguage,
    normalizeActiveEngine,
    normalizeQwenModelId,
    normalizeTranscriptionLanguage,
    resolveTranscriptionResumeAvailability,
    snapshotTranscriptionSelection,
    unsupportedLanguageReason,
  } = engineHelpers;

  const LANGUAGE_CODES = Object.freeze({
    [ENGINE_PARAKEET]: 'PARAKEET_UNSUPPORTED_LANGUAGE',
    [ENGINE_QWEN3_ASR]: 'QWEN3_ASR_UNSUPPORTED_LANGUAGE',
  });

  const lower = (value) => String(value == null ? '' : value).trim().toLowerCase();
  const isUnchecked = (status) => !status || ['checking', 'unknown'].includes(lower(status.status));

  function getSavedRequest(meeting) {
    const request = meeting && meeting.transcriptionRequest;
    return request && typeof request === 'object' ? request : null;
  }

  function isGpuDevice(device) {
    return Boolean(device) && lower(device) !== 'cpu';
  }

  /** Whether the saved request names a GPU. Main never moves such a request to the CPU. */
  function savedRequestRunsOnGpu(request) {
    const engine = lower(request && request.engine);
    if (engine === ENGINE_QWEN3_ASR) return isGpuDevice(request.device);
    return engine === ENGINE_PARAKEET && /cuda|metal/.test(lower(request.adapterId));
  }

  /** A Retry in a build without Qwen3-ASR works as if Parakeet were chosen. */
  function getChosenEngine({ preferences, qwenStatus } = {}) {
    const isQwenLeftOut = qwenStatus && (qwenStatus.supported === false || lower(qwenStatus.status) === 'unsupported');
    return isQwenLeftOut ? ENGINE_PARAKEET : normalizeActiveEngine(preferences && preferences.activeEngine);
  }

  // Only 'ready' counts as set up. A missing status is still being checked, which is not the same as
  // not installed, and so is a status that belongs to another device than the one asked about.
  function getParakeetEngineState({ parakeetStatus, parakeetOperation } = {}, adapterId = '') {
    if (parakeetOperation === 'install' || parakeetOperation === 'repair') return 'setting-up';
    if (parakeetOperation === 'remove') return 'setup';
    const status = lower(parakeetStatus && parakeetStatus.status) || 'checking';
    if (status !== 'checking' && adapterId && parakeetStatus.adapterId && adapterId !== parakeetStatus.adapterId) return 'unknown';
    if (status === 'repair-required' || status === 'corrupt') return 'repair';
    return ['ready', 'checking', 'unsupported', 'device-unavailable', 'unknown'].includes(status) ? status : 'setup';
  }

  function getQwenEngineState({ qwenStatus, qwenOperation, qwenOperationModelId } = {}, modelId, device = '') {
    if (qwenOperation && normalizeQwenModelId(qwenOperationModelId) === modelId) {
      if (qwenOperation === 'install' || qwenOperation === 'repair') return 'setting-up';
      if (qwenOperation === 'remove') return 'setup';
    }
    if (!qwenStatus) return 'checking';
    if (qwenStatus.supported === false || lower(qwenStatus.status) === 'unsupported') return 'unsupported';
    if (isUnchecked(qwenStatus)) return lower(qwenStatus.status);
    if (device && qwenStatus.device && lower(device) !== lower(qwenStatus.device)) return 'unknown';
    const model = (Array.isArray(qwenStatus.models) ? qwenStatus.models : []).find((entry) => entry && entry.id === modelId);
    if (model && model.ready) return 'ready';
    return model && (model.needsRepair || lower(model.status) === 'repair-required') ? 'repair' : 'setup';
  }

  function getEngineLabel(engine, modelId) {
    return engine === ENGINE_QWEN3_ASR ? `Qwen3-ASR ${describeQwen3AsrModel(modelId).shortLabel}` : 'Parakeet v3';
  }

  // New recordings and imports use the chosen engine as it is saved, so one that this build leaves out is missing.
  const RECORD_STATUS = Object.freeze({
    ready: 'ready', 'setting-up': 'downloading', repair: 'repair-required', setup: 'not-installed', unsupported: 'not-installed',
  });

  /**
   * The status of the engine chosen in Settings, with its name, for Record, History and the import window.
   * `parakeetStatus` is the Parakeet status as Record reads it. `readyEngineLabel` names another engine
   * that is ready: without one, nothing is installed and the texts name no engine.
   */
  function describeChosenEngineStatus(context, parakeetStatus) {
    const { qwenStatus, qwenOperation } = context;
    const engine = normalizeActiveEngine(context.preferences?.activeEngine);
    const modelId = engine === ENGINE_QWEN3_ASR ? normalizeQwenModelId(context.preferences?.qwen3Asr?.modelId) : '';
    const readyModel = (Array.isArray(qwenStatus?.models) ? qwenStatus.models : []).find((entry) => entry?.ready && entry.id !== modelId);
    const readyModelLabel = readyModel ? getEngineLabel(ENGINE_QWEN3_ASR, readyModel.id) : '';
    if (engine === ENGINE_PARAKEET) {
      return parakeetStatus && { ...parakeetStatus, engine, engineLabel: getEngineLabel(engine), readyEngineLabel: readyModelLabel };
    }
    // As for Parakeet: a model that works keeps transcribing while it is repaired.
    const withoutOperation = getQwenEngineState({ qwenStatus }, modelId);
    const state = withoutOperation === 'ready' || (qwenOperation === 'repair' && isUnchecked(qwenStatus))
      ? withoutOperation
      : getQwenEngineState(context, modelId);
    return {
      status: RECORD_STATUS[state] || 'unknown',
      engine,
      engineLabel: getEngineLabel(engine, modelId),
      readyEngineLabel: lower(context.parakeetStatus?.status) === 'ready' ? getEngineLabel(ENGINE_PARAKEET) : readyModelLabel,
    };
  }

  /** What Retry does without a selection: the engine saved with the recording, otherwise Parakeet v3. */
  function describeSavedCandidate(meeting, context) {
    const request = getSavedRequest(meeting);
    const savedEngine = lower(request && request.engine);
    const isSaved = savedEngine === ENGINE_PARAKEET || savedEngine === ENGINE_QWEN3_ASR;
    const engine = savedEngine === ENGINE_QWEN3_ASR ? ENGINE_QWEN3_ASR : ENGINE_PARAKEET;
    const modelId = engine === ENGINE_QWEN3_ASR ? normalizeQwenModelId(request.modelId) : '';
    return {
      engine,
      modelId,
      language: normalizeTranscriptionLanguage(isSaved ? request.language : ((request && request.language) || (meeting && meeting.language))),
      state: engine === ENGINE_QWEN3_ASR
        ? getQwenEngineState(context, modelId, request.device)
        : getParakeetEngineState(context, isSaved ? String(request.adapterId || '') : ''),
      selection: null,
      note: '',
      leavesGpu: false,
    };
  }

  /** The engine chosen in Settings, or null when Retry uses exactly that one without a selection. */
  function describeChosenCandidate(meeting, context, saved) {
    const request = getSavedRequest(meeting);
    const preferences = context.preferences || {};
    const engine = getChosenEngine(context);
    // Main adds the language saved with the recording, so the one in Settings is left out.
    const { language: _settingsLanguage, ...selection } = snapshotTranscriptionSelection({ ...preferences, activeEngine: engine });
    if (engine === saved.engine) {
      if (engine === ENGINE_PARAKEET || selection.modelId === saved.modelId) return null;
      // Another model of the same engine keeps the device and the vocabulary saved with the recording.
      return {
        ...saved,
        modelId: selection.modelId,
        state: getQwenEngineState(context, selection.modelId, request.device),
        selection: {
          engine,
          modelId: selection.modelId,
          ...(request.contextTerms ? { contextTerms: request.contextTerms } : {}),
          ...(request.device ? { device: request.device } : {}),
        },
      };
    }
    const status = engine === ENGINE_QWEN3_ASR ? context.qwenStatus : context.parakeetStatus;
    const [adapterDevice = ''] = lower(selection.adapterId).match(/cpu|cuda|metal/) || [];
    const device = selection.device || adapterDevice || (status && status.device);
    return {
      engine,
      modelId: selection.modelId || '',
      language: normalizeTranscriptionLanguage((request && request.language) || (meeting && meeting.language)),
      state: engine === ENGINE_QWEN3_ASR
        ? getQwenEngineState(context, selection.modelId, selection.device)
        : getParakeetEngineState(context, selection.adapterId),
      selection,
      note: request && request.contextTerms && engine === ENGINE_PARAKEET
        ? 'The custom vocabulary saved with this recording is not used.'
        : '',
      leavesGpu: savedRequestRunsOnGpu(request) && lower(device) === 'cpu',
    };
  }

  function listCandidates(meeting, context) {
    const saved = describeSavedCandidate(meeting, context);
    const chosen = describeChosenCandidate(meeting, context, saved);
    if (!chosen) return [saved];
    // Two cases keep the saved request first: another model of the same engine, and a recording that has
    // its transcript and only needs new subtitle timings.
    const savedFirst = chosen.engine === saved.engine || (meeting && meeting.transcriptionStatus === 'completed');
    return savedFirst ? [saved, chosen] : [chosen, saved];
  }

  function describeRefusal(candidate) {
    if (!isSupportedTranscriptionLanguage(candidate.language, candidate.engine)) {
      return { code: LANGUAGE_CODES[candidate.engine], reason: unsupportedLanguageReason(candidate.language, candidate.engine) };
    }
    return {
      code: 'TRANSCRIPTION_GPU_REQUIRED',
      reason: `This recording was saved to run on the GPU, and ${getEngineLabel(candidate.engine, candidate.modelId)} would run on the CPU.`,
    };
  }

  /**
   * The engine of a Retry: the one chosen in Settings when it is ready, otherwise the one saved with the
   * recording. A recording that no ready engine can take keeps the Retry it had, and main says what is missing.
   * `needsCheck` asks the caller to read the status of `uncheckedEngines` before a click starts anything.
   */
  function resolveTranscriptionRetryAvailability(meeting, context = {}) {
    if (!meeting || typeof meeting !== 'object') {
      return { available: false, code: null, reason: '', selection: null, needsCheck: false, uncheckedEngines: [] };
    }
    const candidates = listCandidates(meeting, context);
    const isUsable = (entry) => isSupportedTranscriptionLanguage(entry.language, entry.engine) && !entry.leavesGpu;
    const isUndetermined = (entry) => entry.state === 'checking' || entry.state === 'unknown';
    const usable = candidates.filter(isUsable);
    const [first] = candidates;
    const ready = usable.find((entry) => entry.state === 'ready');
    const undetermined = usable.filter(isUndetermined);
    const isFirstReadyButRefused = first.state === 'ready' && !isUsable(first);
    const picked = ready
      || undetermined.find((entry) => !entry.selection)
      || undetermined[0]
      || (isFirstReadyButRefused ? null : usable[0]);
    const refusal = picked ? null : describeRefusal(first);
    const shown = picked || first;
    const before = ready ? usable.slice(0, usable.indexOf(ready)) : usable;
    const uncheckedEngines = [...new Set(before.filter(isUndetermined).map((entry) => entry.engine))]
      .filter((engine) => isUnchecked(engine === ENGINE_QWEN3_ASR ? context.qwenStatus : context.parakeetStatus));
    return {
      available: Boolean(picked),
      code: refusal ? refusal.code : null,
      reason: refusal ? refusal.reason : '',
      language: shown.language,
      state: isUsable(first) && first.state === 'checking' ? 'checking' : shown.state,
      engine: shown.engine,
      engineLabel: getEngineLabel(shown.engine, shown.modelId),
      engineChanged: Boolean(picked && picked.selection),
      note: picked ? picked.note : '',
      selection: picked ? picked.selection : null,
      needsCheck: candidates.length > 1 && uncheckedEngines.length > 0,
      uncheckedEngines,
    };
  }

  /** Whether a waiting or failed recording can still get a transcript: by Retry, or by the resume at start-up. */
  function canStillBeTranscribed(meeting, retry) {
    return Boolean(retry && retry.available)
      || Boolean(meeting && meeting.transcriptionStatus === 'pending' && resolveTranscriptionResumeAvailability(meeting).available);
  }

  function isUnsupportedLanguageCode(code) {
    return Object.values(LANGUAGE_CODES).includes(code);
  }

  /** Names the engine of a Retry that does not use the saved one. Empty when nothing changes. */
  function describeRetryEngine(retry) {
    return retry && retry.available && retry.engineChanged
      ? [`Uses ${retry.engineLabel}.`, retry.note].filter(Boolean).join(' ')
      : '';
  }

  return {
    canStillBeTranscribed,
    describeChosenEngineStatus,
    describeRetryEngine,
    getParakeetEngineState,
    getQwenEngineState,
    isUnsupportedLanguageCode,
    resolveTranscriptionRetryAvailability,
    savedRequestRunsOnGpu,
  };
}));
