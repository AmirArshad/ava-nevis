/**
 * What a person chose about languages, and what follows for a recording. No page access: each function that changes
 * something returns the settings to save together, or null when nothing changes.
 *
 * Settings: `recordingLanguages` ("Your languages"), `usualLanguage`, `languageModels` (language -> model, only where
 * another model than the recommended one was chosen), `keptAuto` (the engine of an Auto-detect from an earlier version)
 * and `transcriptionLanguage`, what a recording starts with: a fixed language from an earlier version, a choice in
 * Settings, or what the languages say. A pick on Record is no setting. `activeEngine` is the choice of an earlier
 * version, or of the engine cards. Once `languageModels` or `usualLanguage` exists, it no longer decides anything here.
 *
 * `context` is `{ isStoreBuild, installedQwenModels }`. A value that is damaged, or that this build does not offer, is
 * not used, and stays as it is.
 */
(function initLanguageChoiceHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./language-model-helpers'));
    return;
  }
  root.languageChoiceHelpers = factory(root.languageModelHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildLanguageChoiceHelpers(models) {
  'use strict';

  const {
    ENGINE_PARAKEET, ENGINE_QWEN3_ASR, PARAKEET_MODEL_ID, QWEN3_ASR_DEFAULT_MODEL_ID, QWEN3_ASR_MODELS,
    engineKnowsLanguage, getLanguageName, getModelEngine, getRecommendedModel, listLanguageModels, listOfferedLanguages,
    normalizeLanguageCode, sortLanguages,
  } = models;
  const AUTO_DETECT = 'auto';

  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const readObject = (value) => (isObject(value) ? value : {});

  // --- Reading ---------------------------------------------------------------------------------------------

  /** Whether the settings already say which model takes which language. */
  function hasLanguageChoices(settings) {
    return Boolean(settings) && (settings.languageModels != null || settings.usualLanguage != null);
  }

  /** The size of Qwen3-ASR: the chosen one, else the only installed one, else the small one. */
  function getQwenModelId(settings, { installedQwenModels = [] } = {}) {
    const chosen = String(readObject(settings?.qwen3Asr).modelId || '').trim().toLowerCase();
    const found = QWEN3_ASR_MODELS.find((modelId) => chosen === modelId || modelId === `qwen3-asr-${chosen}`);
    if (found) return found;
    return installedQwenModels.length === 1 && QWEN3_ASR_MODELS.includes(installedQwenModels[0])
      ? installedQwenModels[0]
      : QWEN3_ASR_DEFAULT_MODEL_ID;
  }

  const getBuild = (settings, context = {}) => ({
    isStoreBuild: context.isStoreBuild === true, qwenModelId: getQwenModelId(settings, context),
  });

  const readEarlierEngine = (settings) => (
    String(settings?.activeEngine || '').trim().toLowerCase() === ENGINE_QWEN3_ASR ? ENGINE_QWEN3_ASR : ENGINE_PARAKEET
  );

  const getEngineModelId = (engine, settings, context) => (
    engine === ENGINE_QWEN3_ASR ? getQwenModelId(settings, context) : PARAKEET_MODEL_ID
  );

  const readCodes = (value) => (Array.isArray(value) ? value.map(normalizeLanguageCode).filter(getLanguageName) : []);

  /** The stored languages that this build offers, each once, in the one order. */
  function getChosenLanguages(settings, context = {}) {
    const codes = readCodes(settings?.recordingLanguages);
    return listOfferedLanguages(context).filter((code) => codes.includes(code));
  }

  /** What the person chose instead of the recommended model for one of their languages, or null. */
  function getOtherModelId(settings, code, context) {
    const stored = readObject(settings?.languageModels);
    if (!Object.hasOwn(stored, code) || !getChosenLanguages(settings, context).includes(code)) return null;
    const model = listLanguageModels(code, getBuild(settings, context)).find(({ modelId }) => modelId === stored[code]);
    return model && !model.isRecommended ? model.modelId : null;
  }

  /** The model for a language: `{ engine, modelId }`, or null when this build does not offer the language. */
  function getLanguageModel(settings, code, context = {}) {
    if (!hasLanguageChoices(settings)) {
      const engine = readEarlierEngine(settings);
      if (engineKnowsLanguage(engine, code)) return { engine, modelId: getEngineModelId(engine, settings, context) };
    }
    const other = getOtherModelId(settings, code, context);
    return other ? { engine: getModelEngine(other), modelId: other } : getRecommendedModel(code, getBuild(settings, context));
  }

  function getUsualLanguage(settings, context = {}) {
    const chosen = getChosenLanguages(settings, context);
    const usual = normalizeLanguageCode(settings?.usualLanguage);
    return chosen.includes(usual) ? usual : (chosen[0] || '');
  }

  /** The engine of the kept Auto-detect, or ''. The Microsoft Store build has no Qwen3-ASR. */
  function getKeptAutoEngine(settings, { isStoreBuild = false } = {}) {
    const engine = settings?.keptAuto;
    return engine === ENGINE_PARAKEET || (engine === ENGINE_QWEN3_ASR && !isStoreBuild) ? engine : '';
  }

  /**
   * Whether a recording can start without a language: with the kept choice, or when Parakeet v3 takes every chosen
   * language, by the table and without another choice for one of them.
   */
  function allowsAutoDetect(settings, context = {}) {
    if (!hasLanguageChoices(settings) || getKeptAutoEngine(settings, context)) return true;
    return getChosenLanguages(settings, context).every((code) => (
      getRecommendedModel(code, getBuild(settings, context)).engine === ENGINE_PARAKEET && !getOtherModelId(settings, code, context)
    ));
  }

  /** What a new recording starts with by the languages alone. */
  function getStartLanguage(settings, context = {}) {
    return allowsAutoDetect(settings, context) ? AUTO_DETECT : getUsualLanguage(settings, context);
  }

  /** The language of a choice as it can be used now: a language, or 'auto' where that is allowed, else the start choice. */
  function resolveLanguageChoice(settings, language, context = {}) {
    const code = normalizeLanguageCode(language);
    if (code && code !== AUTO_DETECT && getLanguageModel(settings, code, context)) return code;
    return getStartLanguage(settings, context);
  }

  /** What transcribes a choice: `{ language, engine, modelId }`. Without `language` it is what a recording starts with. */
  function resolveTranscriptionModel(settings, language = settings?.transcriptionLanguage, context = {}) {
    const code = resolveLanguageChoice(settings, language, context);
    if (code !== AUTO_DETECT) return { language: code, ...getLanguageModel(settings, code, context) };
    const engine = hasLanguageChoices(settings) ? (getKeptAutoEngine(settings, context) || ENGINE_PARAKEET) : readEarlierEngine(settings);
    return { language: AUTO_DETECT, engine, modelId: getEngineModelId(engine, settings, context) };
  }

  /** The chosen languages whose model is not the recommended one: `[{ language, used, recommended }]`. */
  function listBetterModels(settings, context = {}) {
    return getChosenLanguages(settings, context)
      .map((language) => ({
        language,
        used: getLanguageModel(settings, language, context),
        recommended: getRecommendedModel(language, getBuild(settings, context)),
      }))
      .filter(({ used, recommended }) => used.modelId !== recommended.modelId);
  }

  /** The models that the choices need, each once, with their languages: `[{ engine, modelId, languages, forAuto }]`. */
  function listUsedModels(settings, context = {}) {
    const used = new Map();
    const add = ({ engine, modelId }, change) => {
      const entry = used.get(modelId) || { engine, modelId, languages: [], forAuto: false };
      change(entry);
      used.set(modelId, entry);
    };
    if (allowsAutoDetect(settings, context)) {
      add(resolveTranscriptionModel(settings, AUTO_DETECT, context), (entry) => { entry.forAuto = true; });
    }
    for (const code of getChosenLanguages(settings, context)) {
      add(getLanguageModel(settings, code, context), (entry) => { entry.languages.push(code); });
    }
    return [...used.values()];
  }

  // --- Changing --------------------------------------------------------------------------------------------

  /** `stored` with `engine` for each of `languages` that it knows. The recommended model needs no entry. */
  function withEngine(stored, engine, languages, settings, context) {
    const next = { ...readObject(stored) };
    const modelId = getEngineModelId(engine, settings, context);
    for (const code of languages.filter((item) => engineKnowsLanguage(engine, item))) {
      if (getRecommendedModel(code, getBuild(settings, context))?.modelId === modelId) delete next[code];
      else next[code] = modelId;
    }
    return next;
  }

  /** Languages in the stored list that this build does not offer. They stay stored. */
  function listStoredOnly(settings, context) {
    const offered = listOfferedLanguages(context);
    return (Array.isArray(settings?.recordingLanguages) ? settings.recordingLanguages : [])
      .filter((code) => typeof code === 'string' && !offered.includes(normalizeLanguageCode(code)));
  }

  /**
   * The choices of an earlier version as choices of languages. An engine that was chosen stays for every language it
   * knows, a fixed language becomes the usual one, and Auto-detect goes on with its engine (`keptAuto`). Null when it
   * was done before, and while there is no language. `computerLanguage` is the language of the computer, if known.
   */
  function convertEarlierChoices(settings, { computerLanguage = '', ...context } = {}) {
    if (hasLanguageChoices(settings)) return null;
    const engine = readEarlierEngine(settings);
    const saved = normalizeLanguageCode(settings?.transcriptionLanguage);
    const fixed = getLanguageName(saved) ? saved : '';
    const stored = Array.isArray(settings?.recordingLanguages) ? settings.recordingLanguages : [];
    const joined = fixed && !readCodes(stored).includes(fixed) ? [...stored, fixed] : stored;
    const next = { ...settings, recordingLanguages: joined };
    const chosen = getChosenLanguages(next, context);
    if (chosen.length === 0) return null;
    const usualLanguage = [fixed, computerLanguage].find((code) => code && chosen.includes(code)) || chosen[0];
    const change = {
      recordingLanguages: [...chosen, ...listStoredOnly(next, context)],
      usualLanguage,
      languageModels: withEngine({}, engine, chosen, settings, context),
      ...(fixed ? {} : { keptAuto: engine }),
    };
    return { ...change, transcriptionLanguage: resolveLanguageChoice({ ...settings, ...change }, fixed || AUTO_DETECT, context) };
  }

  const convertFirst = (settings, context) => ({ ...settings, ...convertEarlierChoices(settings, context) });

  /** A choice of the person ends the kept Auto-detect or fixed language, and recordings start with what the languages say. */
  function finishChange(settings, change, context) {
    const next = { ...change, keptAuto: undefined };
    return { ...next, transcriptionLanguage: getStartLanguage({ ...settings, ...next }, context) };
  }

  /** The next of the languages after `code`, in the order of the list, or the first. */
  function getNextLanguage(previous, code, chosen) {
    const following = previous.slice(previous.indexOf(code) + 1).find((item) => chosen.includes(item));
    return following || chosen[0];
  }

  /**
   * Parakeet v3 is set from the first start on, so before a finished set-up and a recording it is nobody's choice. The
   * engine cards store Qwen3-ASR only when somebody uses it.
   */
  function hasEarlierEngine(settings) {
    return readEarlierEngine(settings) === ENGINE_QWEN3_ASR || Boolean(settings?.onboardingCompleted || settings?.hasRecordedBefore);
  }

  /**
   * "Your languages" as the app fills them in by itself: only the list and its usual language. What was chosen meanwhile
   * stays: another model, the kept Auto-detect and what a recording starts with.
   */
  function fillChosenLanguages(settings, languages, context = {}) {
    const next = { ...settings, recordingLanguages: languages };
    const chosen = getChosenLanguages(next, context);
    const start = normalizeLanguageCode(settings?.transcriptionLanguage);
    const usualLanguage = [normalizeLanguageCode(settings?.usualLanguage), start].find((code) => chosen.includes(code)) || chosen[0];
    return { recordingLanguages: languages, ...(usualLanguage ? { usualLanguage } : {}) };
  }

  /** "Your languages" as they were just picked. Null when they are the ones that are stored. */
  function setChosenLanguages(settings, languages, context = {}) {
    const wanted = readCodes(languages);
    const chosen = listOfferedLanguages(context).filter((code) => wanted.includes(code));
    const previous = getChosenLanguages(settings, context);
    if (Array.isArray(settings?.recordingLanguages) && sortLanguages(chosen).join() === previous.join()) return null;

    const isFirst = !hasLanguageChoices(settings);
    const languageModels = isFirst
      ? withEngine({}, readEarlierEngine(settings), hasEarlierEngine(settings) ? chosen : [], settings, context)
      : { ...readObject(settings.languageModels) };
    for (const code of previous.filter((item) => !chosen.includes(item))) delete languageModels[code];
    const fixed = normalizeLanguageCode(settings?.transcriptionLanguage);
    const usual = isFirst && chosen.includes(fixed) ? fixed : getUsualLanguage(settings, context);
    return finishChange(settings, {
      recordingLanguages: [...chosen, ...listStoredOnly(settings, context)],
      usualLanguage: chosen.includes(usual) ? usual : getNextLanguage(previous, usual, chosen),
      languageModels,
    }, context);
  }

  /** The usual language. Null when it is not one of the chosen ones. */
  function setUsualLanguage(settings, code, context = {}) {
    const before = convertFirst(settings, context);
    if (!getChosenLanguages(before, context).includes(code)) return null;
    const { recordingLanguages, languageModels } = before;
    return finishChange(before, { recordingLanguages, languageModels, usualLanguage: code }, context);
  }

  /** The model for one of the chosen languages. The recommended one removes the other choice. Null when it does not fit. */
  function setLanguageModel(settings, code, modelId, context = {}) {
    const before = convertFirst(settings, context);
    const model = listLanguageModels(code, getBuild(before, context)).find((entry) => entry.modelId === modelId);
    if (!model || !getChosenLanguages(before, context).includes(code)) return null;
    const languageModels = { ...readObject(before.languageModels) };
    if (model.isRecommended) delete languageModels[code];
    else languageModels[code] = modelId;
    return finishChange(before, {
      recordingLanguages: before.recordingLanguages, usualLanguage: getUsualLanguage(before, context), languageModels,
    }, context);
  }

  const setRecommendedModel = (settings, code, context = {}) => (
    setLanguageModel(settings, code, getRecommendedModel(code, getBuild(settings, context))?.modelId, context)
  );

  /**
   * "Use" on an engine card: that engine for every chosen language it knows. Auto-detect stays Auto-detect, on that
   * engine, and a fixed start stays. That language, and `recordLanguage` picked on Record, join the chosen ones when the
   * engine has them, because it is said to be in use for them. `settings` already has the new size of Qwen3-ASR. Null while there is no
   * language and nothing was converted: then `activeEngine` decides, as in earlier versions.
   */
  function setEngineForLanguages(settings, engine, { recordLanguage = '', ...context } = {}) {
    const before = convertFirst(settings, context);
    if (!hasLanguageChoices(before)) return null;
    const language = resolveLanguageChoice(before, before.transcriptionLanguage, context);
    const joining = [language, normalizeLanguageCode(recordLanguage)].filter((code) => engineKnowsLanguage(engine, code));
    const next = { ...before, recordingLanguages: [...getChosenLanguages(before, context), ...joining] };
    const chosen = getChosenLanguages(next, context);
    return {
      ...(chosen.length > 0 ? {
        recordingLanguages: [...chosen, ...listStoredOnly(before, context)], usualLanguage: getUsualLanguage(next, context),
      } : {}),
      languageModels: withEngine(before.languageModels, engine, chosen, before, context),
      keptAuto: language === AUTO_DETECT ? engine : undefined,
      transcriptionLanguage: language,
    };
  }

  return {
    allowsAutoDetect,
    convertEarlierChoices,
    fillChosenLanguages,
    getChosenLanguages,
    getKeptAutoEngine,
    getLanguageModel,
    getQwenModelId,
    getStartLanguage,
    getUsualLanguage,
    hasLanguageChoices,
    listBetterModels,
    listUsedModels,
    resolveLanguageChoice,
    resolveTranscriptionModel,
    setChosenLanguages,
    setEngineForLanguages,
    setLanguageModel,
    setRecommendedModel,
    setUsualLanguage,
  };
}));
