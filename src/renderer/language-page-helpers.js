/**
 * The words and the lists of the languages page in Settings > Transcription. No page access, and no rule about which
 * model takes a language: those are languageModelHelpers and languageChoiceHelpers.
 */
(function initLanguagePageHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./language-model-helpers'), require('./language-choice-helpers'));
    return;
  }
  root.languagePageHelpers = factory(root.languageModelHelpers, root.languageChoiceHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildLanguagePageHelpers(models, choices) {
  'use strict';

  const { ENGINE_PARAKEET, ENGINE_QWEN3_ASR, ENGINE_TINYASR, getLanguageName, getModelEngine, getModelName } = models;

  const listNames = (codes) => new Intl.ListFormat('en').format(codes.map(getLanguageName));

  /** The files a model shares with the others of its engine, for its details. */
  function describeSharedFiles(modelId) {
    const engine = getModelEngine(modelId);
    if (engine === ENGINE_QWEN3_ASR) return 'Both Qwen3-ASR models share the same runtime.';
    return engine === ENGINE_TINYASR ? 'All TinyASR models use the same voice detection files.' : '';
  }

  /** The name on a closed line: every TinyASR model is "TinyASR" there, its languages are the line itself. */
  const getShortModelName = (modelId) => (getModelEngine(modelId) === ENGINE_TINYASR ? 'TinyASR' : getModelName(modelId));

  /** What a new recording really does, in one sentence. */
  function describeStart(settings, context) {
    const chosen = choices.getChosenLanguages(settings, context);
    if (chosen.length === 0) return 'Add a language to get started.';
    const start = choices.resolveTranscriptionModel(settings, settings.transcriptionLanguage, context);
    if (start.language !== 'auto') return `New recordings default to ${getLanguageName(start.language)}.`;
    if (!choices.getKeptAutoEngine(settings, context)) return 'AvaNevis detects the language automatically (Auto-detect).';
    const name = getModelName(start.modelId);
    const unknown = chosen.filter((code) => !models.engineKnowsLanguage(start.engine, code));
    return unknown.length
      ? `Auto-detect uses ${name}, which doesn’t support ${listNames(unknown)}.`
      : `Auto-detect uses ${name}.`;
  }

  /**
   * Whether the page asks what a new recording starts with. "Make usual" says it, except where Auto-detect is a choice
   * (every language is Parakeet's, or Auto-detect was kept from before) and where a fixed language is not the usual one.
   */
  function canChooseStart(settings, context) {
    if (choices.getChosenLanguages(settings, context).length === 0) return false;
    return choices.allowsAutoDetect(settings, context)
      || choices.resolveTranscriptionModel(settings, settings.transcriptionLanguage, context).language !== choices.getUsualLanguage(settings, context);
  }

  /** The chosen languages, in the one order, each with its model. */
  function listLanguageLines(settings, context) {
    const chosen = choices.getChosenLanguages(settings, context);
    const usual = choices.getUsualLanguage(settings, context);
    return chosen.map((code) => {
      const { modelId, engine } = choices.getLanguageModel(settings, code, context);
      const build = { isStoreBuild: context.isStoreBuild === true, qwenModelId: choices.getQwenModelId(settings, context) };
      return {
        code,
        name: getLanguageName(code),
        isUsual: code === usual,
        isWeak: models.isWeakLanguage(code),
        modelId,
        engine,
        shortName: getShortModelName(modelId),
        canRemove: chosen.length > 1,
        others: models.listLanguageModels(code, build),
      };
    });
  }

  /** Every model of this build once, in the order of the languages that it takes. */
  function listAllModels(context) {
    const build = { isStoreBuild: context.isStoreBuild === true };
    const byName = models.listOfferedLanguages(build).sort((left, right) => getLanguageName(left).localeCompare(getLanguageName(right), 'en'));
    return [...new Set(byName.flatMap((code) => models.listLanguageModels(code, build).map(({ modelId }) => modelId)))];
  }

  /** The chosen languages whose model this is. */
  function listLanguagesOfModel(settings, context, modelId) {
    return choices.getChosenLanguages(settings, context)
      .filter((code) => choices.getLanguageModel(settings, code, context).modelId === modelId);
  }

  /** The languages a model knows, among those this build offers. */
  const listKnownLanguages = (modelId, context) => models.listOfferedLanguages(context).filter((code) => models.modelKnowsLanguage(modelId, code));

  /**
   * The question before a language goes: `{ title, lines, change, modelId, offersModel, offersStop }`. When nothing else
   * needs its model, `offersModel` offers to remove one that `isInstalled`, and `offersStop` to stop the download of one
   * that `isLoading`. Null when the language cannot be removed.
   */
  function describeLanguageRemoval(settings, context, code, { isInstalled = false, isLoading = false } = {}) {
    const chosen = choices.getChosenLanguages(settings, context);
    if (chosen.length < 2 || !chosen.includes(code)) return null;
    const change = choices.setChosenLanguages(settings, chosen.filter((item) => item !== code), context);
    const next = { ...settings, ...change };
    const { modelId } = choices.getLanguageModel(settings, code, context);
    const name = getModelName(modelId);
    const isNeeded = choices.listUsedModels(next, context).some((used) => used.modelId === modelId);
    const lines = [];
    if (choices.getUsualLanguage(settings, context) === code) {
      lines.push(`${getLanguageName(choices.getUsualLanguage(next, context))} will become your preferred language.`);
    }
    const stays = isLoading && !isInstalled ? 'Its download will continue.' : 'It will stay on this computer.';
    const others = isNeeded ? listLanguagesOfModel(next, context, modelId) : [];
    if (others.length === 1) lines.push(`${getLanguageName(others[0])} still uses ${name}. ${stays}`);
    else if (others.length) lines.push(`Other languages still use ${name}. ${stays}`);
    else if (isNeeded) lines.push(`Auto-detect still uses ${name}. ${stays}`);
    lines.push('Saved recordings and transcripts stay in Library.');
    return { title: `Remove ${getLanguageName(code)}?`, lines, change, modelId, offersModel: !isNeeded && isInstalled, offersStop: !isNeeded && isLoading && !isInstalled };
  }

  /** What a removal of Parakeet v3 deletes, by how it was set up: `{ isStoreBuild, device }`. */
  function describeParakeetFiles({ isStoreBuild = false, device = '' }) {
    if (isStoreBuild) return 'The downloaded Parakeet v3 model will be removed from this computer.';
    return device === 'cpu'
      ? 'The Parakeet v3 model and its CPU runtime files will be removed from this computer.'
      : 'Parakeet v3 and its GPU runtime will be removed from this computer.';
  }

  /** The question before a model is removed from the device. `parakeet` is what describeParakeetFiles reads. */
  function describeModelRemoval(settings, context, modelId, parakeet = {}) {
    const name = getModelName(modelId);
    const used = listLanguagesOfModel(settings, context, modelId);
    return {
      title: `Remove ${name} from this computer?`,
      lines: [
        ...(getModelEngine(modelId) === ENGINE_PARAKEET ? [describeParakeetFiles(parakeet)] : []),
        used.length
          ? `${listNames(used)} can’t be transcribed until you download ${used.length > 1 ? 'a model for them' : 'a model for it'} again.`
          : (choices.listUsedModels(settings, context).some((entry) => entry.modelId === modelId)
            ? 'Auto-detect won’t work until you download it again.' : 'Not used by any of your selected languages.'),
        'Saved recordings and transcripts stay in Library.',
      ],
    };
  }

  return {
    canChooseStart,
    describeLanguageRemoval,
    describeModelRemoval,
    describeSharedFiles,
    describeStart,
    getShortModelName,
    listAllModels,
    listKnownLanguages,
    listLanguageLines,
    listLanguagesOfModel,
  };
}));
