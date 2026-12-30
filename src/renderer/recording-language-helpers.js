/**
 * The lists of languages on the page, what the engine cards say about "Your languages" (the setting
 * `recordingLanguages`), the summary model for them, and the first fill for people who used the app before the setting
 * existed. Which model takes a language is in language-model-helpers.js. No page access.
 */
(function initRecordingLanguageHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./transcription-engine-helpers'), require('./summary-language-helpers'), require('./language-model-helpers'),
      require('./language-choice-helpers'),
    );
    return;
  }

  root.recordingLanguageHelpers = factory(
    root.transcriptionEngineHelpers, root.summaryLanguageHelpers, root.languageModelHelpers, root.languageChoiceHelpers,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildRecordingLanguageHelpers(engineHelpers, summaryHelpers, languageModels, languageChoices) {
  'use strict';

  const {
    ENGINE_PARAKEET,
    ENGINE_QWEN3_ASR,
    PARAKEET_SUPPORTED_LANGUAGES,
    QWEN3_ASR_SUPPORTED_LANGUAGES,
    buildQwen3AsrSettingsView,
    getTranscriptionLanguageLabel,
  } = engineHelpers;
  const { listOfferedLanguages, normalizeLanguageCode, sortLanguages } = languageModels;
  const { SAME_AS_RECORDING, buildMessage, getWeakLanguageNote } = summaryHelpers;

  const AUTO_DETECT = 'auto';

  // Every sentence and heading of this file. Names go in the braces; nothing else is put together.
  const RECORDING_LANGUAGE_TEXTS = Object.freeze({
    yourLanguages: 'Your languages',
    otherLanguages: 'Other languages',
    allLanguages: 'All languages',
    coversAll: 'Transcribes every language you picked.',
    coversSome: 'Transcribes {covered}. Can’t transcribe {missing}.',
    coversNone: 'Can’t transcribe {missing}.',
    needsEngineOne: '{languages} needs {engine}.',
    needsEngineSeveral: '{languages} need {engine}.',
    setUpBoth: 'You can set up both and switch in Settings.',
    needsTinyAsrOne: '{languages} needs TinyASR. You can download it from Record.',
    needsTinyAsrSeveral: '{languages} need TinyASR. You can download it from Record.',
    notInThisBuildOne: '{languages} needs {engine}, which isn’t in this version of AvaNevis.',
    notInThisBuildSeveral: '{languages} need {engine}, which isn’t in this version of AvaNevis.',
    notOnThisComputerOne: '{languages} needs {engine}, which can’t run on this device.',
    notOnThisComputerSeveral: '{languages} need {engine}, which can’t run on this device.',
  });

  // Parakeet comes first: it is suggested when both engines cover the same languages.
  const ENGINES = Object.freeze([
    { engine: ENGINE_PARAKEET, name: 'Parakeet v3', languages: PARAKEET_SUPPORTED_LANGUAGES },
    { engine: ENGINE_QWEN3_ASR, name: 'Qwen3-ASR', languages: QWEN3_ASR_SUPPORTED_LANGUAGES },
  ]);
  // Every language that the app offers, in the one order of every language list, which the functions below keep.
  const RECORDING_LANGUAGES = Object.freeze(listOfferedLanguages());

  const lower = (value) => String(value == null ? '' : value).trim().toLowerCase();
  const message = (key, values) => buildMessage(RECORDING_LANGUAGE_TEXTS, key, values);
  const listFormat = new Intl.ListFormat('en', { type: 'conjunction' });
  const nameLanguages = (codes) => listFormat.format(codes.map(getTranscriptionLanguageLabel));

  /** The languages of a list that the app can transcribe, each once, in the one order of every list. */
  function cleanRecordingLanguages(languages) {
    const codes = Array.isArray(languages) ? languages.map(normalizeLanguageCode) : [];
    return RECORDING_LANGUAGES.filter((code) => codes.includes(code));
  }

  // --- Engines --------------------------------------------------------------------------------------------

  /** For each engine, which of the picked languages it covers, with the text for its card. */
  function getEngineCoverage(recordingLanguages) {
    const picked = cleanRecordingLanguages(recordingLanguages);
    return ENGINES.map(({ engine, name, languages }) => {
      const covered = picked.filter((code) => languages.includes(code));
      const missing = picked.filter((code) => !languages.includes(code));
      const key = missing.length === 0 ? 'coversAll' : (covered.length > 0 ? 'coversSome' : 'coversNone');
      return {
        engine,
        name,
        covered,
        missing,
        coversAll: missing.length === 0,
        message: picked.length > 0
          ? message(key, { covered: nameLanguages(covered), missing: nameLanguages(missing) })
          : null,
      };
    });
  }

  /** Whether an engine can be set up here: 'available', 'checking', 'not-in-build' or 'not-on-computer'. */
  function getEngineAvailability(engine, status) {
    const state = lower(status && status.status);
    if (!status || state === 'checking' || state === 'unknown') return 'checking';
    if (status.supported === false || state === 'unsupported') {
      return status.code === 'STORE_RUNTIME_DOWNLOAD_DISABLED' ? 'not-in-build' : 'not-on-computer';
    }
    if (engine === ENGINE_QWEN3_ASR) {
      const { models } = buildQwen3AsrSettingsView({ status });
      if (models.every((model) => model.hardBlocked && !model.ready)) return 'not-on-computer';
    }
    return 'available';
  }

  /**
   * The engine to suggest, and what to say when no single engine will do. An engine that cannot run here
   * is never suggested. While its status is still being read and the answer depends on it, `isChecking`
   * is true and nothing is suggested.
   */
  function suggestTranscriptionEngine({ recordingLanguages, parakeetStatus, qwenStatus } = {}) {
    const statuses = { [ENGINE_PARAKEET]: parakeetStatus, [ENGINE_QWEN3_ASR]: qwenStatus };
    const engines = getEngineCoverage(recordingLanguages)
      .map((entry) => ({ ...entry, availability: getEngineAvailability(entry.engine, statuses[entry.engine]) }));
    const [parakeet] = engines;
    const isSettled = parakeet.availability === 'available' && parakeet.coversAll;
    if (!isSettled && engines.some(({ availability }) => availability === 'checking')) {
      return { suggestedEngine: null, isChecking: true, engines, messages: [] };
    }

    const available = engines.filter(({ availability }) => availability === 'available');
    const hasPicked = engines.some(({ covered, missing }) => covered.length + missing.length > 0);
    const best = available.reduce((found, entry) => (
      !found || entry.covered.length > found.covered.length ? entry : found
    ), null);
    const suggested = best && (best.covered.length > 0 || !hasPicked) ? best : null;
    return {
      suggestedEngine: suggested ? suggested.engine : null,
      isChecking: false,
      engines,
      messages: suggested && suggested.coversAll ? [] : describeEngineNeeds(engines),
    };
  }

  function describeEngineNeeds(engines) {
    // What only one engine covers is what the other one misses. What both miss has no card here.
    const neither = engines[0].missing.filter((code) => engines[1].missing.includes(code));
    const needs = engines.map((entry, index) => ({ ...entry, only: engines[1 - index].missing.filter((code) => !neither.includes(code)) }))
      .filter(({ only }) => only.length > 0);
    const isAvailable = ({ availability }) => availability === 'available';
    const canSetUpBoth = needs.length === 2 && needs.every(isAvailable);
    // What cannot be transcribed here comes first, then what the other engine is for.
    const messages = [...needs.filter((entry) => !isAvailable(entry)), ...needs.filter(isAvailable)]
      .map(({ name, only, availability }) => {
        const key = { available: 'needsEngine', 'not-in-build': 'notInThisBuild', 'not-on-computer': 'notOnThisComputer' }[availability];
        return message(`${key}${only.length === 1 ? 'One' : 'Several'}`, { languages: nameLanguages(only), engine: name });
      });
    if (canSetUpBoth) messages.push(message('setUpBoth'));
    if (neither.length > 0) {
      messages.push(message(neither.length === 1 ? 'needsTinyAsrOne' : 'needsTinyAsrSeveral', { languages: nameLanguages(neither) }));
    }
    return messages;
  }

  // --- Lists ----------------------------------------------------------------------------------------------

  /** Groups for a language list: the first choices without a heading, "Your languages", then the others. */
  function groupLanguageOptions(firstOptions, options, recordingLanguages) {
    const picked = cleanRecordingLanguages(recordingLanguages);
    const sorted = sortLanguages(options.map(({ value }) => value)).map((code) => options.find(({ value }) => value === code));
    const yours = sorted.filter(({ value }) => picked.includes(value));
    const others = sorted.filter(({ value }) => !picked.includes(value));
    return [
      { key: 'first', label: '', options: firstOptions },
      { key: 'yourLanguages', label: RECORDING_LANGUAGE_TEXTS.yourLanguages, options: yours },
      yours.length > 0
        ? { key: 'otherLanguages', label: RECORDING_LANGUAGE_TEXTS.otherLanguages, options: others }
        : { key: 'allLanguages', label: RECORDING_LANGUAGE_TEXTS.allLanguages, options: others },
    ].filter((group) => group.options.length > 0);
  }

  const listLanguageOptions = (context) => listOfferedLanguages(context)
    .map((value) => ({ value, label: getTranscriptionLanguageLabel(value) }));

  /** The list on Record, in the import window and for the default language in Settings. Auto-detect only where it is allowed. */
  function buildTranscriptionLanguageGroups(settings, context) {
    const isAutoAllowed = languageChoices.allowsAutoDetect(settings, context);
    return groupLanguageOptions(
      isAutoAllowed ? [{ value: AUTO_DETECT, label: getTranscriptionLanguageLabel(AUTO_DETECT) }] : [],
      listLanguageOptions(context),
      settings && settings.recordingLanguages,
    );
  }

  /** The list in which "Your languages" are picked: everything that this build can transcribe. */
  function buildRecordingLanguageGroups(recordingLanguages, context) {
    return groupLanguageOptions([], listLanguageOptions(context), recordingLanguages);
  }

  /**
   * The list for the summary language, in Settings and in the summary window. The window passes
   * `recordingLanguage`, a code, and its first choice then names it.
   */
  function buildSummaryLanguageGroups(policy, recordingLanguages, recordingLanguage = null) {
    const names = (policy && policy.names) || {};
    const texts = summaryHelpers.SUMMARY_LANGUAGE_TEXTS;
    const first = recordingLanguage && names[recordingLanguage]
      ? buildMessage(texts, 'sameAsRecordingNamed', { language: names[recordingLanguage] })
      : buildMessage(texts, 'sameAsRecording');
    const languages = Array.isArray(policy && policy.languages) ? policy.languages : [];
    return groupLanguageOptions(
      [{ value: SAME_AS_RECORDING, label: first.text }],
      languages.map((value) => ({ value, label: names[value] || getTranscriptionLanguageLabel(value) })),
      recordingLanguages,
    );
  }

  // --- The summary model of the set-up --------------------------------------------------------------------

  // The order in which models are suggested: ready ones, then those with room to spare, then the rest.
  function rankSummaryModel(model) {
    if (isSummaryModelReady(model)) return 0;
    return ['fits', 'likely_fits'].includes(model.fit && model.fit.status) ? 1 : 2;
  }

  function isSummaryModelReady(model) {
    return Boolean(model.installed && model.setupComplete && model.status === 'ready');
  }

  // Same rule as the disabled rows of buildSummaryModelOptions in onboarding-wizard-step-helpers.js.
  function isSummaryModelBlocked(model) {
    const { fit, storageFit } = model;
    return !isSummaryModelReady(model) && Boolean(
      (fit && (fit.blocked === true || fit.status === 'needs_more_memory'))
      || (storageFit && (storageFit.blocked === true || storageFit.ok === false)),
    );
  }

  /**
   * The summary model the set-up suggests. `modelId` is null when the languages change nothing: then the
   * set-up suggests what it always did. When only a model that may be weak in the language fits, that one is
   * suggested with its note.
   */
  function suggestSummaryModel(library, { recordingLanguages, summaryLanguage = SAME_AS_RECORDING } = {}) {
    const isChosen = Boolean(summaryLanguage) && summaryLanguage !== SAME_AS_RECORDING;
    const picked = cleanRecordingLanguages(recordingLanguages);
    const language = [...(isChosen ? [summaryLanguage] : []), ...picked].find((code) => code !== 'en');
    if (!language) return { modelId: null, note: null };

    const defaultModelId = library && library.defaultModelId;
    const rank = (model) => rankSummaryModel(model) * 2 + (model.modelId === defaultModelId ? 0 : 1);
    const models = ((library && library.models) || [])
      .filter((model) => model.retired !== true && !isSummaryModelBlocked(model)
        && Array.isArray(model.languagePolicy?.languages) && model.languagePolicy.languages.includes(language))
      .sort((left, right) => rank(left) - rank(right));
    const model = models.find(({ languageSupport }) => languageSupport === 'many') || models[0];
    if (!model) return { modelId: null, note: null };
    return {
      modelId: model.modelId,
      note: getWeakLanguageNote({ model, language: isChosen ? summaryLanguage : language }),
    };
  }

  // --- The first fill -------------------------------------------------------------------------------------

  // Codes that a system still writes for a language with another one here. `no` is the Norwegian that most people write.
  const SYSTEM_CODES = Object.freeze({ tl: 'fil', no: 'nb', iw: 'he', in: 'id' });
  // The languages here whose other script is a language of its own.
  const USUAL_SCRIPTS = Object.freeze({ sr: 'cyrl', uz: 'latn' });

  /**
   * The language of the computer, or null when the app cannot transcribe it. `systemLanguages` is the list of
   * `getSystemInfo()`, the preferred one first. The locale of the page is only used when that list is missing.
   */
  function getComputerRecordingLanguage({ systemLanguages, pageLocale } = {}) {
    const locale = (Array.isArray(systemLanguages) && systemLanguages[0]) || pageLocale;
    const [primary, ...rest] = lower(locale).split(/[.@]/)[0].split(/[-_]/);
    const base = Object.hasOwn(SYSTEM_CODES, primary) ? SYSTEM_CODES[primary] : primary;
    // Another script is another language here: its text could not be read by whoever uses this computer.
    const script = rest.find((part) => /^[a-z]{4}$/.test(part));
    const isOtherScript = script && Object.hasOwn(USUAL_SCRIPTS, base) && USUAL_SCRIPTS[base] !== script;
    const code = isOtherScript ? normalizeLanguageCode(`${base}-${script}`) : base;
    return RECORDING_LANGUAGES.includes(code) ? code : null;
  }

  // The scan adds a recording it finds with the model 'unknown' and a guessed language, which says nothing.
  function getLanguageOfRecording(recording) {
    if (!recording || recording.model === 'unknown') return '';
    return normalizeLanguageCode(recording.detectedLanguage) || normalizeLanguageCode(recording.language);
  }

  /** Whether "Your languages" was never filled in. A list that the user emptied counts as filled in. */
  function needsFirstRecordingLanguages(settings) {
    return !Array.isArray(settings && settings.recordingLanguages);
  }

  /**
   * "Your languages" for people who used the app before the setting existed: the languages of at least two
   * recordings and the default language. When both say nothing, the language of the computer.
   * Null when there is nothing to fill in: the list exists, or the set-up will ask a new user.
   */
  function buildFirstRecordingLanguages({ settings, recordings, systemLanguages, pageLocale } = {}) {
    if (!needsFirstRecordingLanguages(settings)) return null;
    const list = Array.isArray(recordings) ? recordings : [];
    if (!settings?.onboardingCompleted && !settings?.hasRecordedBefore && list.length === 0) return null;

    const counts = new Map();
    for (const recording of list) {
      const code = getLanguageOfRecording(recording);
      counts.set(code, (counts.get(code) || 0) + 1);
    }
    const used = [...counts].filter(([, count]) => count >= 2)
      .map(([code]) => code);
    const languages = cleanRecordingLanguages([...used, settings?.transcriptionLanguage]);
    return languages.length > 0
      ? languages
      : cleanRecordingLanguages([getComputerRecordingLanguage({ systemLanguages, pageLocale })]);
  }

  return {
    RECORDING_LANGUAGES,
    RECORDING_LANGUAGE_TEXTS,
    getEngineCoverage,
    suggestTranscriptionEngine,
    buildTranscriptionLanguageGroups,
    buildRecordingLanguageGroups,
    buildSummaryLanguageGroups,
    suggestSummaryModel,
    getComputerRecordingLanguage,
    needsFirstRecordingLanguages,
    buildFirstRecordingLanguages,
  };
}));
