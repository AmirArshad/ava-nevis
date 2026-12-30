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
    ENGINE_TINYASR,
    describeQwen3AsrModel,
    getChosenNvidiaVersion,
    getTranscriptionLanguageLabel,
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

  /** Whether the saved request names a GPU. Main moves such a request to the CPU only with `allowCpu`. */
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
    if (engine === ENGINE_TINYASR) return 'TinyASR';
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

  /**
   * Parakeet v3 only keeps the saved language as a label and detects the spoken one, but Qwen3-ASR transcribes
   * in the language it is told. So Qwen3-ASR gets the detected one when it takes over. The model 'unknown' marks a
   * recording that the scan added with a guessed language, which becomes Auto-detect. Main decides the same way.
   */
  function getRetryLanguage(meeting, engine) {
    const request = getSavedRequest(meeting);
    const detected = normalizeTranscriptionLanguage(meeting.detectedLanguage);
    if (engine === ENGINE_QWEN3_ASR && lower(request && request.engine) !== ENGINE_QWEN3_ASR
      && meeting.languageSource === 'parakeet-v3-auto'
      && detected && detected !== 'auto' && isSupportedTranscriptionLanguage(detected, engine)) {
      return detected;
    }
    return normalizeTranscriptionLanguage((request && request.language) || (meeting.model === 'unknown' ? 'auto' : meeting.language));
  }

  /** The engine saved with the recording, which Retry uses without a selection. Null when none is usable. */
  function describeSavedCandidate(meeting, context) {
    const request = getSavedRequest(meeting);
    const engine = lower(request && request.engine);
    if (engine === ENGINE_TINYASR) {
      // Only main knows its models. It says what is missing before anything changes.
      return { engine, modelId: request.modelId, language: request.language, state: 'ready', isSaved: true, selection: null, note: '', leavesGpu: false };
    }
    if (engine !== ENGINE_PARAKEET && engine !== ENGINE_QWEN3_ASR) return null;
    const modelId = engine === ENGINE_QWEN3_ASR ? normalizeQwenModelId(request.modelId) : '';
    return {
      engine,
      modelId,
      language: getRetryLanguage(meeting, engine),
      state: engine === ENGINE_QWEN3_ASR
        ? getQwenEngineState(context, modelId, request.device)
        : getParakeetEngineState(context, String(request.adapterId || '')),
      isSaved: true,
      selection: null,
      note: '',
      leavesGpu: false,
    };
  }

  /** Another model of the saved engine keeps the device and the vocabulary saved with the recording. */
  function describeOtherQwenModel(meeting, context, saved, modelId) {
    const { contextTerms, device } = getSavedRequest(meeting);
    return {
      ...saved,
      modelId,
      state: getQwenEngineState(context, modelId, device),
      isSaved: false,
      selection: { engine: saved.engine, modelId, ...(contextTerms ? { contextTerms } : {}), ...(device ? { device } : {}) },
    };
  }

  /** An engine as it is set up in Settings. */
  function describeSettingsCandidate(meeting, context, engine) {
    const request = getSavedRequest(meeting);
    // Main adds the language of the recording, so the one in Settings is left out.
    const { language: _settingsLanguage, ...selection } = snapshotTranscriptionSelection({ ...context.preferences, activeEngine: engine });
    const isQwen = engine === ENGINE_QWEN3_ASR;
    const status = isQwen ? context.qwenStatus : context.parakeetStatus;
    const [adapterDevice = ''] = lower(selection.adapterId).match(/cpu|cuda|metal/) || [];
    const device = selection.device || adapterDevice || (status && status.device);
    const language = getRetryLanguage(meeting, engine);
    // A request saved for the GPU runs on the CPU only because the user chose this engine in Settings. Main asks
    // for `allowCpu`, which goes along when the note below says it. An engine that only stands in never does.
    const movesToCpu = savedRequestRunsOnGpu(request) && lower(device) === 'cpu';
    const isChosenByUser = normalizeActiveEngine(context.preferences?.activeEngine) === engine;
    const notes = [
      movesToCpu ? 'Runs on your processor (CPU) instead of the graphics card (GPU) this recording was saved for.' : '',
      request && request.contextTerms && !isQwen ? 'Custom vocabulary saved with this recording won’t be used.' : '',
    ];
    return {
      engine,
      modelId: selection.modelId || '',
      language,
      languageText: isQwen && language && language !== 'auto' ? ` in ${getTranscriptionLanguageLabel(language)}` : '',
      state: isQwen
        ? getQwenEngineState(context, selection.modelId, selection.device)
        : getParakeetEngineState(context, selection.adapterId),
      isSaved: false,
      selection: movesToCpu && isChosenByUser ? { ...selection, allowCpu: true } : selection,
      note: notes.filter(Boolean).join(' '),
      leavesGpu: movesToCpu && !isChosenByUser,
    };
  }

  /** The engines that a Retry can use, the preferred one first. */
  function listCandidates(meeting, context) {
    const chosenEngine = getChosenEngine(context);
    const saved = describeSavedCandidate(meeting, context);
    // Settings cannot choose TinyASR, so the engine there is no wish to leave it.
    if (saved?.engine === ENGINE_TINYASR) return [saved];
    // A recording that has its transcript only needs new subtitle timings, so what made it comes first.
    const isFinished = meeting.transcriptionStatus === 'completed';
    if (!saved) {
      // Without a selection main uses the request it kept after a failed save, otherwise Parakeet v3. History does
      // not show a kept request, so an engine that is ready is always named to main.
      const parakeet = describeSettingsCandidate(meeting, context, ENGINE_PARAKEET);
      if (parakeet.state !== 'ready') Object.assign(parakeet, { selection: null, parakeetChoice: getChosenNvidiaVersion(context.preferences) });
      if (chosenEngine === ENGINE_PARAKEET) return [parakeet];
      const chosen = describeSettingsCandidate(meeting, context, chosenEngine);
      return isFinished ? [parakeet, chosen] : [chosen, parakeet];
    }
    let chosen = null;
    if (chosenEngine !== saved.engine) {
      chosen = describeSettingsCandidate(meeting, context, chosenEngine);
    } else if (chosenEngine === ENGINE_QWEN3_ASR) {
      const modelId = normalizeQwenModelId(context.preferences?.qwen3Asr?.modelId);
      if (modelId !== saved.modelId) chosen = describeOtherQwenModel(meeting, context, saved, modelId);
    }
    if (!chosen) return [saved];
    return isFinished ? [saved, chosen] : [chosen, saved];
  }

  function describeRefusal({ engine, modelId, language }) {
    if (!isSupportedTranscriptionLanguage(language, engine)) {
      return {
        code: LANGUAGE_CODES[engine],
        reason: unsupportedLanguageReason(language, engine),
        shortReason: `${engine === ENGINE_QWEN3_ASR ? 'Qwen3-ASR' : 'Parakeet v3'} can’t transcribe ${getTranscriptionLanguageLabel(language)}.`,
      };
    }
    const reason = `This recording was saved to use a graphics card (GPU), while ${getEngineLabel(engine, modelId)} runs on your processor (CPU).`;
    return { code: 'TRANSCRIPTION_GPU_REQUIRED', reason, shortReason: reason };
  }

  // What the other engine needs before it can take a recording in a language that this one cannot transcribe.
  const OTHER_ENGINE_HINTS = Object.freeze({
    ready: model => `Switch to ${model} in Settings > Transcription to transcribe this recording.`,
    setup: model => `Set up ${model} in Settings > Transcription to transcribe this recording.`,
    'setting-up': model => `${model} is still setting up. You can transcribe this recording once it finishes.`,
    repair: model => `Repair ${model} in Settings > Transcription to transcribe this recording.`,
  });

  /** The engine that a refused language leaves, if it has that language: its state, and what the user can do. */
  function describeOtherEngine(meeting, context, refused) {
    const isQwen = refused.engine === ENGINE_PARAKEET;
    const engine = isQwen ? ENGINE_QWEN3_ASR : ENGINE_PARAKEET;
    if (isSupportedTranscriptionLanguage(refused.language, refused.engine)
      || !isSupportedTranscriptionLanguage(getRetryLanguage(meeting, engine), engine)) {
      return { engine, state: '', hint: '' };
    }
    const { qwenStatus, preferences } = context;
    const hasReadyModel = isQwen && Array.isArray(qwenStatus?.models) && qwenStatus.models.some((model) => model?.ready);
    const state = isQwen
      ? (hasReadyModel ? 'ready' : getQwenEngineState(context, normalizeQwenModelId(preferences?.qwen3Asr?.modelId)))
      : getParakeetEngineState(context);
    const hint = OTHER_ENGINE_HINTS[state];
    return { engine, state, hint: hint ? ' ' + hint(isQwen ? 'Qwen3-ASR' : 'Parakeet v3') : '' };
  }

  // What an engine needs when another one is ready but cannot take the recording.
  const ENGINE_NEEDS = Object.freeze({
    repair: '. Repair it in Settings > Transcription first.',
    setup: '. Set it up in Settings > Transcription first.',
    'setting-up': ', which is still setting up.',
    'device-unavailable': ', but its device isn’t available. Check it in Settings > Transcription.',
  });

  /**
   * The engine of a Retry: the one chosen in Settings when it is ready, otherwise the one saved with the
   * recording. A recording that no ready engine can take keeps the Retry it had, and main says what is missing.
   * `needsCheck` asks the caller to read the status of `uncheckedEngines` before a click starts anything.
   * `runLabel` names what will run, and is empty while only main knows it.
   */
  function resolveTranscriptionRetryAvailability(meeting, context = {}) {
    if (!meeting || typeof meeting !== 'object') {
      return { available: false, code: null, reason: '', selection: null, needsCheck: false, uncheckedEngines: [] };
    }
    const candidates = listCandidates(meeting, context);
    const isUsable = (entry) => (entry.engine === ENGINE_TINYASR || isSupportedTranscriptionLanguage(entry.language, entry.engine)) && !entry.leavesGpu;
    const isUndetermined = (entry) => entry.state === 'checking' || entry.state === 'unknown';
    const usable = candidates.filter(isUsable);
    const [first] = candidates;
    const ready = usable.find((entry) => entry.state === 'ready');
    const undetermined = usable.filter(isUndetermined);
    const readyButRefused = candidates.find((entry) => entry.state === 'ready' && !isUsable(entry));
    // When the chosen engine is ready but refuses, only a saved engine that can be set up here is worth a Retry.
    const isWorthRetry = (entry) => readyButRefused !== first || (entry.isSaved && entry.state !== 'unsupported');
    const picked = ready
      || undetermined.find((entry) => !entry.selection)
      || undetermined[0]
      || usable.find(isWorthRetry)
      || null;
    const refusal = picked ? null : describeRefusal(first);
    const other = picked ? null : describeOtherEngine(meeting, context, first);
    const shown = picked || first;
    const before = ready ? usable.slice(0, usable.indexOf(ready)) : usable;
    const undeterminedEngines = before.filter(isUndetermined).map((entry) => entry.engine);
    if (other && isUndetermined(other)) undeterminedEngines.push(other.engine);
    const uncheckedEngines = [...new Set(undeterminedEngines)]
      .filter((engine) => isUnchecked(engine === ENGINE_QWEN3_ASR ? context.qwenStatus : context.parakeetStatus));
    // Parakeet v3 is no surprise when it is the chosen engine and nothing usable is saved.
    const isExpected = !candidates.some((entry) => entry.isSaved) && shown.engine === ENGINE_PARAKEET
      && normalizeActiveEngine(context.preferences?.activeEngine) === ENGINE_PARAKEET;
    // A move to the processor that the user was asked about stays named, also while the saved engine is unread.
    const wasAsked = Boolean(shown.selection && shown.selection.allowCpu)
      && context.askedProcessorMoves?.get(String(meeting.id)) === getProcessorMoveKey(shown);
    const isStillChecking = shown !== first && first.state === 'checking' && !wasAsked;
    const engineLabel = getEngineLabel(shown.engine, shown.modelId);
    return {
      available: Boolean(picked),
      code: refusal ? refusal.code : null,
      reason: refusal ? `${refusal.reason}${other.hint}` : '',
      language: shown.language,
      state: isUsable(first) && first.state === 'checking' ? 'checking' : shown.state,
      engine: shown.engine,
      engineLabel,
      runLabel: shown.selection || getSavedRequest(meeting) ? `${engineLabel}${shown.languageText || ''}` : '',
      isStillChecking,
      engineChanged: Boolean(picked && picked.selection) && !isExpected && !isStillChecking,
      note: picked ? picked.note : '',
      setupNote: picked && readyButRefused && ENGINE_NEEDS[picked.state]
        ? `${ENGINE_NEEDS[picked.state]} ${describeRefusal(readyButRefused).shortReason}`
        : '',
      selection: picked ? picked.selection : null,
      parakeetChoice: picked?.parakeetChoice || null,
      needsCheck: (candidates.length > 1 || !picked) && uncheckedEngines.length > 0,
      uncheckedEngines,
    };
  }

  /** Whether main left a waiting recording alone, because a new transcript would remove what the user made,
   * or because the transcript file is missing. */
  function waitsForReplacementAnswer(meeting, { waitingForUser = [] } = {}) {
    return meeting?.transcriptionStatus === 'pending' && waitingForUser.includes(String(meeting.id));
  }

  /**
   * Whether the resume at start-up leaves a waiting recording for the user: it asks first, or nothing usable is saved
   * with it and of the two engines only Qwen3-ASR is installed. Main decides the same way (request-resolution.js).
   */
  function waitsForTranscribe(meeting, context = {}) {
    if (waitsForReplacementAnswer(meeting, context)) return true;
    const { parakeetStatus, qwenStatus } = context;
    const engine = lower(getSavedRequest(meeting)?.engine);
    return meeting?.transcriptionStatus === 'pending' && ![ENGINE_PARAKEET, ENGINE_QWEN3_ASR, ENGINE_TINYASR].includes(engine)
      && ['not-installed', 'unsupported'].includes(lower(parakeetStatus?.status))
      && ['ready', 'repair-required'].includes(lower(qwenStatus?.status)) && qwenStatus.supported !== false;
  }

  /** Whether a waiting or failed recording can still get a transcript: by Retry, or by the resume at start-up. */
  function canStillBeTranscribed(meeting, retry) {
    return Boolean(retry && retry.available)
      || Boolean(meeting && meeting.transcriptionStatus === 'pending' && resolveTranscriptionResumeAvailability(meeting).available);
  }

  function isUnsupportedLanguageCode(code) {
    return Object.values(LANGUAGE_CODES).includes(code);
  }

  /** Names the engine of a Retry that is not the expected one, or that needs something first. Empty otherwise. */
  function describeRetryEngine(retry) {
    if (!retry || !retry.available) return '';
    if (retry.setupNote) return `Uses ${retry.engineLabel}${retry.setupNote}`;
    return retry.engineChanged ? [`Uses ${retry.runLabel}.`, retry.note].filter(Boolean).join(' ') : '';
  }

  /**
   * What a Retry uses, for every place that offers one: what changed and what is left out, else the engine and its model.
   * Empty while the engine chosen in Settings is still checked, or while only main knows it.
   */
  function describeRetryUse(retry) {
    if (!retry || !retry.available) return '';
    return describeRetryEngine(retry) || (retry.runLabel && !retry.isStillChecking ? `Uses ${retry.runLabel}.` : '');
  }

  /** Tells one move to the processor from another one, so that agreeing to the first is no answer to the second. */
  function getProcessorMoveKey({ selection }) {
    return JSON.stringify(selection);
  }

  /** Whether `retry` would move a recording to the processor, while `shown`, the Retry the user pressed, did not say so. */
  function addsProcessorNote(shown, retry) {
    return Boolean(retry && retry.selection && retry.selection.allowCpu)
      && !(shown.selection && shown.selection.allowCpu && describeRetryEngine(shown).includes(retry.note));
  }

  /** The end of a log line that says what runs. */
  function describeRetryRun(retry) {
    return `${retry && retry.runLabel ? ` with ${retry.runLabel}` : ''}…${retry && retry.note ? ` ${retry.note}` : ''}`;
  }

  /**
   * The question before a new transcript replaces speaker names or text. `replacement` comes from main.
   * `textMayBeEdited` says that the app has nothing to compare the text with.
   */
  function describeReplacementQuestion({
    speakerNameCount = 0, textEdited = false, textMayBeEdited = false, textMissing = false,
  } = {}, title = '') {
    const names = speakerNameCount > 0 ? `${speakerNameCount} speaker name${speakerNameCount === 1 ? '' : 's'}` : '';
    const edits = textEdited ? 'your text edits' : (textMayBeEdited ? 'any text edits' : '');
    const lost = [names, edits].filter(Boolean).join(' and ');
    const notKnown = textMayBeEdited && !textEdited ? ' AvaNevis can’t tell whether this transcript was edited.' : '';
    const loss = lost ? `${lost.charAt(0).toUpperCase()}${lost.slice(1)} will be lost.${notKnown}` : '';
    const missing = textMissing ? 'The transcript file is missing. A new transcript will replace it.' : '';
    return {
      title: 'Replace this transcript?',
      subject: title,
      message: [missing, loss].filter(Boolean).join(' '),
      actions: [
        { id: 'cancel', label: 'Cancel', kind: 'secondary' },
        // Without the file there is nothing to copy.
        ...(textMissing ? [] : [{ id: 'save-copy', label: 'Save a copy first', kind: 'secondary' }]),
        { id: 'replace', label: 'Replace transcript', kind: 'danger' },
      ],
      cancelId: 'cancel',
    };
  }

  return {
    addsProcessorNote,
    canStillBeTranscribed,
    describeChosenEngineStatus,
    describeReplacementQuestion,
    describeRetryEngine,
    describeRetryRun,
    describeRetryUse,
    getProcessorMoveKey,
    getParakeetEngineState,
    getQwenEngineState,
    isUnsupportedLanguageCode,
    resolveTranscriptionRetryAvailability,
    savedRequestRunsOnGpu,
    waitsForReplacementAnswer,
    waitsForTranscribe,
  };
}));
