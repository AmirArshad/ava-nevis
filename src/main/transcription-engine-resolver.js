'use strict';

const crypto = require('crypto');

const transcriptionPolicy = require('../transcription-policy');
const catalog = require('./transcription-engine-catalog');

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

function resolveLegacyWhisper(input, attemptId) {
  const language = normalizeToken(input.language) || transcriptionPolicy.DEFAULT_LANGUAGE;
  const modelSize = normalizeToken(input.modelSize || input.model) || transcriptionPolicy.DEFAULT_MODEL_SIZE;
  if (!transcriptionPolicy.isCompatibleLanguage(language)) {
    return failure('UNSUPPORTED_LANGUAGE', 'Choose a supported transcription language.');
  }
  if (!transcriptionPolicy.isCompatibleModelSize(modelSize)) {
    return failure('UNSUPPORTED_MODEL', 'Choose a supported Whisper model.');
  }
  return {
    ok: true,
    legacy: true,
    request: {
      schemaVersion: 1,
      attemptId,
      engine: catalog.ENGINE_WHISPER,
      language,
      modelSize,
      artifactRevision: null,
    },
  };
}

function resolveNewWhisper(input, attemptId) {
  const validation = transcriptionPolicy.validateNewSelection({
    language: input.language,
    modelSize: input.modelSize || input.model,
  });
  if (!validation.ok) {
    return validation;
  }
  return {
    ok: true,
    legacy: false,
    request: {
      schemaVersion: 1,
      attemptId,
      engine: catalog.ENGINE_WHISPER,
      language: validation.language,
      modelSize: validation.modelSize,
      artifactRevision: null,
    },
  };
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
    return failure(
      'PARAKEET_UNSUPPORTED_LANGUAGE',
      'Parakeet v3 supports 25 European languages with automatic detection. Whisper is required for this language.',
    );
  }
  const target = resolveParakeetTargetAdapter(input, options);
  if (!target.ok) {
    return target;
  }
  const spec = catalog.getAdapterSpec(target.adapterId);
  const mismatches = [
    sameIfPresent(input, 'modelId', spec.modelId, 'Parakeet model'),
    sameIfPresent(input, 'artifactRevision', spec.artifactRevision, 'Parakeet artifact'),
    sameIfPresent(input, 'adapterId', spec.adapterId, 'Parakeet adapter'),
    sameIfPresent(input, 'runtimeLockId', spec.runtimeLockId, 'Parakeet runtime'),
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
      language: 'auto',
      boundaryPolicy: spec.boundaryPolicy,
    },
  };
}

function resolveTranscriptionRequest(input, options = {}) {
  const source = input || {};
  const attemptId = createAttemptId(options.generateAttemptId);
  if (!present(source, 'engine')) {
    return resolveLegacyWhisper(source, attemptId);
  }
  const engine = normalizeToken(source.engine);
  if (engine === catalog.ENGINE_WHISPER) {
    return resolveNewWhisper(source, attemptId);
  }
  if (engine === catalog.ENGINE_PARAKEET) {
    return resolveParakeet(source, options, attemptId);
  }
  return failure('UNKNOWN_ENGINE', 'Unknown transcription engine.');
}

function validateStoredRequest(input, options = {}) {
  const source = input || {};
  if (!present(source, 'engine')) {
    const language = normalizeToken(source.language);
    const modelSize = normalizeToken(source.modelSize || source.model);
    if (!transcriptionPolicy.isCompatibleLanguage(language) || !transcriptionPolicy.isCompatibleModelSize(modelSize)) {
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
    if (!transcriptionPolicy.isCompatibleLanguage(language) || !transcriptionPolicy.isCompatibleModelSize(modelSize)) {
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
    && source.artifactRevision === spec.artifactRevision
    && source.adapterId === spec.adapterId
    && source.runtimeLockId === spec.runtimeLockId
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
    : catalog.EXECUTION_PRECISION;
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
  resolveTranscriptionRequest,
  validateStoredRequest,
};
