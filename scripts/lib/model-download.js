'use strict';

// Downloads the pinned Speakrs model files for the release check and the CPU smoke test. Both
// callers check size and SHA-256 of the finished file themselves; a mismatch is never tried again.

const fs = require('node:fs');

const { downloadHttps } = require('../../build/build-download');
const { isAllowedDownloadUrl } = require('../../src/ai-addon/download-helpers');

const RETRY_WAITS_MS = Object.freeze([5000, 15000, 45000, 120000]);
// For all files of one run together. The shortest job that downloads them stops after 30 minutes.
const TOTAL_LIMIT_MS = 15 * 60 * 1000;

const TEMPORARY_ERROR_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE']);

// "cdnDomains" of https://huggingface.co/.well-known/meta.json (2026-12-24): where Hugging Face sends
// a download, by region. The app knows only some of them.
const HUGGING_FACE_CDN_HOSTS = new Set([
  'aws.cdn.hf.co',
  'us.aws.cdn.hf.co',
  'us-east-1.aws.cdn.hf.co',
  'us-west-2.aws.cdn.hf.co',
  'eu-west-3.aws.cdn.hf.co',
  'ap-southeast-1.aws.cdn.hf.co',
  'us.gcp.cdn.hf.co',
  'us-east1.us.gcp.cdn.hf.co',
  'us-central1.us.gcp.cdn.hf.co',
  'us-west4.us.gcp.cdn.hf.co',
  'europe-west4.us.gcp.cdn.hf.co',
  'asia-southeast1.us.gcp.cdn.hf.co',
]);

function isModelDownloadUrl(url) {
  const { protocol, hostname, port, username, password } = new URL(url);
  // Checked here for every host, because the check of the app does not look at the port.
  if (protocol !== 'https:' || port || username || password) {
    return false;
  }
  return isAllowedDownloadUrl(url) || HUGGING_FACE_CDN_HOSTS.has(hostname);
}

/** A timeout, a dropped connection or a server error. Anything else would fail again or hide a fault. */
function isTemporaryDownloadError(error) {
  if (error.statusCode) {
    return error.statusCode === 429 || error.statusCode >= 500;
  }
  // Node reports one error per address when a host has several.
  return [error, ...(error.errors || [])].some(({ code }) => TEMPORARY_ERROR_CODES.has(code));
}

/**
 * Returns download(url, destination). Its tries are bounded per file, and its time over all files, so
 * a hosted job ends with the reason and not at its own time limit.
 */
function createModelDownloader({
  totalLimitMs = TOTAL_LIMIT_MS,
  now = Date.now,
  wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  log = console.warn,
  ...timeouts
} = {}) {
  const deadline = now() + totalLimitMs;
  const tries = RETRY_WAITS_MS.length + 1;
  const limitReached = (url, cause) => new Error(
    `Model downloads reached their limit of ${Math.round(totalLimitMs / 60000)} minutes at ${url}. Last failure: ${cause.message}`,
    { cause },
  );

  return async function download(url, destination) {
    for (let attempt = 1; ; attempt += 1) {
      // Every try starts from nothing, so a part of a failed one can never end up in the file.
      fs.rmSync(destination, { force: true });
      const signal = AbortSignal.timeout(Math.max(1, deadline - now()));
      try {
        await downloadHttps(url, destination, { ...timeouts, isAllowedUrl: isModelDownloadUrl, signal });
        return;
      } catch (error) {
        if (signal.aborted) {
          throw limitReached(url, error);
        }
        if (!isTemporaryDownloadError(error)) {
          throw error;
        }
        if (attempt === tries) {
          throw new Error(`${error.message} (tried ${tries} times)`, { cause: error });
        }
        const waitMs = RETRY_WAITS_MS[attempt - 1];
        if (now() + waitMs >= deadline) {
          throw limitReached(url, error);
        }
        log(`${error.message}. Try ${attempt} of ${tries} failed; trying again in ${waitMs / 1000} seconds.`);
        await wait(waitMs);
      }
    }
  };
}

module.exports = { createModelDownloader, isModelDownloadUrl, isTemporaryDownloadError };
