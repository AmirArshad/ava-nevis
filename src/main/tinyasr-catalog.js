'use strict';

// The pinned models of TinyASR. Which language uses which of them is in src/renderer/language-model-helpers.js.

const { ENGINE_TINYASR, TINYASR_LANGUAGES, findTinyAsrLanguage, getTinyAsrModelName } = require('../renderer/language-model-helpers');
const { LOCK } = require('./tinyasr-model-files');

const TINYASR_PRECISION = 'int4';
// The program always searches greedily (native/tinyasr-cli).
const TINYASR_BEAM = 1;
const DETECTOR_ID = 'silero-vad';

/** What the phone app stores as the variant of a run: "fa, beam 1". */
function describeTinyAsrVariant({ code }) {
  return `${code}, beam ${TINYASR_BEAM}`;
}

function describeModel({ id, file }) {
  const languages = Object.values(TINYASR_LANGUAGES).filter((entry) => entry.modelId === id).map((entry) => entry.language);
  return Object.freeze({
    id,
    languages: Object.freeze(languages),
    displayName: getTinyAsrModelName(id),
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
