'use strict';

const crypto = require('crypto');

const catalog = require('./transcription-engine-catalog');

// Whisper selections a stored request may still carry (Whisper was removed in
// H-3). They are only validated so an old record can be read and moved to
// Parakeet v3 on Retry; nothing selects or runs them.
const LEGACY_WHISPER_LANGUAGES = Object.freeze(['en', 'es', 'fr', 'de', 'zh', 'ja', 'fa', 'it', 'pa', 'hi', 'ko', 'pt']);
const LEGACY_WHISPER_MODEL_SIZES = Object.freeze(['tiny', 'base', 'small', 'medium', 'large', 'large-v3']);

function isLegacyWhisperSelection(language, modelSize) {
  return LEGACY_WHISPER_LANGUAGES.includes(language) && LEGACY_WHISPER_MODEL_SIZES.includes(modelSize);
}

const CLIENT_AUTHORITY_KEYS = Object.freeze([
  'modelPath',
  'runtimePath',
  'url',
  'downloadUrl',
  'sha256',
  'hash',
  'token',
]);

function normalizeToken(value) {
  return String(value == null ? '' : value).trim().toLowerCase();
}

function present(input, key) {
  return Object.prototype.hasOwnProperty.call(input || {}, key) && input[key] != null && String(input[key]).trim() !== '';
}

function failure(code, message) {
  return { ok: false, code, message };
}

function createAttemptId(generateAttemptId) {
  if (typeof generateAttemptId === 'function') {
    return generateAttemptId();
  }
  return crypto.randomUUID();
}

function rejectClientAuthority(input) {
  for (const key of CLIENT_AUTHORITY_KEYS) {
    if (present(input, key)) {
      return failure('PARAKEET_SELECTION_UNAVAILABLE', 'Transcription requests cannot supply paths, URLs, or hashes.');
    }
  }
  return null;
}

function sameIfPresent(input, key, expected, label) {
  if (!present(input, key)) {
    return null;
  }
  if (String(input[key]).trim() !== expected) {
    return failure('PARAKEET_SELECTION_UNAVAILABLE', `${label} does not match the installed Parakeet revision.`);
  }
  return null;
}

function unsupportedLanguageFailure() {
  return failure(
    'PARAKEET_UNSUPPORTED_LANGUAGE',
    'Parakeet v3 transcribes 25 European languages with automatic detection. This language can no longer be transcribed; existing transcripts stay readable.',
  );
}

function whisperRetiredFailure() {
  return failure(
    'WHISPER_RETIRED',
    'Whisper has been replaced by Parakeet v3 for new transcriptions. Existing Whisper transcripts stay readable.',
  );
}

function isSupportedParakeetLanguage(language) {
  return language === '' || language === 'auto' || catalog.PARAKEET_SUPPORTED_LANGUAGES.includes(language);
}

function resolveParakeetTargetAdapter(input, options) {
  const requestedAdapterId = present(input, 'adapterId')
    ? String(input.adapterId).trim()
    : (present(options, 'adapterId') ? String(options.adapterId).trim() : null);
  const requestedDevice = normalizeToken(input.device || options.device) || null;
  if (requestedAdapterId) {
    const available = catalog.resolveAdaptersForTarget({
      platform: options.platform,
      arch: options.arch,
      osRelease: options.osRelease,
    });
    if (available.length === 0) {
      return catalog.resolveAdapterForTarget({
        platform: options.platform,
        arch: options.arch,
        osRelease: options.osRelease,
      });
    }
    const match = available.find((item) => item.adapterId === requestedAdapterId);
    if (!match) {
      return failure('PARAKEET_SELECTION_UNAVAILABLE', 'Parakeet adapter does not match the installed Parakeet revision.');
    }
    if (requestedDevice && match.device !== requestedDevice) {
      return failure('PARAKEET_SELECTION_UNAVAILABLE', 'Parakeet adapter does not match the requested device.');
    }
    return { ok: true, ...match };
  }
  if (!requestedDevice && present(options, 'defaultParakeetAdapterId')) {
    // The caller proved which adapter is usable (the GPU adapter only when its
    // runtime is set up). It must still be a target for this platform.
    const defaultAdapterId = String(options.defaultParakeetAdapterId).trim();
    const available = catalog.resolveAdaptersForTarget({
      platform: options.platform,
      arch: options.arch,
      osRelease: options.osRelease,
    });
    const match = available.find((item) => item.adapterId === defaultAdapterId);
    if (match) {
      return { ok: true, ...match };
    }
  }
  return catalog.resolveAdapterForTarget({
    platform: options.platform,
    arch: options.arch,
    osRelease: options.osRelease,
    device: requestedDevice,
  });
}

function resolveParakeet(input, options, attemptId) {
  const authority = rejectClientAuthority(input);
  if (authority) {
    return authority;
  }
  const rawLanguage = normalizeToken(input.language);
  if (!isSupportedParakeetLanguage(rawLanguage)) {
    return unsupportedLanguageFailure();
  }
  const target = resolveParakeetTargetAdapter(input, options);
  if (!target.ok) {
    return target;
  }
  const spec = catalog.getAdapterSpec(target.adapterId);
  const mismatches = [
    sameIfPresent(input, 'modelId', spec.modelId, 'Parakeet model'),
    present(input, 'artifactRevision') && catalog.isCompatibleModelRevision(input.artifactRevision, spec.artifactRevision)
      ? null
      : sameIfPresent(input, 'artifactRevision', spec.artifactRevision, 'Parakeet artifact'),
    sameIfPresent(input, 'adapterId', spec.adapterId, 'Parakeet adapter'),
    present(input, 'runtimeLockId') && !catalog.isCompatibleRuntimeLockId(spec.adapterId, input.runtimeLockId, spec.runtimeLockId)
      ? failure('PARAKEET_SELECTION_UNAVAILABLE', 'Parakeet runtime does not match the installed Parakeet revision.')
      : null,
    sameIfPresent(input, 'boundaryPolicy', spec.boundaryPolicy, 'Parakeet boundary policy'),
  ].filter(Boolean);
  if (mismatches.length) {
    return mismatches[0];
  }
  return {
    ok: true,
    legacy: false,
    request: {
      schemaVersion: 1,
      attemptId,
      engine: catalog.ENGINE_PARAKEET,
      modelId: spec.modelId,
      artifactRevision: spec.artifactRevision,
      adapterId: spec.adapterId,
      runtimeLockId: spec.runtimeLockId,
      // Decision T2: preserve the picker's chosen language as a recording label.
      // Parakeet v3 always detects the spoken language itself and never steers on this field.
      language: rawLanguage || 'auto',
      boundaryPolicy: spec.boundaryPolicy,
    },
  };
}

function resolveTranscriptionRequest(input, options = {}) {
  const source = input || {};
  const attemptId = createAttemptId(options.generateAttemptId);
  if (!present(source, 'engine')) {
    // Decision T1 (H-1): new work without an engine is Parakeet v3. Carry over
    // language and any explicit adapter/device selection; ignore Whisper model
    // fields while still rejecting client-controlled authority fields.
    const authority = rejectClientAuthority(source);
    if (authority) {
      return authority;
    }
    const language = normalizeToken(source.language);
    if (!isSupportedParakeetLanguage(language)) {
      return unsupportedLanguageFailure();
    }
    const forwarded = { engine: catalog.ENGINE_PARAKEET, language };
    if (present(source, 'adapterId')) {
      forwarded.adapterId = source.adapterId;
    }
    if (present(source, 'device')) {
      forwarded.device = source.device;
    }
    return resolveParakeet(forwarded, options, attemptId);
  }
  const engine = normalizeToken(source.engine);
  if (engine === catalog.ENGINE_WHISPER) {
    // Whisper was removed in H-3; a request that names it fails closed.
    return whisperRetiredFailure();
  }
  if (engine === catalog.ENGINE_PARAKEET) {
    return resolveParakeet(source, options, attemptId);
  }
  return failure('UNKNOWN_ENGINE', 'Unknown transcription engine.');
}

/**
 * Parakeet request that replaces a stored Whisper (or missing) request when a
 * recording is re-transcribed or a pending job resumes. The stored metadata is
 * not rewritten here; the caller stages the new request for its attempt.
 */
function resolveParakeetReplacementRequest({ language } = {}, options = {}) {
  const normalized = normalizeToken(language);
  if (!isSupportedParakeetLanguage(normalized)) {
    return unsupportedLanguageFailure();
  }
  return resolveParakeet(
    { engine: catalog.ENGINE_PARAKEET, language: normalized },
    options,
    createAttemptId(options.generateAttemptId),
  );
}

function validateStoredRequest(input, options = {}) {
  const source = input || {};
  if (!present(source, 'engine')) {
    const language = normalizeToken(source.language);
    const modelSize = normalizeToken(source.modelSize || source.model);
    if (!isLegacyWhisperSelection(language, modelSize)) {
      return failure('UNSUPPORTED_MODEL', 'Saved Whisper selection is no longer compatible.');
    }
    return {
      ok: true,
      legacy: true,
      request: {
        schemaVersion: 1,
        attemptId: source.attemptId || null,
        engine: catalog.ENGINE_WHISPER,
        language,
        modelSize,
        artifactRevision: source.artifactRevision == null ? null : source.artifactRevision,
      },
    };
  }
  const engine = normalizeToken(source.engine);
  if (engine === catalog.ENGINE_WHISPER) {
    const language = normalizeToken(source.language);
    const modelSize = normalizeToken(source.modelSize || source.model);
    if (!isLegacyWhisperSelection(language, modelSize)) {
      return failure('UNSUPPORTED_MODEL', 'Saved Whisper selection is no longer compatible.');
    }
    return {
      ok: true,
      legacy: false,
      request: {
        schemaVersion: 1,
        attemptId: source.attemptId || null,
        engine: catalog.ENGINE_WHISPER,
        language,
        modelSize,
        artifactRevision: null,
      },
    };
  }
  if (engine !== catalog.ENGINE_PARAKEET) {
    return failure('UNKNOWN_ENGINE', 'Unknown transcription engine.');
  }
  const available = catalog.resolveAdaptersForTarget({
    platform: options.platform,
    arch: options.arch,
    osRelease: options.osRelease,
  });
  if (available.length === 0) {
    const target = catalog.resolveAdapterForTarget({
      platform: options.platform,
      arch: options.arch,
      osRelease: options.osRelease,
    });
    return failure('PARAKEET_SELECTION_UNAVAILABLE', target.message);
  }
  const matchedTarget = available.find((item) => item.adapterId === source.adapterId);
  if (!matchedTarget) {
    return failure('PARAKEET_SELECTION_UNAVAILABLE', 'Exact saved Parakeet adapter or revision is unavailable.');
  }
  if (present(options, 'adapterId') && String(options.adapterId).trim() !== matchedTarget.adapterId) {
    return failure('PARAKEET_SELECTION_UNAVAILABLE', 'Exact saved Parakeet adapter or revision is unavailable.');
  }
  const spec = catalog.getAdapterSpec(matchedTarget.adapterId);
  const storedLanguage = normalizeToken(source.language);
  const languageValid = storedLanguage === 'auto'
    || storedLanguage === 'en'
    || catalog.PARAKEET_SUPPORTED_LANGUAGES.includes(storedLanguage);
  const identityMatches = source.modelId === spec.modelId
    && catalog.isCompatibleModelRevision(source.artifactRevision, spec.artifactRevision)
    && source.adapterId === spec.adapterId
    && catalog.isCompatibleRuntimeLockId(spec.adapterId, source.runtimeLockId, spec.runtimeLockId)
    && source.boundaryPolicy === spec.boundaryPolicy
    && languageValid;
  if (!identityMatches) {
    return failure('PARAKEET_SELECTION_UNAVAILABLE', 'Exact saved Parakeet adapter or revision is unavailable.');
  }
  return {
    ok: true,
    legacy: false,
    request: {
      schemaVersion: 1,
      attemptId: source.attemptId || null,
      engine: catalog.ENGINE_PARAKEET,
      modelId: spec.modelId,
      artifactRevision: spec.artifactRevision,
      adapterId: spec.adapterId,
      runtimeLockId: spec.runtimeLockId,
      language: storedLanguage,
      boundaryPolicy: spec.boundaryPolicy,
    },
  };
}

function evaluateParakeetAdmission(request, status = {}) {
  const source = request || {};
  if (source.engine !== catalog.ENGINE_PARAKEET) {
    return { ok: true };
  }
  if (!status.installed) {
    return failure('PARAKEET_NOT_INSTALLED', 'Set up Parakeet before transcribing.');
  }
  if (status.artifactValid === false) {
    return failure('PARAKEET_ARTIFACT_INVALID', 'Parakeet model files failed integrity checks.');
  }
  if (status.runtimeValid === false) {
    return failure('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime failed integrity checks.');
  }
  const isCpuAdapter = source.adapterId === catalog.ADAPTERS.WINDOWS_CPU
    || source.adapterId === catalog.ADAPTERS.LINUX_CPU;
  const expectedDevice = source.adapterId === catalog.ADAPTERS.MACOS_METAL
    ? 'metal'
    : (isCpuAdapter ? 'cpu' : 'cuda');
  const expectedComputeType = isCpuAdapter
    ? catalog.EXECUTION_PRECISION_INT8
    : (source.adapterId === catalog.ADAPTERS.MACOS_METAL
      ? catalog.EXECUTION_PRECISION_BFLOAT16
      : catalog.EXECUTION_PRECISION);
  if (isCpuAdapter) {
    if (!status.deviceAvailable || status.device !== 'cpu') {
      return failure('PARAKEET_RUNTIME_INVALID', 'Parakeet CPU runtime is unavailable.');
    }
    return { ok: true, device: 'cpu', computeType: expectedComputeType };
  }
  if (!status.deviceAvailable || status.device === 'cpu' || status.device !== expectedDevice) {
    return failure('PARAKEET_GPU_UNAVAILABLE', 'Parakeet requires its GPU runtime. CPU and Whisper are not substituted.');
  }
  return { ok: true, device: expectedDevice, computeType: expectedComputeType };
}

module.exports = {
  evaluateParakeetAdmission,
  isSupportedParakeetLanguage,
  resolveParakeetReplacementRequest,
  resolveTranscriptionRequest,
  validateStoredRequest,
};
