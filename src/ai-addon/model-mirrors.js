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

/** Our copy of a pinned repository, or null. One that is not published yet has no revision and is not asked. */
function getModelMirror(repository, revision) {
  return MODEL_MIRRORS.find((item) => item.upstreamRepository === repository
    && item.upstreamRevision === revision && item.revision) || null;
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

// Who serves a file: the host and the owner on it. All our copies are under one owner and are gone
// together, while an original on the same host is another source and is judged for itself.
function sourceOf(url) {
  const { origin, pathname } = new URL(url);
  return `${origin}/${pathname.split('/')[1]}`;
}

/**
 * Run `downloader` against each URL in turn until one source serves the file. `unreachableSources` is
 * an empty Set that the caller makes for one set-up attempt and passes with every file: a source that
 * could not be reached is asked last for the remaining files. A new attempt needs a new Set. With `userDataDir`, for
 * downloadKept, a source that has a part of the file here is asked before one that has less.
 */
async function downloadFromSources(downloader, { urls: listed, unreachableSources = null, ...options }) {
  const isNoted = (url) => Boolean(unreachableSources) && unreachableSources.has(sourceOf(url));
  // Required here because the catalogs, which the downloader reads, are built with this file.
  const { leavePartBehind, orderBySavedBytes } = require('./download-parts');
  const ordered = orderBySavedBytes(listed, options);
  const urls = [...ordered.filter((url) => !isNoted(url)), ...ordered.filter(isNoted)];
  // Set while a source is asked that has less of the file here than another one. The page hears it with its first bytes.
  let isStartingAgain = urls[0] !== ordered[0] && leavePartBehind(ordered[0], urls[0], options);
  const onProgress = (progress) => {
    if (isStartingAgain) options.onStartedAgain?.('unusable');
    isStartingAgain = false;
    options.onProgress?.(progress);
  };
  for (let index = 0; ; index += 1) {
    try {
      return await downloader({ ...options, ...(isStartingAgain ? { onProgress } : {}), url: urls[index] });
    } catch (error) {
      if (options.cancelSignal && options.cancelSignal.aborted) {
        throw cancelAfterFailure(error, options);
      }
      if (index + 1 >= urls.length || !isSourceUnavailable(error)) {
        throw error;
      }
      if (unreachableSources && error.failureCode === SOURCE_UNREACHABLE) {
        unreachableSources.add(sourceOf(urls[index]));
      }
      try {
        isStartingAgain = leavePartBehind(urls[index], urls[index + 1], options);
      } catch (spaceError) {
        // Without a connection the part is enough for later, and freeing space would not help now.
        throw error.failureCode === SOURCE_UNREACHABLE ? error : spaceError;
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
