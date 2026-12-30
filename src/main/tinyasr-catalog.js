'use strict';

// What TinyASR has: its pinned models and, for each language of the app, the model and the code that the model uses.

const { LOCK } = require('./tinyasr-model-files');

const ENGINE_TINYASR = 'tinyasr';
const TINYASR_PRECISION = 'int4';
// The program always searches greedily (native/tinyasr-cli).
const TINYASR_BEAM = 1;
const DETECTOR_ID = 'silero-vad';

const NORDIC = 'nl-sv-no-da-is-af';
const BALKAN = 'bg-sr-hr-bs-sl-mk';
const INDIC = 'gu-bn-pa-si-or-as';
const DRAVIDIAN = 'ta-te-kn-ml';

// App code -> [model file, the model's own code where it is another one]. The rows up to `uz` are the tested ones of
// the phone app (TinyASRLanguage.offered), with the same file and code: Bengali is in two files, and its own one was
// tested. Which language is offered with this engine is not decided here.
const LANGUAGE_ROWS = {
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

const TINYASR_LANGUAGES = Object.freeze(Object.fromEntries(Object.entries(LANGUAGE_ROWS)
  .map(([language, [file, code = language]]) => [language, Object.freeze({ language, modelId: `tinyasr-${file}`, code })])));

const plainCode = (language) => String(language == null ? '' : language).trim().replaceAll('_', '-').toLowerCase();
const BY_PLAIN_CODE = new Map(Object.values(TINYASR_LANGUAGES).map((entry) => [plainCode(entry.language), entry]));

/** `{ language, modelId, code }` for a language as the app writes it, or null. Nothing is guessed, and there is no Auto. */
function findTinyAsrLanguage(language) {
  return BY_PLAIN_CODE.get(plainCode(language)) || null;
}

/** What the phone app stores as the variant of a run: "fa, beam 1". */
function describeTinyAsrVariant({ code }) {
  return `${code}, beam ${TINYASR_BEAM}`;
}

function describeModel({ id, file }) {
  const languages = Object.values(TINYASR_LANGUAGES).filter((entry) => entry.modelId === id).map((entry) => entry.language);
  const names = new Intl.DisplayNames(['en'], { type: 'language' });
  const baseNames = [...new Set(languages.map((language) => names.of(language.split('-')[0])))].sort();
  return Object.freeze({
    id,
    languages: Object.freeze(languages),
    displayName: `TinyASR ${new Intl.ListFormat('en', { type: 'conjunction' }).format(baseNames)}`,
    revision: LOCK.revision,
    files: Object.freeze([file]),
  });
}

// A model that no language uses is not offered: English and Persian together, where Persian has a model of its own.
const MODELS = Object.freeze(LOCK.models.map(describeModel).filter(({ languages }) => languages.length > 0));

/** The detector of speech, which every model needs. It is installed once. */
const DETECTOR = Object.freeze({
  id: DETECTOR_ID, revision: LOCK.revision, files: Object.freeze([LOCK.voiceActivity]),
});
/** What the models share, each in a folder of its own: installed with the first model, removed with the last. */
const SHARED_PARTS = Object.freeze([DETECTOR]);

function getTinyAsrModelSpec(modelId) {
  return MODELS.find((model) => model.id === modelId) || null;
}

module.exports = {
  DETECTOR,
  ENGINE_TINYASR,
  SHARED_PARTS,
  TINYASR_LANGUAGES,
  TINYASR_PRECISION,
  describeTinyAsrVariant,
  findTinyAsrLanguage,
  getTinyAsrModelSpec,
  listTinyAsrModelSpecs: () => MODELS,
};
