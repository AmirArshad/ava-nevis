'use strict';

// Where to download pinned Hugging Face model files. AvaNevis's own copy comes first and the
// original author's repository second; both serve the same bytes and callers check the same
// SHA-256. The upstream repository and commit stay the model's identity everywhere else.
// Publishing and upkeep: docs/development/MODEL_HOSTING.md.
const fs = require('fs');
const { SOURCE_UNREACHABLE } = require('./download-request-failure');
const { mirrors: MODEL_MIRRORS } = require('./model-mirrors.json');
const { createAiAddonCancelError, isAiAddonCancelError } = require('./progress-events');

const HUGGING_FACE_ORIGIN = 'https://huggingface.co';

function huggingFaceFileUrl(repository, revision, filePath) {
  const encoded = String(filePath || '').split('/').map((part) => encodeURIComponent(part)).join('/');
  return `${HUGGING_FACE_ORIGIN}/${repository}/resolve/${revision}/${encoded}`;
}

function getModelMirror(repository, revision) {
  return MODEL_MIRRORS.find((item) => item.upstreamRepository === repository
    && item.upstreamRevision === revision) || null;
}

/** Download addresses for one pinned file, in the order to try them. */
function modelFileUrls(repository, revision, filePath) {
  const mirror = getModelMirror(repository, revision);
  return [
    ...(mirror ? [huggingFaceFileUrl(mirror.repository, mirror.revision, filePath)] : []),
    huggingFaceFileUrl(repository, revision, filePath),
  ];
}

// Only a source that cannot be reached, or that answers that it cannot serve the file, moves on to
// the next one. Cancels, broken transfers, TLS failures, refused addresses, full disks and a wrong
// size or checksum stop: they would fail there too, or must not be worked around.
function isSourceUnavailable(error) {
  if (error && error.failureCode === SOURCE_UNREACHABLE) {
    return true;
  }
  const status = Number(error && error.httpStatus);
  return [401, 403, 404, 410].includes(status) || (status >= 500 && status < 600);
}

/** The cancel error for a cancel that arrived when a source had just failed. Like any cancel, it leaves no file. */
function cancelAfterFailure(error, { destinationPath, fsModule = fs }) {
  if (isAiAddonCancelError(error)) {
    return error;
  }
  for (const filePath of destinationPath ? [destinationPath, `${destinationPath}.meta.json`] : []) {
    try {
      fsModule.unlinkSync(filePath);
    } catch (_cleanupError) {
      // Usually nothing is left; a failed source removes its own part.
    }
  }
  return createAiAddonCancelError('Download was cancelled.');
}

/** Run `downloader` against each URL in turn until one source serves the file. */
async function downloadFromSources(downloader, { urls, ...options }) {
  for (let index = 0; ; index += 1) {
    try {
      return await downloader({ ...options, url: urls[index] });
    } catch (error) {
      if (options.cancelSignal && options.cancelSignal.aborted) {
        throw cancelAfterFailure(error, options);
      }
      if (index + 1 >= urls.length || !isSourceUnavailable(error)) {
        throw error;
      }
    }
  }
}

module.exports = {
  MODEL_MIRRORS,
  downloadFromSources,
  getModelMirror,
  huggingFaceFileUrl,
  modelFileUrls,
};
