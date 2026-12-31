'use strict';

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');

const { AI_MODEL_CATALOG, getAiAddonPaths } = require('../ai-addon-state');
const { redactSensitiveText } = require('../ai-progress-sanitizer');
const { formatBytesRoundedUp } = require('../renderer/formatters');
const {
  withoutHuggingFaceEnv,
  buildClearedHuggingFaceTokenEnv,
} = require('../main-process/transcription-runtime-helpers');
const { SOURCE_UNREACHABLE, createTimeoutError, isUnreachableCause } = require('./download-request-failure');
const {
  createTransferSpeedTracker,
  forceKillChildProcess,
  isAiAddonCancelError,
  onAiAddonCancel,
  throwIfAiAddonCanceled,
} = require('./progress-events');

// Local copy avoids a download-helpers ↔ manifest-store require cycle.
function bindFsMethod(fsModule, methodName) {
  const method = fsModule && fsModule[methodName];
  return typeof method === 'function' ? method.bind(fsModule) : undefined;
}

const DOWNLOAD_TIMEOUT_MS = 300000;

const DOWNLOAD_PROGRESS_INTERVAL_MS = 250;

const MAX_DOWNLOAD_REDIRECTS = 5;

const LATE_DOWNLOAD_ABORT_CODES = new Set(['ECONNABORTED', 'ECONNRESET']);
const GITHUB_RELEASE_ASSET_PATH = /^\/repos\/[\w.-]+\/[\w.-]+\/releases\/assets\/[1-9]\d*$/;

// Explicit redirect/CDN hosts for JS downloadFile fallbacks. HF summary models
// normally use bundled Python huggingface_hub/hf_xet (bypassing this list) and
// remain SHA-256 pinned. When HF/Xet rotates CDN subdomains, add the new host
// here — do not reintroduce *.hf.co / *.huggingface.co wildcards.
const DOWNLOAD_REDIRECT_HOSTS = new Set([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'files.pythonhosted.org',
  'cdn-lfs.hf.co',
  'us.aws.cdn.hf.co',
  'cdn-lfs-us-1.hf.co',
  'cdn-lfs-eu-1.hf.co',
  'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.huggingface.co',
  'cdn-lfs-eu-1.huggingface.co',
  'cas-bridge.xethub.hf.co',
  'cas-server.xethub.hf.co',
  'cas-server.xethub.huggingface.co',
  'cas-bridge.xethub.huggingface.co',
  'transfer.xethub.hf.co',
  'transfer.xethub.huggingface.co',
]);

function collectConfiguredDownloadHosts(value, hosts = new Set(), keyHint = null) {
  if (!value) {
    return hosts;
  }

  // Only collect from download-related keys. licenseUrl / releaseUrl / docs links must
  // not silently expand the download allowlist when a future catalog edit adds a new host.
  const DOWNLOAD_HOST_KEYS = new Set([
    'downloadurl',
    'url',
    'indexurl',
    'extraindexurls',
  ]);

  if (typeof value === 'string') {
    if (keyHint && DOWNLOAD_HOST_KEYS.has(keyHint) && value.startsWith('https://')) {
      try {
        hosts.add(new URL(value).hostname.toLowerCase());
      } catch (error) {
        // Validation below reports malformed configured URLs at their call sites.
      }
    }
    return hosts;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectConfiguredDownloadHosts(item, hosts, keyHint);
    }
    return hosts;
  }

  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      collectConfiguredDownloadHosts(item, hosts, String(key || '').toLowerCase());
    }
  }

  return hosts;
}

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  ...collectConfiguredDownloadHosts(AI_MODEL_CATALOG),
  ...DOWNLOAD_REDIRECT_HOSTS,
]);

function isAllowedDownloadUrl(url) {
  try {
    const parsedUrl = new URL(String(url || ''));
    if (parsedUrl.username || parsedUrl.password) {
      return false;
    }
    if (parsedUrl.hostname === 'api.github.com' && (!GITHUB_RELEASE_ASSET_PATH.test(parsedUrl.pathname) || parsedUrl.search || parsedUrl.hash)) {
      return false;
    }
    return parsedUrl.protocol === 'https:' && isAllowedDownloadHost(parsedUrl.hostname);
  } catch (error) {
    return false;
  }
}

function isAllowedDownloadHost(hostname) {
  const normalizedHostname = String(hostname || '').toLowerCase();
  // Explicit allowlist only (catalog hosts + known HF/Xet/GitHub redirect hosts).
  // Do not wildcard *.hf.co — pin mistakes should not expand blast radius.
  return ALLOWED_DOWNLOAD_HOSTS.has(normalizedHostname);
}

function getDownloadHost(url) {
  try {
    return new URL(String(url || '')).hostname.toLowerCase();
  } catch (error) {
    return 'unknown';
  }
}

function isHuggingFaceSummaryArtifact(artifact) {
  return Boolean(artifact && artifact.source && artifact.source.provider === 'huggingface' && artifact.source.repo && artifact.source.revision && artifact.source.fileName);
}

function buildPythonEnvForBackend({ backendPath, extra = {} } = {}) {
  const separator = process.platform === 'win32' ? ';' : ':';
  const existingPythonPath = process.env.PYTHONPATH || '';
  const packaged = process.env.AVANEVIS_PACKAGED === '1';
  const pythonPathParts = [backendPath, packaged ? '' : existingPythonPath].filter(Boolean);
  const env = {
    ...withoutHuggingFaceEnv(process.env),
    ...buildClearedHuggingFaceTokenEnv(extra),
    // Match the shared Python runtime: avoid hf-xet's independent trust store.
    HF_HUB_DISABLE_XET: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONPATH: pythonPathParts.join(separator),
  };
  if (packaged) {
    delete env.PYTHONHOME;
    delete env.PYTHONUSERBASE;
    env.PYTHONNOUSERSITE = '1';
    env.PYTHONDONTWRITEBYTECODE = '1';
  }
  return env;
}

async function downloadHuggingFaceSummaryArtifact({ artifact, destinationPath, expectedSizeBytes, userDataDir, pythonExe, backendPath, onProgress, cancelSignal, fsModule = fs }) {
  const spawnProcess = fsModule.__spawn || spawn;
  if (!isHuggingFaceSummaryArtifact(artifact)) {
    throw new Error('Summary model artifact is not a pinned Hugging Face source.');
  }
  if (!pythonExe || !backendPath) {
    throw new Error('Bundled Python is not available for Hugging Face summary model downloads.');
  }

  throwIfAiAddonCanceled(cancelSignal, 'Summaries & Chat setup was cancelled.');
  const source = artifact.source;
  const cacheRoot = path.join(getAiAddonPaths(userDataDir).rootDir, 'huggingface-cache');
  const destinationRoot = path.dirname(path.resolve(destinationPath));
  const args = [
    '-m', 'summaries.hf_model_downloader',
    '--repo', source.repo,
    '--revision', source.revision,
    '--filename', source.repoPath || source.fileName,
    '--destination', destinationPath,
    '--destination-root', destinationRoot,
    '--expected-size', String(expectedSizeBytes || source.sizeBytes || 0),
    '--expected-sha256', artifact.sha256,
    '--cache-root', cacheRoot,
  ];

  await new Promise((resolve, reject) => {
    let settled = false;
    let cancelError = null;
    let cancelFallbackTimer = null;
    let stdoutBuffer = '';
    let stderrOutput = '';
    const child = spawnProcess(pythonExe, args, {
      cwd: backendPath,
      windowsHide: true,
      env: buildPythonEnvForBackend({
        backendPath,
        extra: {
          HF_HUB_DISABLE_IMPLICIT_TOKEN: '1',
          HF_HUB_DISABLE_TELEMETRY: '1',
          DO_NOT_TRACK: '1',
          HF_HUB_DISABLE_PROGRESS_BARS: '1',
        },
      }),
    });
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    const cleanupCancel = onAiAddonCancel(cancelSignal, (abortError) => {
      if (settled || cancelError) {
        return;
      }
      cancelError = abortError;
      forceKillChildProcess(child);
      cleanupCancel?.();
      cancelFallbackTimer = setTimeout(() => {
        finish(reject, cancelError);
      }, 5000);
      cancelFallbackTimer.unref?.();
    });
    const finish = (callback, value) => {
      if (settled) {
        return;
      }
      settled = true;
      if (cancelFallbackTimer) {
        clearTimeout(cancelFallbackTimer);
      }
      cleanupCancel?.();
      callback(value);
    };
    let helperErrorCode = null;
    let helperErrorMessage = null;
    const handleStdoutLine = (line) => {
      if (!line.trim() || settled || cancelError || (cancelSignal && cancelSignal.aborted)) {
        return;
      }
      try {
        const event = JSON.parse(line);
        if (event.type === 'error') {
          if (typeof event.code === 'string' && event.code) {
            helperErrorCode = event.code;
          }
          if (typeof event.message === 'string' && event.message) {
            helperErrorMessage = event.message;
          }
          return;
        }
        if (event.type === 'progress' && typeof onProgress === 'function') {
          onProgress({
            downloaded: event.downloadedBytes,
            total: event.totalBytes || expectedSizeBytes,
            percent: event.percent,
            ...(Number.isFinite(event.speedBytesPerSec) && event.speedBytesPerSec >= 0
              ? { speedBytesPerSec: Math.round(event.speedBytesPerSec) }
              : {}),
            ...(Number.isFinite(event.etaSeconds) && event.etaSeconds >= 0
              ? { etaSeconds: Math.round(event.etaSeconds) }
              : {}),
            phase: event.phase,
            message: event.message,
          });
        }
      } catch (error) {
        // Ignore non-JSON helper output; stderr is summarized on failure.
      }
    };
    child.stdout.on('data', (data) => {
      stdoutBuffer += data.toString();
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      for (const line of lines) {
        handleStdoutLine(line);
      }
    });
    child.stderr.on('data', (data) => { stderrOutput += data.toString(); });
    child.on('error', (error) => finish(reject, cancelError || error));
    child.on('close', (code) => {
      if (stdoutBuffer && !cancelError) {
        handleStdoutLine(stdoutBuffer);
      }
      if (cancelError) {
        // SIGTERM/SIGKILL bypass the Python downloader's finally block. Wait
        // for the child to close before removing its private staging directory.
        // A timed-out operation may already have been retried at this path.
        if (!settled) {
          try {
            bindFsMethod(fsModule, 'rmSync')?.(`${destinationPath}.hf-download`, { recursive: true, force: true });
          } catch (error) {
            // Cancellation must still settle if cleanup fails.
          }
        }
        finish(reject, cancelError);
        return;
      }
      if (code === 0) {
        finish(resolve);
        return;
      }
      const stderrLines = stderrOutput.trim().split(/\r?\n/).filter(Boolean);
      const reason = helperErrorMessage
        || stderrLines[stderrLines.length - 1]
        || `Hugging Face downloader exited with code ${code}.`;
      // The helper's message is plain copy for the user. Its ERROR line names the real failure, so
      // keep that on `cause` and in the log, as createDownloadError does for Node downloads.
      const rawReason = redactSensitiveText(
        (stderrLines.filter((line) => /^ERROR:/i.test(line)).pop() || '').replace(/^ERROR:\s*/i, ''),
      );
      const error = new Error(
        reason.replace(/^ERROR:\s*/i, ''),
        helperErrorMessage && rawReason ? { cause: new Error(rawReason) } : undefined,
      );
      if (error.cause) {
        console.warn('Hugging Face model download failed:', rawReason);
      }
      if (helperErrorCode) {
        error.code = helperErrorCode;
      }
      finish(reject, error);
    });
  });

  const existsSync = bindFsMethod(fsModule, 'existsSync');
  if (!existsSync || !existsSync(destinationPath)) {
    throw new Error('Hugging Face summary model download did not produce the expected artifact.');
  }
}

function checkFreeDiskSpace({ targetPath, requiredBytes, fsModule = fs } = {}) {
  const required = Math.max(0, Math.ceil(Number(requiredBytes) || 0));
  if (required <= 0) {
    return { ok: true, checked: false, requiredBytes: 0, availableBytes: null, shortfallBytes: 0, shortfallText: null };
  }
  const statfsSync = bindFsMethod(fsModule, 'statfsSync');
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  if (!statfsSync || !targetPath) {
    return { ok: true, checked: false, requiredBytes: required, availableBytes: null, shortfallBytes: 0, shortfallText: null };
  }
  let existing = path.resolve(String(targetPath));
  try {
    if (existsSync) {
      while (!existsSync(existing)) {
        const parent = path.dirname(existing);
        if (parent === existing) {
          return { ok: true, checked: false, requiredBytes: required, availableBytes: null, shortfallBytes: 0, shortfallText: null };
        }
        existing = parent;
      }
    }
    const volume = statfsSync(existing);
    if (!volume || typeof volume !== 'object') {
      return { ok: true, checked: false, requiredBytes: required, availableBytes: null, shortfallBytes: 0, shortfallText: null };
    }
    const bsize = Number(volume.bsize);
    const hasBlocks = volume.bavail != null || volume.bfree != null;
    const blocks = volume.bavail != null ? Number(volume.bavail) : Number(volume.bfree);
    if (!Number.isFinite(bsize) || bsize <= 0 || !hasBlocks || !Number.isFinite(blocks) || blocks < 0) {
      return { ok: true, checked: false, requiredBytes: required, availableBytes: null, shortfallBytes: 0, shortfallText: null };
    }
    const availableBytes = blocks * bsize;
    if (!Number.isFinite(availableBytes) || availableBytes < 0) {
      return { ok: true, checked: false, requiredBytes: required, availableBytes: null, shortfallBytes: 0, shortfallText: null };
    }
    if (availableBytes < required) {
      const shortfallBytes = Math.ceil(required - availableBytes);
      return {
        ok: false,
        checked: true,
        requiredBytes: required,
        availableBytes,
        shortfallBytes,
        shortfallText: formatBytesRoundedUp(shortfallBytes),
      };
    }
    return {
      ok: true,
      checked: true,
      requiredBytes: required,
      availableBytes,
      shortfallBytes: 0,
      shortfallText: null,
    };
  } catch (_error) {
    // Gracefully handle unsupported/permission errors (e.g. ENOSYS/EPERM/ENOTSUP) without crashing.
    return { ok: true, checked: false, requiredBytes: required, availableBytes: null, shortfallBytes: 0, shortfallText: null };
  }
}

function assertEnoughDiskSpace({
  targetPath,
  requiredBytes,
  label = 'this download',
  code = 'INSUFFICIENT_DISK_SPACE',
  fsModule = fs,
} = {}) {
  const check = checkFreeDiskSpace({ targetPath, requiredBytes, fsModule });
  if (!check.ok) {
    const error = new Error(`Not enough free disk space for ${label}. Free ${check.shortfallText} and retry.`);
    error.code = code;
    error.requiredBytes = check.requiredBytes;
    error.availableBytes = check.availableBytes;
    error.shortfallBytes = check.shortfallBytes;
    throw error;
  }
  return check;
}

function getDownloadMetaPath(destinationPath) {
  return destinationPath ? `${destinationPath}.meta.json` : null;
}

function sanitizeResumeUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    return `${parsed.origin}${parsed.pathname}`;
  } catch (_error) {
    return '';
  }
}

function parseContentRangeHeader(headerValue) {
  if (typeof headerValue !== 'string') {
    return null;
  }
  const trimmed = headerValue.trim();
  const unsatisfiedMatch = /^bytes\s+\*\/(\d+)$/i.exec(trimmed);
  if (unsatisfiedMatch) {
    return {
      start: null,
      end: null,
      total: Number(unsatisfiedMatch[1]),
      unsatisfied: true,
    };
  }
  const rangeMatch = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(trimmed);
  if (!rangeMatch) {
    return null;
  }
  const start = Number(rangeMatch[1]);
  const end = Number(rangeMatch[2]);
  const total = rangeMatch[3] === '*' ? null : Number(rangeMatch[3]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return null;
  }
  if (total !== null && (!Number.isFinite(total) || end >= total)) {
    return null;
  }
  return { start, end, total, unsatisfied: false };
}

function isStrongEtag(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  return Boolean(trimmed) && !/^W\//i.test(trimmed);
}

function isSymlinkPath(filePath, fsModule = fs) {
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  if (!filePath || !lstatSync) {
    return false;
  }
  try {
    const stat = lstatSync(filePath);
    return Boolean(stat && typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink());
  } catch (_error) {
    return false;
  }
}

function unlinkIfSymlink(filePath, fsModule = fs) {
  if (!isSymlinkPath(filePath, fsModule)) {
    return;
  }
  const unlinkSync = bindFsMethod(fsModule, 'unlinkSync');
  if (!unlinkSync) {
    return;
  }
  try {
    unlinkSync(filePath);
  } catch (_error) {
    // Best-effort symlink removal before write.
  }
}

function readResumeMetadata(destinationPath, expectedSanitizedUrl, expectedSizeBytes, fsModule = fs) {
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const statSync = bindFsMethod(fsModule, 'statSync');
  const readFileSync = bindFsMethod(fsModule, 'readFileSync');
  const metaPath = getDownloadMetaPath(destinationPath);
  if (!destinationPath || !metaPath || !existsSync || (!lstatSync && !statSync) || !readFileSync) {
    return null;
  }
  try {
    if (!existsSync(destinationPath) || !existsSync(metaPath)) {
      return null;
    }
    if (isSymlinkPath(destinationPath, fsModule) || isSymlinkPath(metaPath, fsModule)) {
      return null;
    }
    const stat = (lstatSync || statSync)(destinationPath);
    if (!stat || (typeof stat.isFile === 'function' && !stat.isFile()) || !(stat.size > 0)) {
      return null;
    }
    if (expectedSizeBytes && stat.size > expectedSizeBytes * 1.1) {
      return null;
    }
    const rawMeta = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (!rawMeta || typeof rawMeta !== 'object') {
      return null;
    }
    const etag = isStrongEtag(rawMeta.etag) ? rawMeta.etag.trim() : null;
    const lastModified = typeof rawMeta.lastModified === 'string' && rawMeta.lastModified.trim() ? rawMeta.lastModified.trim() : null;
    // Never blindly resume without a strong validator (strong ETag or Last-Modified).
    if (!etag && !lastModified) {
      return null;
    }
    // A sidecar without a recorded source URL cannot prove the partial came
    // from this artifact, so it is never resumed.
    if (expectedSanitizedUrl && rawMeta.url !== expectedSanitizedUrl) {
      return null;
    }
    return {
      existingSize: stat.size,
      etag,
      lastModified,
      totalBytes: Number.isFinite(Number(rawMeta.totalBytes)) && Number(rawMeta.totalBytes) > 0
        ? Math.floor(Number(rawMeta.totalBytes))
        : 0,
    };
  } catch (_error) {
    return null;
  }
}

/**
 * Whether an answer is about the file that the part came from. The big hosts ignore an If-Range that no longer fits
 * and send the range of the new file, so the validators are compared here as well.
 */
function isSameVersion(resumeInfo, headers) {
  if (resumeInfo.etag && isStrongEtag(headers.etag)) {
    return headers.etag.trim() === resumeInfo.etag;
  }
  const lastModified = String(headers['last-modified'] || '').trim();
  return !resumeInfo.lastModified || !lastModified || lastModified === resumeInfo.lastModified;
}

function writeResumeMetadata(destinationPath, metadata, fsModule = fs) {
  const writeFileSync = bindFsMethod(fsModule, 'writeFileSync');
  const metaPath = getDownloadMetaPath(destinationPath);
  if (!metaPath || !writeFileSync) {
    return;
  }
  try {
    unlinkIfSymlink(metaPath, fsModule);
    writeFileSync(metaPath, JSON.stringify({
      url: metadata.url || '',
      etag: isStrongEtag(metadata.etag) ? metadata.etag.trim() : null,
      lastModified: metadata.lastModified || null,
      totalBytes: Number.isFinite(metadata.totalBytes) && metadata.totalBytes > 0 ? Math.floor(metadata.totalBytes) : 0,
    }));
  } catch (_error) {
    // Best-effort sidecar write; download still proceeds.
  }
}

function removeDownloadMeta(destinationPath, fsModule = fs) {
  const unlinkSync = bindFsMethod(fsModule, 'unlinkSync');
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const metaPath = getDownloadMetaPath(destinationPath);
  if (!metaPath || !unlinkSync) {
    return;
  }
  try {
    if (!existsSync || existsSync(metaPath)) {
      unlinkSync(metaPath);
    }
  } catch (_error) {
    // Best-effort cleanup.
  }
}

function verifyDownloadedFileSha256(filePath, expectedSha256, fsModule = fs, { cancelSignal = null, onStream = null } = {}) {
  const normalizedExpected = String(expectedSha256 || '').trim().toLowerCase();
  if (!normalizedExpected) {
    return Promise.resolve(true);
  }
  try {
    throwIfAiAddonCanceled(cancelSignal, 'Download verification was cancelled.');
  } catch (cancelError) {
    return Promise.reject(cancelError);
  }
  const createReadStream = bindFsMethod(fsModule, 'createReadStream');
  if (createReadStream) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const hash = crypto.createHash('sha256');
      const stream = createReadStream(filePath);
      if (typeof onStream === 'function') {
        onStream(stream);
      }
      const finish = (fn, value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanupCancel?.();
        if (typeof onStream === 'function') {
          onStream(null);
        }
        fn(value);
      };
      const cleanupCancel = onAiAddonCancel(cancelSignal, (cancelError) => {
        if (settled) {
          return;
        }
        try {
          stream.destroy();
        } catch (_destroyError) {}
        finish(reject, cancelError);
      });
      stream.on('data', (chunk) => {
        if (!settled) {
          hash.update(chunk);
        }
      });
      stream.on('error', (error) => finish(reject, error));
      stream.on('end', () => finish(resolve, hash.digest('hex').toLowerCase() === normalizedExpected));
    });
  }
  const readFileSync = bindFsMethod(fsModule, 'readFileSync');
  if (readFileSync) {
    const hash = crypto.createHash('sha256').update(readFileSync(filePath)).digest('hex').toLowerCase();
    return Promise.resolve(hash === normalizedExpected);
  }
  return Promise.reject(new Error('File system does not support verifying downloaded artifact checksums.'));
}

/**
 * True when a downloader result proves the file was fully hashed against the
 * exact pinned SHA-256. Injected downloaders that resolve nothing (or another
 * hash) return false, so callers fall back to their own full hash.
 */
function downloadResultVerifiedSha256(result, pinnedSha256) {
  const pinned = String(pinnedSha256 || '').trim().toLowerCase();
  return Boolean(
    pinned
    && /^[0-9a-f]{64}$/.test(pinned)
    && result
    && typeof result === 'object'
    && typeof result.verifiedSha256 === 'string'
    && result.verifiedSha256 === pinned,
  );
}

/**
 * A downloadFile failure: the message is shown to the user for any feature, and the technical detail
 * stays on `cause` (and in the log) with the original error code.
 */
function createDownloadError(message, cause, code = null) {
  const error = new Error(`Download failed: ${message}`, {
    cause: cause instanceof Error ? cause : new Error(cause),
  });
  if (code) error.code = code;
  return error;
}

function createConnectionError(cause, { responseStarted = true } = {}) {
  const problem = responseStarted ? 'the connection was interrupted' : 'could not connect to the download server';
  const error = createDownloadError(`${problem}. Check your connection and try again.`, cause);
  if (!responseStarted && isUnreachableCause(cause)) error.failureCode = SOURCE_UNREACHABLE;
  return error;
}

function createResumeError(cause) {
  return createDownloadError('the download could not be resumed. Try again.', cause);
}

function createSizeError(cause) {
  return createDownloadError('the file is larger than expected. Try again later.', cause);
}

function createFileWriteError(cause) {
  return createDownloadError(
    cause && cause.code === 'ENOSPC'
      ? 'not enough free disk space. Free up space and try again.'
      : 'could not save the file. Check free disk space and folder permissions, then try again.',
    cause,
  );
}

/**
 * Downloads one file. `keepPart` is for the parts of download-parts.js: a stop, a lost connection, a refusal or a full
 * disk then leaves what is there. `onStartedAgain(reason)` hears that a part was given up: 'changed' when the source
 * has another file now, otherwise 'unusable'.
 */
async function downloadFile({
  url,
  destinationPath,
  expectedSizeBytes,
  expectedSha256 = null,
  onProgress,
  redirectCount = 0,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
  cancelSignal,
  fsModule = fs,
  keepPart = false,
  onStartedAgain = null,
  _originUrl = null,
  _rangeRetryCount = 0,
}) {
  throwIfAiAddonCanceled(cancelSignal, 'Download was cancelled.');
  const parsedUrl = new URL(url);
  const host = getDownloadHost(parsedUrl.toString());
  const client = parsedUrl.protocol === 'https:' ? https : null;
  if (!client) {
    throw createDownloadError('the download source does not use HTTPS.', `Rejected ${parsedUrl.protocol} download URL.`);
  }
  if (!isAllowedDownloadUrl(parsedUrl.toString())) {
    throw createDownloadError(
      `${host} is not an approved download source.`,
      `Download host is not on the allowlist: ${host}.`,
    );
  }
  if (redirectCount > MAX_DOWNLOAD_REDIRECTS) {
    throw createDownloadError('the server redirected too many times. Try again later.', `Too many redirects, last host ${host}.`);
  }

  const originUrl = _originUrl || parsedUrl.toString();
  const sanitizedOriginUrl = sanitizeResumeUrl(originUrl);
  const resumeInfo = readResumeMetadata(destinationPath, sanitizedOriginUrl, expectedSizeBytes, fsModule);
  const resumeValidator = resumeInfo ? (resumeInfo.etag || resumeInfo.lastModified) : null;

  return new Promise((resolve, reject) => {
    let settled = false;
    let request = null;
    let responseStream = null;
    let file = null;
    let activeHashStream = null;
    let lastProgressEmitMs = 0;
    let lastProgress = null;
    let fileFinished = false;
    let completingLateAbort = false;
    let downloaded = 0;
    let total = Number(expectedSizeBytes) || (resumeInfo ? resumeInfo.totalBytes : 0) || 0;
    let preservePartialOnNetworkError = Boolean(resumeInfo && resumeValidator);
    const speedTracker = createTransferSpeedTracker({
      initialBytes: resumeInfo ? resumeInfo.existingSize : 0,
    });

    const emitDownloadProgress = (progress, force = false) => {
      if (typeof onProgress !== 'function') {
        return;
      }
      const dl = Math.max(0, Math.floor(Number(progress.downloaded) || 0));
      const tot = Math.max(0, Math.floor(Number(progress.total) || 0));
      const percent = Number.isFinite(progress.percent) ? Math.max(0, Math.min(100, progress.percent)) : undefined;
      const nowMs = Date.now();
      const complete = tot > 0 && dl >= tot;
      const speedSnapshot = speedTracker.update(dl, tot, nowMs);
      if (!force && lastProgress && lastProgress.downloaded === dl && lastProgress.total === tot) {
        return;
      }
      if (!force && lastProgressEmitMs && nowMs - lastProgressEmitMs < DOWNLOAD_PROGRESS_INTERVAL_MS && !complete) {
        return;
      }

      lastProgressEmitMs = nowMs;
      lastProgress = { downloaded: dl, total: tot };
      onProgress({
        downloaded: dl,
        total: tot,
        downloadedBytes: dl,
        totalBytes: tot,
        percent,
        speedBytesPerSec: speedSnapshot.speedBytesPerSec ?? undefined,
        etaSeconds: speedSnapshot.etaSeconds ?? undefined,
      });
    };

    const removePartialFile = () => {
      const existsSync = bindFsMethod(fsModule, 'existsSync');
      const unlinkSync = bindFsMethod(fsModule, 'unlinkSync');
      try {
        if (destinationPath && unlinkSync && (!existsSync || existsSync(destinationPath))) {
          unlinkSync(destinationPath);
        }
      } catch (cleanupError) {}
      removeDownloadMeta(destinationPath, fsModule);
    };

    const closeStreamOnly = (done = () => {}) => {
      if (!file) {
        done();
        return;
      }
      let closeDone = false;
      const finishClose = () => {
        if (closeDone) {
          return;
        }
        closeDone = true;
        done();
      };
      file.once('close', finishClose);
      try {
        file.end();
      } catch (_endError) {
        try {
          file.destroy();
        } catch (_destroyError) {}
      }
      // What still writes to a kept part must end before anything else continues it.
      setTimeout(finishClose, keepPart ? 5000 : 250).unref?.();
    };

    const closeAndRemovePartialFile = (done = () => {}) => {
      const streamsToClose = [file, activeHashStream].filter(Boolean);
      file = null;
      activeHashStream = null;
      if (streamsToClose.length === 0) {
        removePartialFile();
        done();
        return;
      }
      let remaining = streamsToClose.length;
      let cleanupDone = false;
      const finishCleanup = () => {
        if (cleanupDone) {
          return;
        }
        cleanupDone = true;
        removePartialFile();
        done();
      };
      const onStreamClosed = () => {
        remaining -= 1;
        if (remaining <= 0) {
          finishCleanup();
        }
      };
      for (const stream of streamsToClose) {
        if (stream.closed || stream.destroyed) {
          onStreamClosed();
          continue;
        }
        stream.once('close', onStreamClosed);
        try {
          stream.destroy();
        } catch (cleanupError) {}
      }
      setTimeout(finishCleanup, 250).unref?.();
    };

    const destroyActiveTransfer = (error) => {
      if (responseStream) {
        try {
          if (file) {
            responseStream.unpipe(file);
          }
        } catch (cleanupError) {}
        try {
          responseStream.destroy(error);
        } catch (cleanupError) {}
      }
      if (request) {
        try {
          request.destroy(error);
        } catch (cleanupError) {}
      }
    };

    const canKeepPart = () => keepPart && (preservePartialOnNetworkError || fileFinished);

    const cleanupCancel = onAiAddonCancel(cancelSignal, (cancelError) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupCancel?.();
      destroyActiveTransfer(cancelError);
      if (canKeepPart()) {
        closeStreamOnly(() => reject(cancelError));
        return;
      }
      closeAndRemovePartialFile(() => reject(cancelError));
    });

    const logFailure = ({ cause }) => {
      console.warn(`Download from ${host} failed:`, [cause.code, cause.message].filter(Boolean).join(' '));
    };

    // `badPart` says that the bytes themselves are of no use.
    const fail = (error, { keepPartial = false, badPart = false } = {}) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupCancel?.();
      destroyActiveTransfer(error);
      const isCancel = isAiAddonCancelError(error) || Boolean(cancelSignal && cancelSignal.aborted);
      if (!isCancel) {
        logFailure(error);
      }
      if ((keepPartial && !isCancel) || (!badPart && canKeepPart())) {
        closeStreamOnly(() => reject(error));
        return;
      }
      closeAndRemovePartialFile(() => reject(error));
    };

    const succeed = (result = undefined) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupCancel?.();
      resolve(result);
    };

    const finalizeAndVerify = () => {
      if (settled) {
        return;
      }
      if (!expectedSha256) {
        removeDownloadMeta(destinationPath, fsModule);
        succeed();
        return;
      }
      verifyDownloadedFileSha256(destinationPath, expectedSha256, fsModule, {
        cancelSignal,
        onStream: (stream) => {
          activeHashStream = stream;
        },
      }).then((matched) => {
        if (settled) {
          return;
        }
        if (!matched) {
          removePartialFile();
          const checksumError = createDownloadError(
            'the file checksum does not match the expected value. Try again.',
            'Downloaded artifact checksum does not match the pinned checksum.',
            'CHECKSUM_MISMATCH',
          );
          settled = true;
          cleanupCancel?.();
          logFailure(checksumError);
          reject(checksumError);
          return;
        }
        removeDownloadMeta(destinationPath, fsModule);
        // Report the full-file hash this call verified so callers can skip a
        // redundant second pass over the same multi-GB artifact. Only set when
        // the complete file on disk was hashed and matched expectedSha256.
        succeed({ verifiedSha256: String(expectedSha256).trim().toLowerCase() });
      }, (verifyError) => {
        if (settled) {
          return;
        }
        removePartialFile();
        settled = true;
        cleanupCancel?.();
        if (isAiAddonCancelError(verifyError)) {
          reject(verifyError);
          return;
        }
        const error = createDownloadError('could not verify the file. Try again.', verifyError, verifyError.code);
        logFailure(error);
        reject(error);
      });
    };

    const restartFromZero = (fallbackError, reason = 'unusable') => {
      removePartialFile();
      if (_rangeRetryCount >= 1) {
        fail(fallbackError, { badPart: true });
        return;
      }
      if (settled) {
        return;
      }
      settled = true;
      cleanupCancel?.();
      onStartedAgain?.(reason);
      downloadFile({
        url: originUrl,
        destinationPath,
        expectedSizeBytes,
        expectedSha256,
        onProgress,
        redirectCount: 0,
        timeoutMs,
        cancelSignal,
        fsModule,
        keepPart,
        onStartedAgain,
        _originUrl: originUrl,
        _rangeRetryCount: _rangeRetryCount + 1,
      }).then(resolve, reject);
    };

    const hasCompleteDownload = () => Boolean(fileFinished || (total > 0 && downloaded >= total));
    const isLateDownloadAbort = (error) => Boolean(error && LATE_DOWNLOAD_ABORT_CODES.has(error.code) && hasCompleteDownload());
    const completeAfterLateDownloadAbort = (error) => {
      if (!isLateDownloadAbort(error)) {
        return false;
      }
      if (!file || fileFinished || completingLateAbort) {
        return true;
      }
      completingLateAbort = true;
      try {
        responseStream?.unpipe(file);
      } catch (cleanupError) {}
      if (total > 0) {
        emitDownloadProgress({ downloaded, total, percent: 100 }, true);
      }
      try {
        file.end();
      } catch (endError) {
        fail(createFileWriteError(endError));
      }
      return true;
    };

    const handleResponse = (response) => {
      responseStream = response;
      if (settled) {
        response.resume();
        return;
      }
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        let nextUrl;
        try {
          nextUrl = new URL(response.headers.location, parsedUrl).toString();
        } catch (redirectError) {
          const error = createDownloadError('the server sent an address that is not valid. Try again later.', redirectError);
          settled = true;
          cleanupCancel?.();
          logFailure(error);
          reject(error);
          return;
        }
        settled = true;
        cleanupCancel?.();
        downloadFile({
          url: nextUrl,
          destinationPath,
          expectedSizeBytes,
          expectedSha256,
          onProgress,
          redirectCount: redirectCount + 1,
          timeoutMs,
          cancelSignal,
          fsModule,
          keepPart,
          onStartedAgain,
          _originUrl: originUrl,
          _rangeRetryCount,
        }).then(resolve, reject);
        return;
      }

      if (response.statusCode === 416) {
        response.resume();
        const parsedRange = parseContentRangeHeader(response.headers['content-range']);
        if (
          resumeInfo
          && parsedRange
          && parsedRange.unsatisfied
          && parsedRange.total === resumeInfo.existingSize
          && (!expectedSizeBytes || parsedRange.total === Number(expectedSizeBytes))
        ) {
          downloaded = resumeInfo.existingSize;
          total = parsedRange.total;
          emitDownloadProgress({ downloaded, total, percent: 100 }, true);
          finalizeAndVerify();
          return;
        }
        restartFromZero(
          createResumeError('Server returned HTTP 416 for the resume range.'),
          resumeInfo && parsedRange?.unsatisfied && resumeInfo.totalBytes > 0 && parsedRange.total !== resumeInfo.totalBytes ? 'changed' : 'unusable',
        );
        return;
      }

      let appendMode = false;
      if (response.statusCode === 206) {
        if (!resumeInfo || !resumeValidator) {
          response.resume();
          restartFromZero(createResumeError('Server returned HTTP 206 without an active resume range.'));
          return;
        }
        const parsedRange = parseContentRangeHeader(response.headers['content-range']);
        if (
          !parsedRange
          || parsedRange.unsatisfied
          || parsedRange.start !== resumeInfo.existingSize
          || (parsedRange.total !== null && parsedRange.end !== parsedRange.total - 1)
        ) {
          response.resume();
          restartFromZero(createResumeError('Server returned a mismatched Content-Range header.'));
          return;
        }
        if (
          !isSameVersion(resumeInfo, response.headers)
          || (parsedRange.total !== null && resumeInfo.totalBytes > 0 && parsedRange.total !== resumeInfo.totalBytes)
        ) {
          response.resume();
          restartFromZero(createResumeError('The file at the source changed.'), 'changed');
          return;
        }
        const contentLength = Number(response.headers['content-length']) || 0;
        total = parsedRange.total !== null
          ? parsedRange.total
          : (resumeInfo.totalBytes || (contentLength > 0 ? resumeInfo.existingSize + contentLength : 0) || Number(expectedSizeBytes) || 0);
        if (expectedSizeBytes && total && total > expectedSizeBytes * 1.1) {
          response.resume();
          fail(createSizeError(`Server reported ${total} bytes, expected ${expectedSizeBytes}.`), { badPart: true });
          return;
        }
        downloaded = resumeInfo.existingSize;
        speedTracker.reset(resumeInfo.existingSize, Date.now());
        appendMode = true;
        const responseEtag = isStrongEtag(response.headers.etag)
          ? response.headers.etag.trim()
          : resumeInfo.etag;
        const responseLastModified = typeof response.headers['last-modified'] === 'string' && response.headers['last-modified'].trim()
          ? response.headers['last-modified'].trim()
          : resumeInfo.lastModified;
        writeResumeMetadata(destinationPath, {
          url: sanitizedOriginUrl,
          etag: responseEtag,
          lastModified: responseLastModified,
          totalBytes: total,
        }, fsModule);
        preservePartialOnNetworkError = true;
      } else if (response.statusCode === 200) {
        if (resumeInfo && resumeValidator) onStartedAgain?.(isSameVersion(resumeInfo, response.headers) ? 'unusable' : 'changed');
        downloaded = 0;
        speedTracker.reset(0, Date.now());
        total = Number(response.headers['content-length']) || Number(expectedSizeBytes) || 0;
        if (expectedSizeBytes && total && total > expectedSizeBytes * 1.1) {
          response.resume();
          fail(createSizeError(`Server reported ${total} bytes, expected ${expectedSizeBytes}.`), { badPart: true });
          return;
        }
        const responseEtag = isStrongEtag(response.headers.etag)
          ? response.headers.etag.trim()
          : null;
        const responseLastModified = typeof response.headers['last-modified'] === 'string' && response.headers['last-modified'].trim()
          ? response.headers['last-modified'].trim()
          : null;
        if (responseEtag || responseLastModified) {
          preservePartialOnNetworkError = true;
        } else {
          preservePartialOnNetworkError = false;
          removeDownloadMeta(destinationPath, fsModule);
        }
      } else {
        response.resume();
        const isTransientServerError = response.statusCode >= 500 && response.statusCode < 600;
        const statusError = createDownloadError(
          `${host} returned HTTP ${response.statusCode}. Try again later.`,
          `HTTP ${response.statusCode}`,
        );
        statusError.httpStatus = response.statusCode;
        fail(
          statusError,
          { keepPartial: Boolean(isTransientServerError && resumeInfo && resumeValidator) },
        );
        return;
      }

      const mkdirSync = bindFsMethod(fsModule, 'mkdirSync');
      if (mkdirSync) {
        try {
          mkdirSync(path.dirname(destinationPath), { recursive: true });
        } catch (error) {
          // Thrown from here it would reach nobody, and the download would wait for ever.
          response.resume();
          fail(createFileWriteError(error), { keepPartial: false });
          return;
        }
      }
      if (!appendMode) {
        // Synchronously remove any stale partial or symlink before writing new resume metadata
        // so an early stream error cannot pair old partial bytes with a new validator.
        const unlinkSync = bindFsMethod(fsModule, 'unlinkSync');
        const existsSync = bindFsMethod(fsModule, 'existsSync');
        if (unlinkSync && (isSymlinkPath(destinationPath, fsModule) || !existsSync || existsSync(destinationPath))) {
          try {
            unlinkSync(destinationPath);
          } catch (_unlinkError) {}
        }
        if (preservePartialOnNetworkError) {
          const responseEtag = isStrongEtag(response.headers.etag)
            ? response.headers.etag.trim()
            : null;
          const responseLastModified = typeof response.headers['last-modified'] === 'string' && response.headers['last-modified'].trim()
            ? response.headers['last-modified'].trim()
            : null;
          writeResumeMetadata(destinationPath, {
            url: sanitizedOriginUrl,
            etag: responseEtag,
            lastModified: responseLastModified,
            totalBytes: total,
          }, fsModule);
        }
      } else {
        unlinkIfSymlink(destinationPath, fsModule);
      }

      // A finished part can be the second name of an installed file, so a kept part is never emptied in place.
      file = fsModule.createWriteStream(destinationPath, { flags: appendMode ? 'a' : (keepPart ? 'wx' : 'w') });

      response.on('data', (chunk) => {
        if (settled) {
          return;
        }
        downloaded += chunk.length;
        if (expectedSizeBytes && downloaded > expectedSizeBytes * 1.1) {
          fail(createSizeError(`Received ${downloaded} bytes, expected ${expectedSizeBytes}.`), { badPart: true });
          return;
        }
        if (total > 0) {
          emitDownloadProgress({ downloaded, total, percent: Math.min((downloaded / total) * 100, 100) });
        }
      });

      response.on('error', (error) => {
        if (completeAfterLateDownloadAbort(error)) {
          return;
        }
        fail(
          isAiAddonCancelError(error) ? error : createConnectionError(error),
          { keepPartial: preservePartialOnNetworkError },
        );
      });
      file.on('error', (error) => fail(
        isAiAddonCancelError(error) ? error : createFileWriteError(error),
        { keepPartial: false },
      ));
      file.on('finish', () => {
        if (settled) {
          return;
        }
        fileFinished = true;
        if (total > 0 && downloaded < total) {
          fail(
            createConnectionError(`Response ended prematurely: ${downloaded} of ${total} bytes received.`),
            { keepPartial: preservePartialOnNetworkError },
          );
          return;
        }
        if (total > 0) {
          emitDownloadProgress({ downloaded, total, percent: Math.min((downloaded / total) * 100, 100) }, true);
        }
        const closedFile = file;
        file = null;
        if (closedFile) {
          closedFile.close(() => {
            finalizeAndVerify();
          });
        } else {
          finalizeAndVerify();
        }
      });
      response.pipe(file);
    };

    const requestHeaders = {};
    // Request the numbered GitHub asset's bytes. Redirects select headers
    // again for their own host, so the CDN gets the usual download request.
    if (parsedUrl.hostname === 'api.github.com') {
      requestHeaders.Accept = 'application/octet-stream';
      requestHeaders['User-Agent'] = 'AvaNevis';
    }
    if (resumeInfo && resumeValidator) {
      requestHeaders.Range = `bytes=${resumeInfo.existingSize}-`;
      requestHeaders['If-Range'] = resumeValidator;
    }

    request = Object.keys(requestHeaders).length > 0
      ? client.get(parsedUrl, { headers: requestHeaders }, handleResponse)
      : client.get(parsedUrl, handleResponse);

    request.setTimeout(timeoutMs, () => {
      // The error handlers turn this into the message for the user.
      request.destroy(createTimeoutError({ connected: Boolean(request.socket) && !request.socket.connecting }));
    });
    request.on('error', (error) => {
      if (isAiAddonCancelError(error)) {
        fail(error, { keepPartial: false });
        return;
      }
      if (completeAfterLateDownloadAbort(error)) {
        return;
      }
      fail(
        createConnectionError(error, { responseStarted: Boolean(responseStream) }),
        { keepPartial: preservePartialOnNetworkError },
      );
    });
  });
}

module.exports = {
  downloadFile,
  downloadHuggingFaceSummaryArtifact,
  isAllowedDownloadUrl,
  // Private helpers used by setup flows / other ai-addon modules
  isHuggingFaceSummaryArtifact,
  isAllowedDownloadHost,
  getDownloadHost,
  checkFreeDiskSpace,
  assertEnoughDiskSpace,
  getDownloadMetaPath,
  parseContentRangeHeader,
  readResumeMetadata,
  sanitizeResumeUrl,
  removeDownloadMeta,
  verifyDownloadedFileSha256,
  downloadResultVerifiedSha256,
  // Exported for characterization tests (host allowlist key filtering).
  collectConfiguredDownloadHosts,
};
