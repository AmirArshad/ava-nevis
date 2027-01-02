/**
 * Which model takes which language. People choose languages; this file, and no other, says which engine and
 * which model transcribe each of them, which others also know it, and how it is called. Main and the page both use it.
 */
(function initLanguageModelHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.languageModelHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildLanguageModelHelpers() {
  'use strict';

  const ENGINE_PARAKEET = 'parakeet';
  const ENGINE_QWEN3_ASR = 'qwen3-asr';
  const ENGINE_TINYASR = 'tinyasr';
  const PARAKEET_MODEL_ID = 'parakeet-tdt-0.6b-v3';
  const QWEN3_ASR_MODELS = Object.freeze(['qwen3-asr-0.6b', 'qwen3-asr-1.7b']);
  const QWEN3_ASR_DEFAULT_MODEL_ID = QWEN3_ASR_MODELS[0];

  // --- What each engine knows ------------------------------------------------------------------------------

  /** Parakeet v3 transcribes these, and finds out by itself which one is spoken. */
  const PARAKEET_SUPPORTED_LANGUAGES = Object.freeze([
    'bg', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'de', 'el', 'hu',
    'it', 'lv', 'lt', 'mt', 'pl', 'pt', 'ro', 'sk', 'sl', 'es', 'sv', 'ru', 'uk',
  ]);
  const QWEN3_ASR_SUPPORTED_LANGUAGES = Object.freeze([
    'ar', 'cs', 'da', 'de', 'el', 'en', 'es', 'fa', 'fi', 'fil',
    'fr', 'hi', 'hu', 'id', 'it', 'ja', 'ko', 'mk', 'ms', 'nl',
    'pl', 'pt', 'ro', 'ru', 'sv', 'th', 'tr', 'vi', 'yue', 'zh',
  ]);

  const NORDIC = 'nl-sv-no-da-is-af';
  const BALKAN = 'bg-sr-hr-bs-sl-mk';
  const INDIC = 'gu-bn-pa-si-or-as';
  const DRAVIDIAN = 'ta-te-kn-ml';
  // App code -> [model file, the model's own code where it is another one]. The rows up to `uz` are the tested ones of
  // the phone app (TinyASRLanguage.offered), with the same file and code: Bengali is in two files, and its own one was
  // tested. The others are here so that a transcript or a request in them can be read; RECOMMENDED says what is offered.
  const TINYASR_ROWS = {
    fa: ['fa'], ar: ['ar'], bg: [BALKAN], cs: ['pl-cs-sk'], el: ['el'], et: ['hu-fi-et'], fi: ['hu-fi-et'],
    hi: ['hi-mr-ur'], id: ['id-ms'], lt: ['lt-lv'], lv: ['lt-lv'], mk: [BALKAN], ms: ['id-ms'], sk: ['pl-cs-sk'],
    sl: [BALKAN], th: ['th-lo'], tr: ['tr-az'], vi: ['vi'], af: [NORDIC], am: ['am'], as: [INDIC], az: ['tr-az'],
    be: ['be'], bn: ['bn'], bs: [BALKAN], ckb: ['ku', 'ku-Sorani'], gu: [INDIC], he: ['he'], hy: ['ka-hy'],
    is: [NORDIC], ka: ['ka-hy'], kk: ['kk-ky'], km: ['en-km'], kn: [DRAVIDIAN], ky: ['kk-ky'], lo: ['th-lo'],
    ml: [DRAVIDIAN], mn: ['mn'], mr: ['hi-mr-ur'], my: ['my'], nb: [NORDIC, 'no-Bokmål'], or: [INDIC], pa: [INDIC],
    sr: [BALKAN], 'sr-Latn': [BALKAN, 'sr_latn'], ta: [DRAVIDIAN], te: [DRAVIDIAN], tg: ['tg'], ur: ['hi-mr-ur'],
    uz: ['uz', 'uz-Latn'],
    ba: ['tt-ba'], da: [NORDIC], de: ['fr-de'], en: ['en-es-it-pt'], es: ['en-es-it-pt'], fr: ['fr-de'], hr: [BALKAN],
    hu: ['hu-fi-et'], it: ['en-es-it-pt'], ja: ['ja'], ko: ['ko'], ku: ['ku', 'ku-Kurmanji'], nl: [NORDIC],
    nn: [NORDIC, 'no-Nynorsk'], pl: ['pl-cs-sk'], pt: ['en-es-it-pt'], ro: ['ro-sq'], ru: ['en-ru-uk'], si: [INDIC],
    sq: ['ro-sq'], sv: [NORDIC], tk: ['tk'], tt: ['tt-ba'], uk: ['en-ru-uk'], 'uz-Cyrl': ['uz'], yue: ['yue'],
    zh: ['zh', 'zh-Hans'], 'zh-Hant': ['zh'],
  };
  /** `{ language, modelId, code }` by the app's code. */
  const TINYASR_LANGUAGES = Object.freeze(Object.fromEntries(Object.entries(TINYASR_ROWS)
    .map(([language, [file, code = language]]) => [language, Object.freeze({ language, modelId: `tinyasr-${file}`, code })])));

  const plainCode = (language) => String(language == null ? '' : language).trim().replaceAll('_', '-').toLowerCase();
  const TINYASR_BY_PLAIN_CODE = new Map(Object.values(TINYASR_LANGUAGES).map((entry) => [plainCode(entry.language), entry]));

  /** The entry of TINYASR_LANGUAGES for a language however it is written, or null. Nothing is guessed, and there is no Auto. */
  function findTinyAsrLanguage(language) {
    return TINYASR_BY_PLAIN_CODE.get(plainCode(language)) || null;
  }

  // --- Which engine takes which language -------------------------------------------------------------------

  const RECOMMENDED = Object.freeze({
    [ENGINE_PARAKEET]: Object.freeze(['en', 'de', 'fr', 'it', 'es', 'pt', 'ru', 'uk', 'pl', 'nl', 'sv', 'da', 'hu', 'hr', 'ro', 'mt']),
    [ENGINE_QWEN3_ASR]: Object.freeze(['zh', 'yue', 'fil']),
    [ENGINE_TINYASR]: Object.freeze([
      'fa', 'ar', 'mk', 'tr', 'hi', 'id', 'ms', 'th', 'vi', 'ja', 'ko', 'el', 'lv', 'lt', 'et', 'sk', 'sl', 'bg', 'cs', 'fi',
      'af', 'am', 'as', 'az', 'be', 'bn', 'bs', 'ckb', 'gu', 'he', 'hy', 'is', 'ka', 'kk', 'km', 'kn', 'ky', 'lo', 'ml', 'mn',
      'mr', 'my', 'nb', 'or', 'pa', 'sr', 'sr-Latn', 'ta', 'te', 'tg', 'ur', 'uz',
    ]),
  });
  // 15 % or more wrong words in the test of the languages.
  const WEAK_LANGUAGES = Object.freeze(['ta', 'ckb', 'am', 'pa', 'ml', 'as', 'or', 'he']);

  // --- Names and order -------------------------------------------------------------------------------------

  const LANGUAGE_NAMES = Object.freeze({
    af: 'Afrikaans', am: 'Amharic', ar: 'Arabic', as: 'Assamese', az: 'Azerbaijani', ba: 'Bashkir', be: 'Belarusian',
    bg: 'Bulgarian', bn: 'Bengali', bs: 'Bosnian', ckb: 'Central Kurdish', cs: 'Czech', da: 'Danish', de: 'German',
    el: 'Greek', en: 'English', es: 'Spanish', et: 'Estonian', fa: 'Persian', fi: 'Finnish', fil: 'Filipino', fr: 'French',
    gu: 'Gujarati', he: 'Hebrew', hi: 'Hindi', hr: 'Croatian', hu: 'Hungarian', hy: 'Armenian', id: 'Indonesian',
    is: 'Icelandic', it: 'Italian', ja: 'Japanese', ka: 'Georgian', kk: 'Kazakh', km: 'Khmer', kn: 'Kannada', ko: 'Korean',
    ku: 'Kurdish', ky: 'Kyrgyz', lo: 'Lao', lt: 'Lithuanian', lv: 'Latvian', mk: 'Macedonian', ml: 'Malayalam',
    mn: 'Mongolian', mr: 'Marathi', ms: 'Malay', mt: 'Maltese', my: 'Burmese', nb: 'Norwegian Bokmål', nl: 'Dutch',
    nn: 'Norwegian Nynorsk', or: 'Odia', pa: 'Punjabi', pl: 'Polish', pt: 'Portuguese', ro: 'Romanian', ru: 'Russian',
    si: 'Sinhala', sk: 'Slovak', sl: 'Slovenian', sq: 'Albanian', sr: 'Serbian', 'sr-Latn': 'Serbian (Latin)',
    sv: 'Swedish', ta: 'Tamil', te: 'Telugu', tg: 'Tajik', th: 'Thai', tk: 'Turkmen', tr: 'Turkish', tt: 'Tatar',
    uk: 'Ukrainian', ur: 'Urdu', uz: 'Uzbek', 'uz-Cyrl': 'Uzbek (Cyrillic)', vi: 'Vietnamese', yue: 'Cantonese',
    zh: 'Chinese', 'zh-Hant': 'Chinese (Traditional)',
  });
  // What people also type into the search of a language list.
  const OTHER_NAMES = Object.freeze({
    fa: ['Farsi'], zh: ['Mandarin'], fil: ['Tagalog'], ckb: ['Sorani'], or: ['Oriya'], my: ['Myanmar'], sr: ['Cyrillic'],
  });

  // The one order of every language list in the app. English comes first, then the other languages of
  // Parakeet v3, the best first: by the word error rate for the FLEURS test set on its maker's model card
  // (nvidia/parakeet-tdt-0.6b-v3, read 2026-12-24). The languages that Parakeet v3 does not transcribe follow
  // by their English name, because no published figure compares them with each other.
  const PARAKEET_ORDER = Object.freeze([
    'en', 'it', 'es', 'pt', 'de', 'fr', 'ru', 'uk', 'pl', 'nl', 'sk', 'cs', 'ro',
    'hr', 'bg', 'fi', 'sv', 'hu', 'et', 'da', 'lt', 'mt', 'el', 'lv', 'sl',
  ]);
  const ALL_OFFERED = new Set(Object.values(RECOMMENDED).flat());
  const LANGUAGE_ORDER = Object.freeze([
    ...PARAKEET_ORDER,
    ...[...ALL_OFFERED].filter((code) => !PARAKEET_ORDER.includes(code))
      .sort((left, right) => LANGUAGE_NAMES[left].localeCompare(LANGUAGE_NAMES[right], 'en')),
  ]);

  /** Language codes in the order of LANGUAGE_ORDER. A code that is missing there comes last. */
  function sortLanguages(codes) {
    return [...LANGUAGE_ORDER.filter((code) => codes.includes(code)), ...codes.filter((code) => !LANGUAGE_ORDER.includes(code))];
  }

  /** A code as the app writes it: small letters, and a script with a capital, as in `sr-Latn`. */
  function normalizeLanguageCode(value) {
    return plainCode(value).replace(/^([a-z]{2,8}-)([a-z])([a-z]{3})$/, (_match, base, first, rest) => `${base}${first.toUpperCase()}${rest}`);
  }

  /** The English name, or '' for a code that this file does not have. */
  const getLanguageName = (code) => (Object.hasOwn(LANGUAGE_NAMES, code) ? LANGUAGE_NAMES[code] : '');
  const getLanguageSearchNames = (code) => [getLanguageName(code), ...(OTHER_NAMES[code] || [])];
  const isWeakLanguage = (code) => WEAK_LANGUAGES.includes(code);

  // --- Models ----------------------------------------------------------------------------------------------

  /** The engine of a model id, or '' when no model of this app has it. */
  function getModelEngine(modelId) {
    if (modelId === PARAKEET_MODEL_ID) return ENGINE_PARAKEET;
    if (QWEN3_ASR_MODELS.includes(modelId)) return ENGINE_QWEN3_ASR;
    return Object.values(TINYASR_LANGUAGES).some((entry) => entry.modelId === modelId) ? ENGINE_TINYASR : '';
  }

  /** "TinyASR Latvian and Lithuanian", by the languages that the app has in the file. */
  function getTinyAsrModelName(modelId) {
    const languages = Object.values(TINYASR_LANGUAGES).filter((entry) => entry.modelId === modelId)
      .map(({ language }) => getLanguageName(language.split('-')[0]).replace(/ (?:Bokmål|Nynorsk)$/, '').replace('Central ', ''));
    return `TinyASR ${new Intl.ListFormat('en', { type: 'conjunction' }).format([...new Set(languages)].sort())}`;
  }

  function getModelName(modelId) {
    const engine = getModelEngine(modelId);
    if (engine === ENGINE_PARAKEET) return 'Parakeet v3';
    if (engine === ENGINE_QWEN3_ASR) return `Qwen3-ASR ${modelId.slice('qwen3-asr-'.length).toUpperCase()}`;
    return engine === ENGINE_TINYASR ? getTinyAsrModelName(modelId) : '';
  }

  /** Whether an engine knows a language at all. Auto-detect is not a language. */
  function engineKnowsLanguage(engine, code) {
    if (engine === ENGINE_PARAKEET) return PARAKEET_SUPPORTED_LANGUAGES.includes(code);
    if (engine === ENGINE_QWEN3_ASR) return QWEN3_ASR_SUPPORTED_LANGUAGES.includes(code);
    return engine === ENGINE_TINYASR && Object.hasOwn(TINYASR_LANGUAGES, code);
  }

  function modelKnowsLanguage(modelId, code) {
    const engine = getModelEngine(modelId);
    return engine === ENGINE_TINYASR ? TINYASR_LANGUAGES[code]?.modelId === modelId : engineKnowsLanguage(engine, code);
  }

  /**
   * The model that takes a language unless a person chose another: `{ engine, modelId }`, or null for a language that this
   * build does not offer. `build` is `{ isStoreBuild, qwenModelId }`: the Microsoft Store build has no Qwen3-ASR, and
   * `qwenModelId` is the size of Qwen3-ASR this person uses.
   */
  function getRecommendedModel(code, { isStoreBuild = false, qwenModelId = QWEN3_ASR_DEFAULT_MODEL_ID } = {}) {
    if (RECOMMENDED[ENGINE_PARAKEET].includes(code)) return { engine: ENGINE_PARAKEET, modelId: PARAKEET_MODEL_ID };
    if (RECOMMENDED[ENGINE_QWEN3_ASR].includes(code) && !isStoreBuild) return { engine: ENGINE_QWEN3_ASR, modelId: qwenModelId };
    const isOffered = RECOMMENDED[ENGINE_TINYASR].includes(code) || RECOMMENDED[ENGINE_QWEN3_ASR].includes(code);
    return isOffered && Object.hasOwn(TINYASR_LANGUAGES, code)
      ? { engine: ENGINE_TINYASR, modelId: TINYASR_LANGUAGES[code].modelId }
      : null;
  }

  /** Every model of this build that knows a language, the recommended one first. */
  function listLanguageModels(code, build = {}) {
    const recommended = getRecommendedModel(code, build);
    if (!recommended) return [];
    const all = [PARAKEET_MODEL_ID, TINYASR_LANGUAGES[code]?.modelId, ...(build.isStoreBuild ? [] : QWEN3_ASR_MODELS)];
    return [recommended.modelId, ...all.filter((modelId) => modelId !== recommended.modelId && modelKnowsLanguage(modelId, code))]
      .map((modelId) => ({ engine: getModelEngine(modelId), modelId, isRecommended: modelId === recommended.modelId }));
  }

  /** Every language that this build offers, in the one order. */
  function listOfferedLanguages(build = {}) {
    return LANGUAGE_ORDER.filter((code) => getRecommendedModel(code, build));
  }

  /** The one reason beside a model, wherever it is offered. */
  function getModelReason(modelId) {
    const engine = getModelEngine(modelId);
    if (engine === ENGINE_PARAKEET) return 'Detects the language automatically for 25 European languages.';
    if (engine === ENGINE_TINYASR) return 'Small download that uses little storage and needs no graphics card.';
    return modelId === QWEN3_ASR_DEFAULT_MODEL_ID
      ? 'Smaller download and uses less memory than Qwen3-ASR 1.7B.'
      : 'More accurate transcripts when this computer has enough memory.';
  }

  return {
    ENGINE_PARAKEET,
    ENGINE_QWEN3_ASR,
    ENGINE_TINYASR,
    PARAKEET_MODEL_ID,
    QWEN3_ASR_MODELS,
    QWEN3_ASR_DEFAULT_MODEL_ID,
    PARAKEET_SUPPORTED_LANGUAGES,
    QWEN3_ASR_SUPPORTED_LANGUAGES,
    TINYASR_LANGUAGES,
    LANGUAGE_ORDER,
    findTinyAsrLanguage,
    getModelReason,
    sortLanguages,
    normalizeLanguageCode,
    getLanguageName,
    getLanguageSearchNames,
    isWeakLanguage,
    getModelEngine,
    getModelName,
    getTinyAsrModelName,
    engineKnowsLanguage,
    modelKnowsLanguage,
    getRecommendedModel,
    listLanguageModels,
    listOfferedLanguages,
  };
}));
