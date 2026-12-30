/**
 * Which engine a Retry uses, and what the user reads about it. Main checks every request again
 * (src/main/transcription/job-ipc.js); tests/js/transcription-retry-engine.test.js holds both together.
 */
(function initTranscriptionRetryHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./transcription-engine-helpers'), require('./language-choice-helpers'), require('./language-model-helpers'),
    );
    return;
  }

  root.transcriptionRetryHelpers = factory(root.transcriptionEngineHelpers, root.languageChoiceHelpers, root.languageModelHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildTranscriptionRetryHelpers(engineHelpers, languageChoices, { findTinyAsrLanguage, getLanguageName, getModelEngine, getModelName, getRecommendedModel }) {
  const {
    ENGINE_PARAKEET,
    ENGINE_QWEN3_ASR,
    ENGINE_TINYASR,
    getChosenNvidiaVersion,
    getTranscriptionLanguageLabel,
    isSupportedTranscriptionLanguage,
    normalizeQwenModelId,
    normalizeTranscriptionLanguage,
    resolveTranscriptionResumeAvailability,
    snapshotTranscriptionSelection,
    unsupportedLanguageReason,
  } = engineHelpers;
  const {
    allowsAutoDetect, getChosenLanguages, getLanguageModel, hasLanguageChoices, resolveTranscriptionModel,
  } = languageChoices;

  const LANGUAGE_CODES = Object.freeze({
    [ENGINE_PARAKEET]: 'PARAKEET_UNSUPPORTED_LANGUAGE',
    [ENGINE_QWEN3_ASR]: 'QWEN3_ASR_UNSUPPORTED_LANGUAGE',
    [ENGINE_TINYASR]: 'TINYASR_UNSUPPORTED_LANGUAGE',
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

  /** What languageChoiceHelpers needs to know about this build and this computer. */
  function getChoiceContext({ isStoreBuild, qwenStatus } = {}) {
    const installed = (Array.isArray(qwenStatus?.models) ? qwenStatus.models : []).filter((model) => model?.installed || model?.ready);
    return { isStoreBuild: isStoreBuild === true, installedQwenModels: installed.map(({ id }) => id) };
  }

  /**
   * The model that Settings has for a recording: `{ engine, modelId, language }`, where `language` is only set when the
   * recording itself has none. Null when Settings says nothing about it: then only the saved engine is left. A language
   * that is not one of the chosen ones is no wish to leave the engine that the recording was saved with.
   */
  function getChosenModel(meeting, context, { isSaved = false } = {}) {
    const preferences = context.preferences || {};
    const choice = getChoiceContext(context);
    const code = getRecordingLanguage(meeting);
    const isAuto = !code || code === 'auto';
    if (!hasLanguageChoices(preferences)) {
      const saved = lower(getSavedRequest(meeting)?.engine);
      // The engine cards of an earlier version know no TinyASR, so they are no wish to leave it.
      if (isSaved && saved === ENGINE_TINYASR) return null;
      const model = isAuto || isSaved ? null : getLanguageModel(preferences, code, choice);
      const { engine, modelId } = model || resolveTranscriptionModel(preferences, 'auto', choice);
      // A Retry in a build without Qwen3-ASR works as if Parakeet were chosen.
      const isLeftOut = engine === ENGINE_QWEN3_ASR && context.qwenStatus
        && (context.qwenStatus.supported === false || lower(context.qwenStatus.status) === 'unsupported');
      if (!isLeftOut) return { engine, modelId, language: 'auto' };
      const instead = isSaved || isAuto || isSupportedTranscriptionLanguage(code, ENGINE_PARAKEET)
        ? null : getRecommendedModel(code, { isStoreBuild: true });
      return { engine: ENGINE_PARAKEET, language: 'auto', ...instead, standsIn: true };
    }
    if (isAuto) {
      const detected = isSaved ? '' : getKnownDetectedLanguage(meeting);
      const model = detected && getLanguageModel(preferences, detected, choice);
      // Parakeet v3 detects it again by itself. The others have to be told.
      if (model) return { ...model, language: model.engine === ENGINE_PARAKEET ? 'auto' : detected };
      if (isSaved && !allowsAutoDetect(preferences, choice)) return null;
      return resolveTranscriptionModel(preferences, allowsAutoDetect(preferences, choice) ? 'auto' : undefined, choice);
    }
    if (isSaved && !getChosenLanguages(preferences, choice).includes(code)) return null;
    return getLanguageModel(preferences, code, choice);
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

  /** `operations` are the models that this window sets up now: model id -> 'install', 'repair' or 'remove'. */
  function getTinyAsrEngineState({ tinyAsrStatus, tinyAsrOperations } = {}, modelId) {
    const operation = tinyAsrOperations?.get(modelId);
    const model = (Array.isArray(tinyAsrStatus?.models) ? tinyAsrStatus.models : []).find((entry) => entry && entry.id === modelId);
    if (operation === 'install' || (operation === 'repair' && !model?.ready)) return 'setting-up';
    if (!tinyAsrStatus) return 'checking';
    if (tinyAsrStatus.supported === false) return 'unsupported';
    if (isUnchecked(tinyAsrStatus)) return lower(tinyAsrStatus.status);
    if (model?.ready) return 'ready';
    return model?.needsRepair ? 'repair' : 'setup';
  }

  function getEngineLabel(engine, modelId) {
    if (engine === ENGINE_TINYASR) return 'TinyASR';
    return engine === ENGINE_QWEN3_ASR ? getModelName(normalizeQwenModelId(modelId)) : 'Parakeet v3';
  }

  // New recordings and imports use the chosen engine as it is saved, so one that this build leaves out is missing.
  const RECORD_STATUS = Object.freeze({
    ready: 'ready', 'setting-up': 'downloading', repair: 'repair-required', setup: 'not-installed', unsupported: 'not-installed',
  });

  /**
   * The status of the model that transcribes `language`, with its name, for Record, Library and the import window.
   * Without `language` it is what a recording starts with. `parakeetStatus` is the Parakeet status as Record reads it.
   * `languageLabel` is the language it is for, or '' with Auto-detect. `readyEngineLabel` names another engine that is
   * ready and has the language: without one the texts name no other engine.
   */
  function describeChosenEngineStatus(context, parakeetStatus, language = undefined) {
    const { qwenStatus, qwenOperation } = context;
    const preferences = context.preferences || {};
    const model = resolveTranscriptionModel(preferences, language ?? preferences.transcriptionLanguage, getChoiceContext(context));
    const { engine } = model;
    const modelId = engine === ENGINE_PARAKEET ? '' : model.modelId;
    const readyModel = isSupportedTranscriptionLanguage(model.language, ENGINE_QWEN3_ASR)
      && (Array.isArray(qwenStatus?.models) ? qwenStatus.models : []).find((entry) => entry?.ready && entry.id !== modelId);
    const readyModelLabel = readyModel ? getEngineLabel(ENGINE_QWEN3_ASR, readyModel.id) : '';
    const names = {
      engine,
      modelId: model.modelId,
      language: model.language,
      languageLabel: model.language === 'auto' ? '' : getTranscriptionLanguageLabel(model.language),
      engineLabel: engine === ENGINE_TINYASR ? getModelName(modelId) : getEngineLabel(engine, modelId),
    };
    if (engine === ENGINE_PARAKEET) {
      return parakeetStatus && { ...parakeetStatus, ...names, readyEngineLabel: readyModelLabel };
    }
    const isParakeetReady = lower(context.parakeetStatus?.status) === 'ready' && isSupportedTranscriptionLanguage(model.language, ENGINE_PARAKEET);
    const readyEngineLabel = isParakeetReady ? getEngineLabel(ENGINE_PARAKEET) : readyModelLabel;
    if (engine === ENGINE_TINYASR) {
      const state = getTinyAsrEngineState(context, modelId);
      return { status: state === 'unsupported' ? state : (RECORD_STATUS[state] || 'unknown'), ...names, readyEngineLabel };
    }
    // As for Parakeet: a model that works keeps transcribing while it is repaired.
    const withoutOperation = getQwenEngineState({ qwenStatus }, modelId);
    const state = withoutOperation === 'ready' || (qwenOperation === 'repair' && isUnchecked(qwenStatus))
      ? withoutOperation
      : getQwenEngineState(context, modelId);
    return { status: RECORD_STATUS[state] || 'unknown', ...names, readyEngineLabel };
  }

  /** The language saved with a recording. The model 'unknown' marks one that the scan added with a guessed language. */
  function getRecordingLanguage(meeting) {
    const request = getSavedRequest(meeting);
    return normalizeTranscriptionLanguage((request && request.language) || (meeting.model === 'unknown' ? 'auto' : meeting.language));
  }

  /**
   * Parakeet v3 only keeps the saved language as a label and detects the spoken one, but Qwen3-ASR transcribes
   * in the language it is told. So Qwen3-ASR gets the detected one when it takes over. Main decides the same way.
   */
  function getRetryLanguage(meeting, engine) {
    const request = getSavedRequest(meeting);
    const detected = normalizeTranscriptionLanguage(meeting.detectedLanguage);
    if (engine === ENGINE_QWEN3_ASR && lower(request && request.engine) !== ENGINE_QWEN3_ASR
      && meeting.languageSource === 'parakeet-v3-auto'
      && detected && detected !== 'auto' && isSupportedTranscriptionLanguage(detected, engine)) {
      return detected;
    }
    return getRecordingLanguage(meeting);
  }

  /** The language that an engine heard, or ''. What a scan guessed ('unknown') says nothing. */
  function getKnownDetectedLanguage(meeting) {
    const detected = normalizeTranscriptionLanguage(meeting.detectedLanguage);
    return meeting.model !== 'unknown' && getLanguageName(detected) ? detected : '';
  }

  /** What made a finished transcript, where no request is saved: `{ engine, modelId, language }`, or null. */
  function getModelOfTranscript(meeting) {
    const result = meeting.transcriptionResult;
    const engine = lower(result && result.engine);
    const known = [result && result.language, meeting.language].map(normalizeTranscriptionLanguage).find(getLanguageName);
    const language = (meeting.model !== 'unknown' && known) || getKnownDetectedLanguage(meeting) || 'auto';
    if (engine === ENGINE_PARAKEET) return { engine, language: 'auto' };
    if (engine === ENGINE_QWEN3_ASR) return { engine, modelId: normalizeQwenModelId(result.modelId), language };
    const entry = engine === ENGINE_TINYASR && findTinyAsrLanguage(language);
    return entry ? { engine, modelId: entry.modelId, language } : null;
  }

  /** The engine saved with the recording, which Retry uses without a selection. Null when none is usable. */
  function describeSavedCandidate(meeting, context) {
    const request = getSavedRequest(meeting);
    const engine = lower(request && request.engine);
    if (engine === ENGINE_TINYASR) {
      const state = getTinyAsrEngineState(context, request.modelId);
      return { engine, modelId: request.modelId, language: request.language, state, isSaved: true, selection: null, note: '', leavesGpu: false };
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

  /** A model as it is set up in Settings. `standsIn` marks one that nobody chose. */
  function describeSettingsCandidate(meeting, context, model) {
    const { engine } = model;
    const isChosen = !model.standsIn;
    const request = getSavedRequest(meeting);
    const known = getRecordingLanguage(meeting);
    // The start choice, for a recording that says nothing about its language.
    const startLanguage = (!known || known === 'auto') && model.language !== 'auto' ? model.language : '';
    if (engine === ENGINE_TINYASR) {
      const language = startLanguage || known;
      return {
        engine,
        modelId: model.modelId,
        language,
        languageText: ` in ${getTranscriptionLanguageLabel(language)}`,
        state: getTinyAsrEngineState(context, model.modelId),
        isSaved: false,
        selection: { engine, modelId: model.modelId, language },
        note: request?.contextTerms ? 'Custom vocabulary saved with this recording won’t be used.' : '',
        leavesGpu: false,
      };
    }
    // Main adds the language of the recording, so only a start choice goes along.
    const { language: _language, ...rest } = snapshotTranscriptionSelection(context.preferences || {}, model);
    const selection = { ...rest, ...(startLanguage ? { language: startLanguage } : {}) };
    const isQwen = engine === ENGINE_QWEN3_ASR;
    const status = isQwen ? context.qwenStatus : context.parakeetStatus;
    const [adapterDevice = ''] = lower(selection.adapterId).match(/cpu|cuda|metal/) || [];
    const device = selection.device || adapterDevice || (status && status.device);
    const language = startLanguage || getRetryLanguage(meeting, engine);
    // A request saved for the GPU runs on the CPU only because the user chose this engine in Settings. Main asks
    // for `allowCpu`, which goes along when the note below says it. An engine that only stands in never does.
    const movesToCpu = savedRequestRunsOnGpu(request) && lower(device) === 'cpu';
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
      selection: movesToCpu && isChosen ? { ...selection, allowCpu: true } : selection,
      note: notes.filter(Boolean).join(' '),
      leavesGpu: movesToCpu && !isChosen,
    };
  }

  /**
   * What main gets for a language and a model that the person chose for this recording: `{ selection, note }`. The device is
   * the one in Settings. A move from the graphics card to the processor is allowed, and `note` says it before the start.
   */
  function describeNewChoice(meeting, context, { modelId, language }) {
    const engine = getModelEngine(modelId);
    const isQwen = engine === ENGINE_QWEN3_ASR;
    const request = getSavedRequest(meeting);
    const terms = request?.contextTerms;
    const selection = {
      ...snapshotTranscriptionSelection(context.preferences || {}, { engine, modelId, language }),
      ...(isQwen && terms ? { contextTerms: terms } : {}),
    };
    const [adapterDevice = ''] = lower(selection.adapterId).match(/cpu|cuda|metal/) || [];
    const device = selection.device || adapterDevice || (isQwen ? context.qwenStatus : context.parakeetStatus)?.device;
    // TinyASR only has the processor, so choosing it says so already.
    const movesToCpu = engine !== ENGINE_TINYASR && savedRequestRunsOnGpu(request) && lower(device) === 'cpu';
    return {
      selection: movesToCpu ? { ...selection, allowCpu: true } : selection,
      note: [
        movesToCpu ? 'Runs on your processor (CPU) instead of the graphics card (GPU) this recording was saved for.' : '',
        terms && !isQwen ? 'Custom vocabulary saved with this recording won’t be used.' : '',
      ].filter(Boolean).join(' '),
    };
  }

  /** The engines that a Retry can use, the preferred one first. Empty for a language that this build does not have. */
  function listCandidates(meeting, context) {
    const saved = describeSavedCandidate(meeting, context);
    const model = getChosenModel(meeting, context, { isSaved: Boolean(saved) });
    // A recording that has its transcript only needs new subtitle timings, so what made it comes first.
    const isFinished = meeting.transcriptionStatus === 'completed';
    if (!saved) {
      // Without a selection main uses the request it kept after a failed save, otherwise Parakeet v3. The page does
      // not show a kept request, so an engine that is ready is always named to main.
      const describeParakeet = (parakeetModel) => {
        const parakeet = describeSettingsCandidate(meeting, context, parakeetModel);
        if (parakeet.state !== 'ready') Object.assign(parakeet, { selection: null, parakeetChoice: getChosenNvidiaVersion(context.preferences) });
        return parakeet;
      };
      // For new subtitle timings, what made the transcript comes first.
      const maker = isFinished && hasLanguageChoices(context.preferences) ? getModelOfTranscript(meeting) : null;
      if (maker) {
        const others = model && model.engine !== maker.engine ? [describeSettingsCandidate(meeting, context, model)] : [];
        return [describeSettingsCandidate(meeting, context, maker), ...others];
      }
      if (!model) return [];
      if (model.engine === ENGINE_PARAKEET) return [describeParakeet(model)];
      const chosen = describeSettingsCandidate(meeting, context, model);
      // The language says which model it is. Only the engine choice of an earlier version has a stand-in.
      const language = getRecordingLanguage(meeting);
      if (hasLanguageChoices(context.preferences)
        || (model.engine === ENGINE_TINYASR && !isSupportedTranscriptionLanguage(language, ENGINE_PARAKEET))) return [chosen];
      const parakeet = describeParakeet({ engine: ENGINE_PARAKEET, language: 'auto', standsIn: true });
      return isFinished ? [parakeet, chosen] : [chosen, parakeet];
    }
    let chosen = null;
    if (model && model.engine !== saved.engine) {
      chosen = describeSettingsCandidate(meeting, context, model);
    } else if (model?.engine === ENGINE_QWEN3_ASR && model.modelId !== saved.modelId) {
      chosen = describeOtherQwenModel(meeting, context, saved, model.modelId);
    }
    if (!chosen) return [saved];
    return isFinished ? [saved, chosen] : [chosen, saved];
  }

  function describeRefusal({ engine, modelId, language }) {
    if (!isSupportedTranscriptionLanguage(language, engine)) {
      return {
        code: LANGUAGE_CODES[engine],
        reason: unsupportedLanguageReason(language, engine),
        shortReason: `${{ [ENGINE_QWEN3_ASR]: 'Qwen3-ASR', [ENGINE_TINYASR]: 'TinyASR' }[engine] || 'Parakeet v3'} can’t transcribe ${getTranscriptionLanguageLabel(language)}.`,
      };
    }
    const reason = `This recording was saved to use a graphics card (GPU), while ${getEngineLabel(engine, modelId)} runs on your processor (CPU).`;
    return { code: 'TRANSCRIPTION_GPU_REQUIRED', reason, shortReason: reason };
  }

  // What an engine needs when another one is ready but cannot take the recording.
  const ENGINE_NEEDS = Object.freeze({
    repair: '. Repair it in Settings > Transcription first.',
    setup: '. Set it up in Settings > Transcription first.',
    'setting-up': ', which is still setting up.',
    'device-unavailable': ', but its device isn’t available. Check it in Settings > Transcription.',
  });

  /** What the engine of a Retry needs first, when another one is ready but refuses, or when the language names just this one. */
  function describeSetupNote(picked, readyButRefused, isByLanguage) {
    const needs = picked && picked.engine !== ENGINE_TINYASR && ENGINE_NEEDS[picked.state];
    if (!needs) return '';
    if (readyButRefused) return `${needs} ${describeRefusal(readyButRefused).shortReason}`;
    return isByLanguage && (picked.selection || picked.isSaved) ? needs : '';
  }

  /** For a language that no engine of this build takes. */
  function describeUnofferedLanguage(language) {
    const name = getLanguageName(language) || getTranscriptionLanguageLabel(language);
    return {
      available: false, code: 'TRANSCRIPTION_LANGUAGE_NOT_OFFERED', reason: `This version of AvaNevis can’t transcribe ${name}.`,
      language, selection: null, needsCheck: false, uncheckedEngines: [],
    };
  }

  const TINYASR_NEEDS = Object.freeze({
    setup: (name) => `Download ${name} to transcribe this recording.`,
    repair: (name) => `Repair ${name} to transcribe this recording.`,
    'setting-up': (name) => `${name} is still being set up.`,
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
    if (candidates.length === 0) return describeUnofferedLanguage(getRecordingLanguage(meeting));
    const isUsable = (entry) => isSupportedTranscriptionLanguage(entry.language, entry.engine) && !entry.leavesGpu;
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
    const shown = picked || first;
    const before = ready ? usable.slice(0, usable.indexOf(ready)) : usable;
    const undeterminedEngines = before.filter(isUndetermined).map((entry) => entry.engine);
    const uncheckedEngines = [...new Set(undeterminedEngines)]
      .filter((engine) => isUnchecked({
        [ENGINE_QWEN3_ASR]: context.qwenStatus, [ENGINE_TINYASR]: context.tinyAsrStatus,
      }[engine] || (engine === ENGINE_PARAKEET ? context.parakeetStatus : null)));
    // Parakeet v3 is no surprise when it is the chosen engine and nothing usable is saved.
    const isExpected = !candidates.some((entry) => entry.isSaved) && shown.engine === ENGINE_PARAKEET
      && getChosenModel(meeting, context)?.engine === ENGINE_PARAKEET;
    // A move to the processor that the user was asked about stays named, also while the saved engine is unread.
    const wasAsked = Boolean(shown.selection && shown.selection.allowCpu)
      && context.askedProcessorMoves?.get(String(meeting.id)) === getProcessorMoveKey(shown);
    const isStillChecking = shown !== first && first.state === 'checking' && !wasAsked;
    const runName = getEngineLabel(shown.engine, shown.modelId);
    // A TinyASR model that is missing is named, because there is one for a few languages each.
    const isMissing = shown.engine === ENGINE_TINYASR && Object.hasOwn(TINYASR_NEEDS, shown.state);
    const engineLabel = isMissing ? getModelName(shown.modelId) : runName;
    return {
      available: Boolean(picked),
      code: refusal ? refusal.code : null,
      reason: refusal ? refusal.reason : '',
      language: shown.language,
      state: isUsable(first) && first.state === 'checking' ? 'checking' : shown.state,
      engine: shown.engine,
      modelId: shown.modelId,
      engineLabel,
      runLabel: shown.selection || getSavedRequest(meeting) ? `${runName}${shown.languageText || ''}` : '',
      isStillChecking,
      engineChanged: Boolean(picked && picked.selection) && !isExpected && !isStillChecking,
      note: picked ? picked.note : '',
      setupNote: describeSetupNote(picked, readyButRefused, hasLanguageChoices(context.preferences)),
      selection: picked ? picked.selection : null,
      parakeetChoice: picked?.parakeetChoice || null,
      // A TinyASR model that is missing is offered in place, so its status is read before a press starts anything.
      needsCheck: (candidates.length > 1 || !picked || first.engine === ENGINE_TINYASR) && uncheckedEngines.length > 0,
      uncheckedEngines,
    };
  }

  /** Whether main left a waiting recording alone, because a new transcript would remove what the user made,
   * or because the transcript file is missing. */
  function waitsForReplacementAnswer(meeting, { waitingForUser = [] } = {}) {
    return meeting?.transcriptionStatus === 'pending' && waitingForUser.includes(String(meeting.id));
  }

  const isInstalled = (status) => ['ready', 'repair-required'].includes(lower(status?.status)) && status.supported !== false;

  /**
   * Whether the resume at start-up leaves a waiting recording for the user: it asks first, or nothing usable is saved
   * with it and Parakeet v3 cannot take it, because it does not have the language, or because it is not installed while
   * another engine is. Main decides the same way (request-resolution.js).
   */
  function waitsForTranscribe(meeting, context = {}) {
    if (waitsForReplacementAnswer(meeting, context)) return true;
    if (meeting?.transcriptionStatus !== 'pending') return false;
    const engine = lower(getSavedRequest(meeting)?.engine);
    if ([ENGINE_PARAKEET, ENGINE_QWEN3_ASR, ENGINE_TINYASR].includes(engine)) return false;
    const { parakeetStatus, qwenStatus, tinyAsrStatus } = context;
    const language = getRecordingLanguage(meeting);
    if (!isSupportedTranscriptionLanguage(language, ENGINE_PARAKEET)) return Boolean(getLanguageName(language));
    return ['not-installed', 'unsupported'].includes(lower(parakeetStatus?.status)) && (isInstalled(qwenStatus) || isInstalled(tinyAsrStatus));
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
    if (retry.engine === ENGINE_TINYASR && Object.hasOwn(TINYASR_NEEDS, retry.state)) return TINYASR_NEEDS[retry.state](retry.engineLabel);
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
    describeNewChoice,
    describeReplacementQuestion,
    describeRetryEngine,
    describeRetryRun,
    describeRetryUse,
    getProcessorMoveKey,
    getParakeetEngineState,
    getChoiceContext,
    getQwenEngineState,
    getTinyAsrEngineState,
    isUnsupportedLanguageCode,
    resolveTranscriptionRetryAvailability,
    savedRequestRunsOnGpu,
    waitsForReplacementAnswer,
    waitsForTranscribe,
  };
}));
