'use strict';

// Hashes that tie summaries, speaker text and captions to one saved transcript.

const crypto = require('crypto');
const { isCanonicalSpeakerKey, normalizeSpeakerName } = require('../renderer/speaker-label-helpers');

function sha256Text(text) {
  return `sha256:${crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex')}`;
}

/**
 * Hash the text as Python reads it, with every line ending as a line feed, so an
 * imported Windows transcript gives the same hash on both sides.
 */
function hashTranscriptTextLF(text) {
  return sha256Text(String(text || '').replace(/\r\n?/g, '\n'));
}

/**
 * Compute the canonical SHA-256 speaker-names hash matching Python
 * `backend/meetings/speaker_names.py:speaker_names_hash` byte-for-byte.
 */
function computeSpeakerNamesHash(speakerNames) {
  if (!speakerNames || typeof speakerNames !== 'object' || Array.isArray(speakerNames)) {
    return '';
  }
  const normalized = {};
  for (const key of Object.keys(speakerNames).sort()) {
    if (!isCanonicalSpeakerKey(key) || typeof speakerNames[key] !== 'string') {
      continue;
    }
    const clean = normalizeSpeakerName(speakerNames[key]);
    if (clean) {
      normalized[key] = clean;
    }
  }
  const keys = Object.keys(normalized);
  if (keys.length === 0) {
    return '';
  }
  // Python json.dumps(..., sort_keys=True, ensure_ascii=False) uses ', ' and ': '.
  return sha256Text(`{${keys.map((key) => `${JSON.stringify(key)}: ${JSON.stringify(normalized[key])}`).join(', ')}}`);
}

module.exports = { computeSpeakerNamesHash, hashTranscriptTextLF, sha256Text };
