'use strict';

// Normalised meeting records, transcription requests and results, and the caption payload check.

const { normalizeTag } = require('../../renderer/tag-helpers');
const { computeSpeakerNamesHash } = require('../transcript-hashes');
const {
  ADAPTERS,
  BOUNDARY_POLICY,
  LEGACY_PARAKEET_MODEL_ID,
  LEGACY_PARAKEET_MODEL_REVISIONS,
  MLX_MODEL_REVISION,
  ONNX_MODEL_REVISION,
  isCompatibleModelRevision,
  PARAKEET_MODEL_ID,
  PARAKEET_SUPPORTED_LANGUAGES,
} = require('../transcription-engine-catalog');
const { QWEN3_ASR_MODELS, QWEN3_ASR_SUPPORTED_LANGUAGES, QWEN3_ASR_BOUNDARY_POLICY, sanitizeContextTerms } = require('../qwen3-asr-catalog');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX40_RE = /^[a-f0-9]{40}$/;
const HEX64_RE = /^[a-f0-9]{64}$/;
const SHA256_RE = /^sha256:[a-f0-9]{64}$/;
const LANGUAGE_RE = /^[a-z]{2,8}$/;
const TOKEN_RE = /^[A-Za-z0-9._-]{1,80}$/;
// Only the form is checked, as in backend/meetings/normalization.py: a transcript of a model or a language that this
// version does not have stays readable.
const TINYASR_MODEL_RE = /^tinyasr(?:-[a-z0-9]{1,8})+$/;
const TINYASR_LANGUAGE_RE = /^(?!auto$)[a-z]{2,8}(?:-[A-Z][a-z]{3})?$/;
const TINYASR_VARIANT_RE = /^[\p{L}\p{N}_-]{2,40}, beam [0-9]{1,2}(?:, [\p{L}\p{N}_ -]{1,40}){0,3}$/u;

const WHISPER_MODEL_SIZES = new Set(['tiny', 'base', 'small', 'medium', 'large', 'large-v3']);
const PARAKEET_MODEL_IDS = new Set([PARAKEET_MODEL_ID, LEGACY_PARAKEET_MODEL_ID]);
const PARAKEET_SUPPORTED_LANGUAGES_SET = new Set(PARAKEET_SUPPORTED_LANGUAGES);
const VALID_TRANSCRIPTION_DEVICES = new Set(['cpu', 'cuda', 'mps']);
const TRANSCRIPTION_DEVICE_ALIASES = Object.freeze({ metal: 'mps' });
// Reading takes any well-formed name, as in subtitle-export-helpers.js and captions.py.
const CAPTION_ENGINE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VALID_TIMING_PRECISIONS = new Set(['segment', 'word']);
const PARAKEET_ADAPTER_REVISIONS = Object.freeze({
  [PARAKEET_MODEL_ID]: Object.freeze({
    [ADAPTERS.WINDOWS_CUDA]: ONNX_MODEL_REVISION,
    [ADAPTERS.WINDOWS_CPU]: ONNX_MODEL_REVISION,
    [ADAPTERS.LINUX_CUDA]: ONNX_MODEL_REVISION,
    [ADAPTERS.LINUX_CPU]: ONNX_MODEL_REVISION,
    [ADAPTERS.MACOS_METAL]: MLX_MODEL_REVISION,
  }),
  [LEGACY_PARAKEET_MODEL_ID]: Object.freeze({
    [ADAPTERS.WINDOWS_CUDA]: LEGACY_PARAKEET_MODEL_REVISIONS[0],
    [ADAPTERS.LINUX_CUDA]: LEGACY_PARAKEET_MODEL_REVISIONS[0],
    [ADAPTERS.MACOS_METAL]: LEGACY_PARAKEET_MODEL_REVISIONS[1],
  }),
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function boundedToken(value, pattern) {
  const text = String(value == null ? '' : value).trim();
  if (
    text.includes('/')
    || text.includes('\\')
    || text.includes('..')
    || text.includes('\n')
    || text.includes('\r')
    || !pattern.test(text)
  ) {
    throw new Error('INVALID_TOKEN');
  }
  return text;
}

function requireSchemaVersion1(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value !== 1) {
    throw new Error('INVALID_SCHEMA_VERSION');
  }
}

function normalizeTranscriptionDevice(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase();
  const mapped = Object.hasOwn(TRANSCRIPTION_DEVICE_ALIASES, raw) ? TRANSCRIPTION_DEVICE_ALIASES[raw] : raw;
  return VALID_TRANSCRIPTION_DEVICES.has(mapped) ? mapped : null;
}

function normalizeTranscriptionComputeType(value) {
  const cleaned = String(value == null ? '' : value).trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, '');
  return cleaned ? cleaned.slice(0, 40) : null;
}

function normalizeQwenMetadata(value, target, isRequest) {
  const invalid = () => { throw new Error(isRequest ? 'INVALID_TRANSCRIPTION_REQUEST' : 'INVALID_TRANSCRIPTION_RESULT'); };
  const modelId = boundedToken(String(value.modelId || (!isRequest && value.transcriptionModelId) || '').toLowerCase(), TOKEN_RE);
  if (!QWEN3_ASR_MODELS.includes(modelId) || (target.language !== 'auto' && !QWEN3_ASR_SUPPORTED_LANGUAGES.includes(target.language))) invalid();
  target.modelId = modelId;
  if (value.variant != null && value.variant !== '') {
    const variant = boundedToken(String(value.variant).toLowerCase(), TOKEN_RE);
    if (modelId !== `qwen3-asr-${variant}`) invalid();
    target.variant = variant;
  }
  for (const [key, pattern] of [['artifactRevision', HEX40_RE], ['runtimeId', TOKEN_RE], ['boundaryPolicy', TOKEN_RE]]) {
    if (isRequest || (value[key] != null && value[key] !== '')) {
      const raw = key === 'artifactRevision' ? String(value[key] || '').toLowerCase() : value[key];
      const token = boundedToken(raw, pattern);
      if (key === 'boundaryPolicy' && token !== QWEN3_ASR_BOUNDARY_POLICY) invalid();
      target[key] = token;
    }
  }
  if (isRequest) {
    if (value.device != null && value.device !== '') {
      const device = boundedToken(String(value.device).toLowerCase(), TOKEN_RE);
      if (!['cpu', 'cuda', 'metal'].includes(device)) invalid();
      target.device = device;
    }
    if (value.contextTerms != null && value.contextTerms !== '') {
      if (typeof value.contextTerms !== 'string') invalid();
      const terms = sanitizeContextTerms(value.contextTerms);
      if (terms) target.contextTerms = terms;
    }
  } else {
    if (value.detectedLanguage != null && value.detectedLanguage !== '') {
      const detected = boundedToken(String(value.detectedLanguage).toLowerCase(), LANGUAGE_RE);
      if (detected !== 'auto') {
        if (!QWEN3_ASR_SUPPORTED_LANGUAGES.includes(detected)) invalid();
        target.detectedLanguage = detected;
      }
    }
    if (value.languageSource != null && value.languageSource !== '') target.languageSource = boundedToken(String(value.languageSource), TOKEN_RE);
  }
  return target;
}

/** TinyASR also has languages in one of their scripts, such as `sr-Latn`. */
function readLanguage(value, engine) {
  return engine === 'tinyasr'
    ? boundedToken(value.language, TINYASR_LANGUAGE_RE)
    : boundedToken(String(value.language == null ? '' : value.language).toLowerCase(), LANGUAGE_RE);
}

function normalizeTinyAsrMetadata(value, target) {
  return Object.assign(target, {
    modelId: boundedToken(value.modelId, TINYASR_MODEL_RE),
    variant: boundedToken(value.variant, TINYASR_VARIANT_RE),
    artifactRevision: boundedToken(value.artifactRevision, HEX40_RE),
  });
}

function normalizeTranscriptionRequest(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isPlainObject(value)) {
    throw new Error('INVALID_TRANSCRIPTION_REQUEST');
  }
  const engine = String(value.engine == null ? '' : value.engine).trim().toLowerCase();
  if (!engine) {
    return null;
  }
  if (!['whisper', 'parakeet', 'qwen3-asr', 'tinyasr'].includes(engine)) {
    throw new Error('UNKNOWN_ENGINE');
  }
  requireSchemaVersion1(value.schemaVersion);
  const attemptId = boundedToken(String(value.attemptId == null ? '' : value.attemptId).toLowerCase(), UUID_RE);
  const language = readLanguage(value, engine);
  const request = {
    schemaVersion: 1,
    attemptId,
    engine,
    language,
    artifactRevision: null,
  };
  if (engine === 'whisper') {
    const modelSize = boundedToken(
      String((value.modelSize || value.model) == null ? '' : (value.modelSize || value.model)).toLowerCase(),
      TOKEN_RE,
    );
    if (!WHISPER_MODEL_SIZES.has(modelSize)) {
      throw new Error('INVALID_TRANSCRIPTION_REQUEST');
    }
    if (value.artifactRevision !== null && value.artifactRevision !== undefined && value.artifactRevision !== '') {
      throw new Error('INVALID_TRANSCRIPTION_REQUEST');
    }
    request.modelSize = modelSize;
    return request;
  }

  if (engine === 'qwen3-asr') return normalizeQwenMetadata(value, request, true);
  if (engine === 'tinyasr') return normalizeTinyAsrMetadata(value, request);

  const modelId = boundedToken(value.modelId, TOKEN_RE);
  const adapterId = boundedToken(value.adapterId, TOKEN_RE);
  const revision = boundedToken(String(value.artifactRevision == null ? '' : value.artifactRevision).toLowerCase(), HEX40_RE);
  const runtimeLockId = boundedToken(String(value.runtimeLockId == null ? '' : value.runtimeLockId).toLowerCase(), HEX64_RE);
  const boundary = boundedToken(value.boundaryPolicy, TOKEN_RE);
  const validRevisions = Object.hasOwn(PARAKEET_ADAPTER_REVISIONS, modelId) ? PARAKEET_ADAPTER_REVISIONS[modelId] : null;
  const validLanguage = modelId === LEGACY_PARAKEET_MODEL_ID
    ? language === 'en'
    : (language === 'auto' || PARAKEET_SUPPORTED_LANGUAGES_SET.has(language));
  if (
    !validLanguage
    || !PARAKEET_MODEL_IDS.has(modelId)
    || !validRevisions
    || !Object.hasOwn(validRevisions, adapterId)
    || !isCompatibleModelRevision(revision, validRevisions[adapterId])
    || boundary !== BOUNDARY_POLICY
  ) {
    throw new Error('INVALID_TRANSCRIPTION_REQUEST');
  }
  request.modelId = modelId;
  request.artifactRevision = revision;
  request.adapterId = adapterId;
  request.runtimeLockId = runtimeLockId;
  request.boundaryPolicy = boundary;
  return request;
}

/**
 * `languageDoubt` says that the transcript may be in another language than the chosen one, `partlyReadable` that a part
 * of the recording could not be read for it. Anything but true is none. `unreadableSeconds` is how much that was, and is
 * there only beside `partlyReadable` and only when it is known.
 */
function normalizeTranscriptionResult(value) {
  const result = normalizeEngineResult(value);
  for (const field of ['languageDoubt', 'partlyReadable']) {
    if (result && result.engine !== 'unknown' && value[field] === true) result[field] = true;
  }
  if (result?.partlyReadable && Number.isFinite(value.unreadableSeconds) && value.unreadableSeconds > 0) {
    result.unreadableSeconds = value.unreadableSeconds;
  }
  return result;
}

function normalizeEngineResult(value) {
  if (value === null || value === undefined) {
    return null;
  }
  if (!isPlainObject(value)) {
    throw new Error('INVALID_TRANSCRIPTION_RESULT');
  }
  const engine = String(value.engine == null ? '' : value.engine).trim().toLowerCase();
  if (!['whisper', 'parakeet', 'qwen3-asr', 'tinyasr', 'unknown'].includes(engine)) {
    throw new Error(engine ? 'UNKNOWN_ENGINE' : 'INVALID_TRANSCRIPTION_RESULT');
  }
  requireSchemaVersion1(value.schemaVersion);
  if (engine === 'unknown') {
    return {
      schemaVersion: 1,
      engine: 'unknown',
      artifactRevision: null,
    };
  }
  const resultAttempt = boundedToken(String(value.attemptId == null ? '' : value.attemptId).toLowerCase(), UUID_RE);
  const language = readLanguage(value, engine);
  const device = normalizeTranscriptionDevice(value.device);
  const computeType = normalizeTranscriptionComputeType(value.computeType || value.compute_type);
  if (!device || !computeType) {
    throw new Error('INVALID_TRANSCRIPTION_RESULT');
  }
  let transcriptHash = value.transcriptHash;
  if (transcriptHash !== null && transcriptHash !== undefined && transcriptHash !== '') {
    const normalizedHash = String(transcriptHash).trim().toLowerCase();
    if (!SHA256_RE.test(normalizedHash)) {
      throw new Error('INVALID_TRANSCRIPTION_RESULT');
    }
    transcriptHash = normalizedHash;
  } else {
    transcriptHash = null;
  }
  const result = {
    schemaVersion: 1,
    attemptId: resultAttempt,
    engine,
    language,
    device,
    computeType,
    artifactRevision: null,
    transcriptHash,
  };
  if (engine === 'whisper') {
    const modelSize = boundedToken(
      String((value.modelSize || value.modelId) == null ? '' : (value.modelSize || value.modelId)).toLowerCase(),
      TOKEN_RE,
    );
    if (!WHISPER_MODEL_SIZES.has(modelSize)) {
      throw new Error('INVALID_TRANSCRIPTION_RESULT');
    }
    if (value.artifactRevision !== null && value.artifactRevision !== undefined && value.artifactRevision !== '') {
      throw new Error('INVALID_TRANSCRIPTION_RESULT');
    }
    result.modelSize = modelSize;
    return result;
  }

  if (engine === 'qwen3-asr') return normalizeQwenMetadata(value, result, false);
  if (engine === 'tinyasr') return normalizeTinyAsrMetadata(value, result);

  const modelId = boundedToken(value.modelId, TOKEN_RE);
  const adapterId = boundedToken(value.adapterId, TOKEN_RE);
  const revision = boundedToken(String(value.artifactRevision == null ? '' : value.artifactRevision).toLowerCase(), HEX40_RE);
  const runtimeLockId = boundedToken(String(value.runtimeLockId == null ? '' : value.runtimeLockId).toLowerCase(), HEX64_RE);
  const boundary = boundedToken(value.boundaryPolicy, TOKEN_RE);
  const validRevisions = Object.hasOwn(PARAKEET_ADAPTER_REVISIONS, modelId) ? PARAKEET_ADAPTER_REVISIONS[modelId] : null;
  const validLanguage = modelId === LEGACY_PARAKEET_MODEL_ID
    ? language === 'en'
    : (language === 'auto' || PARAKEET_SUPPORTED_LANGUAGES_SET.has(language));
  if (
    !validLanguage
    || !PARAKEET_MODEL_IDS.has(modelId)
    || !validRevisions
    || !Object.hasOwn(validRevisions, adapterId)
    || !isCompatibleModelRevision(revision, validRevisions[adapterId])
    || boundary !== BOUNDARY_POLICY
  ) {
    throw new Error('INVALID_TRANSCRIPTION_RESULT');
  }
  let detectedLanguage = value.detectedLanguage;
  if (detectedLanguage !== null && detectedLanguage !== undefined && detectedLanguage !== '') {
    detectedLanguage = boundedToken(String(detectedLanguage).toLowerCase(), LANGUAGE_RE);
    if (detectedLanguage === 'auto') {
      detectedLanguage = null;
    } else if (!PARAKEET_SUPPORTED_LANGUAGES_SET.has(detectedLanguage)) {
      throw new Error('INVALID_TRANSCRIPTION_RESULT');
    }
  } else {
    detectedLanguage = null;
  }
  let languageSource = value.languageSource;
  if (languageSource !== null && languageSource !== undefined && languageSource !== '') {
    languageSource = boundedToken(String(languageSource), TOKEN_RE);
  } else {
    languageSource = null;
  }

  result.modelId = modelId;
  result.artifactRevision = revision;
  result.adapterId = adapterId;
  result.runtimeLockId = runtimeLockId;
  result.boundaryPolicy = boundary;
  if (detectedLanguage !== null) {
    result.detectedLanguage = detectedLanguage;
  }
  if (languageSource !== null) {
    result.languageSource = languageSource;
  }
  return result;
}

function publicTranscriptionProvenance(meeting, { stripInlineTranscript = false } = {}) {
  const cleaned = { ...meeting };
  if (stripInlineTranscript) {
    delete cleaned.transcript;
  }
  cleaned.tag = normalizeTag(meeting.tag);
  const ai = isPlainObject(meeting.ai) ? meeting.ai : {};
  const diarization = isPlainObject(ai.diarization) ? ai.diarization : {};
  cleaned.speakerNamesHash = computeSpeakerNamesHash(diarization.speakerNames);

  let normalizedRequest = null;
  delete cleaned.transcriptionRequestUnreadable;
  try {
    normalizedRequest = normalizeTranscriptionRequest(meeting.transcriptionRequest);
  } catch (_err) {
    // Not the same as none: another version of the app saved it, and nothing may take its place by itself.
    cleaned.transcriptionRequestUnreadable = true;
  }
  if (normalizedRequest === null) {
    delete cleaned.transcriptionRequest;
  } else {
    cleaned.transcriptionRequest = normalizedRequest;
  }

  let normalizedResult = null;
  try {
    normalizedResult = normalizeTranscriptionResult(meeting.transcriptionResult);
  } catch (_err) {
    normalizedResult = null;
  }
  if (normalizedResult === null) {
    delete cleaned.transcriptionResult;
  } else {
    cleaned.transcriptionResult = normalizedResult;
  }

  return cleaned;
}

function validateCaptionsPayloadStructure(payload) {
  if (!isPlainObject(payload)) {
    return false;
  }
  if (typeof payload.schemaVersion !== 'number' || !Number.isInteger(payload.schemaVersion) || payload.schemaVersion !== 1) {
    return false;
  }
  if (typeof payload.sourceTranscriptHash !== 'string' || !SHA256_RE.test(payload.sourceTranscriptHash)) {
    return false;
  }
  if (typeof payload.engine !== 'string' || !CAPTION_ENGINE_NAME_RE.test(payload.engine)) {
    return false;
  }
  if (typeof payload.timingPrecision !== 'string' || !VALID_TIMING_PRECISIONS.has(payload.timingPrecision)) {
    return false;
  }
  if (!Array.isArray(payload.cues)) {
    return false;
  }
  let prevEndMs = 0;
  for (let i = 0; i < payload.cues.length; i += 1) {
    const cue = payload.cues[i];
    if (!isPlainObject(cue)) {
      return false;
    }
    const { startMs, endMs, text, speaker } = cue;
    if (
      typeof startMs !== 'number'
      || !Number.isInteger(startMs)
      || typeof endMs !== 'number'
      || !Number.isInteger(endMs)
    ) {
      return false;
    }
    if (startMs < 0 || endMs <= startMs || startMs < prevEndMs) {
      return false;
    }
    if (typeof text !== 'string' || !text.trim()) {
      return false;
    }
    if (Object.hasOwn(cue, 'speaker') && speaker !== null && speaker !== undefined) {
      if (typeof speaker !== 'string' || !speaker.trim()) {
        return false;
      }
    }
    prevEndMs = endMs;
  }
  return true;
}

function cloneMeetingRecord(meeting) {
  if (typeof structuredClone === 'function') {
    return structuredClone(meeting);
  }
  return JSON.parse(JSON.stringify(meeting));
}

module.exports = {
  isPlainObject,
  publicTranscriptionProvenance,
  validateCaptionsPayloadStructure,
  cloneMeetingRecord,
};
