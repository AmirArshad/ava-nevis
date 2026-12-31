'use strict';

// At the start: removes the parts of stopped downloads that this version of the app would never continue, because an
// update pins other files, and those that nobody continued for 30 days.

const { AI_MODEL_CATALOG } = require('../ai-addon-state');
const { cleanUpParts } = require('../ai-addon/download-parts');
const { loadQwen3AsrLock } = require('../main/qwen3-asr-catalog');
const { ADAPTERS, getAdapterSpec } = require('../main/transcription-engine-catalog');
const { LOCK: TINYASR_LOCK } = require('../main/tinyasr-model-files');

/** Every SHA-256 that is written anywhere in `values`. One too many only keeps a part until its age removes it. */
function collectSha256s(values, found = new Set()) {
  for (const value of Object.values(values || {})) {
    if (typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)) found.add(value);
    else if (value && typeof value === 'object') collectSha256s(value, found);
  }
  return found;
}

function listKnownSha256s() {
  return collectSha256s([
    AI_MODEL_CATALOG, loadQwen3AsrLock(), TINYASR_LOCK, ...Object.values(ADAPTERS).map((id) => getAdapterSpec(id).lock),
  ]);
}

const cleanUpDownloadParts = (options) => cleanUpParts({ ...options, knownSha256s: listKnownSha256s() });

module.exports = { cleanUpDownloadParts, listKnownSha256s };
