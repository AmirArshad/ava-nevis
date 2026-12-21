'use strict';

const {
  redactSensitiveText,
  createLineChunkRedactor,
  SENSITIVE_PROGRESS_KEY_SET,
} = require('../ai-progress-sanitizer');

const SUMMARY_ERROR_CODES = Object.freeze(new Set([
  'SUMMARY_CONTEXT_OVERFLOW',
  'SUMMARY_REQUEST_REJECTED',
  'SUMMARY_SERVER_ERROR',
  'SUMMARY_RUNTIME_REPAIR_REQUIRED',
]));

const SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE = 'This model needs Repair before it can run.';

const SUMMARY_ERROR_INT_KEYS = Object.freeze([
  'promptTokens',
  'contextTokens',
  'httpStatus',
]);
// llama-server's own error type constants. Anything else is dropped: the
// field is server-controlled text and must not reach a log or the UI.
const SUMMARY_SERVER_ERROR_TYPES = Object.freeze(new Set([
  'invalid_request_error',
  'authentication_error',
  'not_found_error',
  'server_error',
  'permission_error',
  'not_supported_error',
  'unavailable_error',
  'exceed_context_size_error',
]));
const SUMMARY_SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SUMMARY_SAFE_RUNTIME_BUILD_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function sanitizeSummaryErrorDetails(rawDetails) {
  if (!rawDetails || typeof rawDetails !== 'object' || Array.isArray(rawDetails)) {
    return null;
  }
  const safe = {};
  for (const key of SUMMARY_ERROR_INT_KEYS) {
    const value = rawDetails[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
      safe[key] = value;
    }
  }
  if (typeof rawDetails.serverErrorType === 'string' && SUMMARY_SERVER_ERROR_TYPES.has(rawDetails.serverErrorType)) {
    safe.serverErrorType = rawDetails.serverErrorType;
  }
  if (typeof rawDetails.modelId === 'string' && SUMMARY_SAFE_MODEL_ID_RE.test(rawDetails.modelId)) {
    safe.modelId = rawDetails.modelId;
  }
  if (typeof rawDetails.runtimeBuild === 'string' && SUMMARY_SAFE_RUNTIME_BUILD_RE.test(rawDetails.runtimeBuild)) {
    safe.runtimeBuild = rawDetails.runtimeBuild;
  }
  return Object.keys(safe).length > 0 ? safe : null;
}

function extractSummaryRuntimeBuild(runtimeArtifact) {
  if (!runtimeArtifact || typeof runtimeArtifact !== 'object') {
    return null;
  }
  if (typeof runtimeArtifact.version === 'string' && SUMMARY_SAFE_RUNTIME_BUILD_RE.test(runtimeArtifact.version)) {
    return runtimeArtifact.version;
  }
  const rawId = typeof runtimeArtifact.id === 'string' ? runtimeArtifact.id : '';
  const buildMatch = /^llama-cpp-(b\d+)-/.exec(rawId);
  if (buildMatch && SUMMARY_SAFE_RUNTIME_BUILD_RE.test(buildMatch[1])) {
    return buildMatch[1];
  }
  if (SUMMARY_SAFE_RUNTIME_BUILD_RE.test(rawId)) {
    return rawId;
  }
  return null;
}

// True when a job must not start until the user runs Repair.
// An earlier runtime that still works is blocked only when Repair is reachable
// for that model. A retired model keeps running on it (its runtime-only Repair
// stays optional), and a device that cannot take the pinned runtime has Repair
// disabled: both keep running on what they have, so nobody is left with neither
// a working model nor a way to fix it.
function isSummaryRuntimeRepairRequired(summaryStatus, libraryModel = null) {
  if (!summaryStatus || typeof summaryStatus !== 'object') {
    return false;
  }
  const runtimeCache = summaryStatus.runtimeCache;
  if (runtimeCache?.installed === true && runtimeCache?.valid === false) {
    return true;
  }
  const outdated = summaryStatus.runtimeOutdated === true || runtimeCache?.runtimeOutdated === true;
  if (!outdated) {
    return false;
  }
  return !(libraryModel && (libraryModel.retired === true || libraryModel.repairAvailable === false));
}

function findSummaryLibraryModel(aiStatus, modelId) {
  if (!modelId) return null;
  return aiStatus?.summaryLibrary?.models?.find((item) => item && item.modelId === modelId) || null;
}

function createSummaryRuntimeRepairError({ modelId = null, runtimeArtifact = null } = {}) {
  const details = sanitizeSummaryErrorDetails({
    ...(modelId ? { modelId } : {}),
    ...(extractSummaryRuntimeBuild(runtimeArtifact) ? { runtimeBuild: extractSummaryRuntimeBuild(runtimeArtifact) } : {}),
  });
  const error = new Error(SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE);
  error.code = 'SUMMARY_RUNTIME_REPAIR_REQUIRED';
  if (details) {
    error.details = details;
  }
  return error;
}

function sanitizeAiProgressMessage(message) {
  return redactSensitiveText(message)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

function summarizeAiBackendError({ errorOutput, userDataDir = '', homeDir = '', genericMessage = '' } = {}) {
  const lines = String(errorOutput || '').trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of [...lines].reverse()) {
    let cleaned = redactSensitiveText(line)
      .replace(/^ERROR:\s*/i, '')
      .trim();
    if (userDataDir) {
      cleaned = cleaned.replaceAll(userDataDir, '<userData>');
    }
    if (homeDir) {
      cleaned = cleaned.replaceAll(homeDir, '<home>');
    }
    cleaned = cleaned.trim();
    if (!cleaned
      || cleaned === genericMessage
      || /RuntimeWarning:.*found in sys\.modules.*prior to execution/.test(cleaned)) {
      continue;
    }
    return cleaned;
  }
  return '';
}

function parseAiBackendProgressLine(line, expectedFeature = null) {
  let parsed;
  try {
    parsed = JSON.parse(String(line || '').trim());
  } catch (error) {
    return null;
  }

  if (!parsed || parsed.type !== 'progress') {
    return null;
  }

  const feature = String(parsed.feature || '').trim();
  if (!feature || (expectedFeature && feature !== expectedFeature)) {
    return null;
  }

  const event = {
    feature,
    phase: String(parsed.phase || 'status').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80),
    message: sanitizeAiProgressMessage(parsed.message),
  };

  if (Number.isFinite(parsed.percent)) {
    event.percent = Math.max(0, Math.min(100, Number(parsed.percent)));
  }
  if (Number.isFinite(parsed.downloadedBytes) && parsed.downloadedBytes >= 0) {
    event.downloadedBytes = Math.floor(parsed.downloadedBytes);
  }
  if (Number.isFinite(parsed.totalBytes) && parsed.totalBytes > 0) {
    event.totalBytes = Math.floor(parsed.totalBytes);
  }
  if (event.totalBytes && event.downloadedBytes > event.totalBytes) {
    event.downloadedBytes = event.totalBytes;
  }
  if (Number.isInteger(parsed.chunkIndex)) {
    event.chunkIndex = parsed.chunkIndex;
  }
  if (Number.isInteger(parsed.chunkTotal)) {
    event.chunkTotal = parsed.chunkTotal;
  }
  if (typeof parsed.status === 'string' && parsed.status.trim()) {
    event.status = parsed.status.trim().slice(0, 80);
  }
  if (feature === 'history-qa' && typeof parsed.draftMarkdown === 'string' && parsed.draftMarkdown) {
    event.draftMarkdown = redactSensitiveText(parsed.draftMarkdown).slice(0, 16000);
  }
  if ((feature === 'summary' || feature === 'history-qa')
    && event.phase === 'error'
    && typeof parsed.errorCode === 'string'
    && SUMMARY_ERROR_CODES.has(parsed.errorCode)) {
    event.errorCode = parsed.errorCode;
    const safeErrorDetails = sanitizeSummaryErrorDetails(parsed.errorDetails);
    if (safeErrorDetails) {
      event.errorDetails = safeErrorDetails;
    }
  }

  for (const key of Object.keys(parsed)) {
    if (SENSITIVE_PROGRESS_KEY_SET.has(key)) {
      delete event[key];
    }
  }

  return event;
}

function splitBufferedLines(output, pendingBuffer = '') {
  const combined = `${pendingBuffer}${output}`;
  const normalized = combined.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n');

  return {
    lines: parts.slice(0, -1),
    remainder: parts.at(-1) || ''
  };
}

function dedupeMessages(messages = []) {
  const seen = new Set();
  const unique = [];

  for (const message of messages) {
    const normalized = String(message || '').trim();

    if (!normalized || seen.has(normalized)) {
      continue;
    }

    seen.add(normalized);
    unique.push(normalized);
  }

  return unique;
}

module.exports = {
  SUMMARY_ERROR_CODES,
  SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE,
  sanitizeSummaryErrorDetails,
  extractSummaryRuntimeBuild,
  SUMMARY_SERVER_ERROR_TYPES,
  isSummaryRuntimeRepairRequired,
  findSummaryLibraryModel,
  createSummaryRuntimeRepairError,
  parseAiBackendProgressLine,
  summarizeAiBackendError,
  redactSensitiveText,
  createLineChunkRedactor,
  splitBufferedLines,
  dedupeMessages,
};
