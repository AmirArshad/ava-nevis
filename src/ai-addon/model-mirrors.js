'use strict';

// Where to download pinned Hugging Face model files. AvaNevis's own copy comes first and the
// original author's repository second; both serve the same bytes and callers check the same
// SHA-256. The upstream repository and commit stay the model's identity everywhere else.
// Publishing and upkeep: docs/development/MODEL_HOSTING.md.
const { mirrors: MODEL_MIRRORS } = require('./model-mirrors.json');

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

// Only an answer saying this source cannot serve the file moves on to the next one. Cancels,
// connection failures, full disks and checksum mismatches would fail or matter there too.
function isSourceUnavailable(error) {
  const status = Number(error && error.httpStatus);
  return [401, 403, 404, 410].includes(status) || (status >= 500 && status < 600);
}

/** Run `downloader` against each URL in turn until one source serves the file. */
async function downloadFromSources(downloader, { urls, ...options }) {
  for (let index = 0; ; index += 1) {
    try {
      return await downloader({ ...options, url: urls[index] });
    } catch (error) {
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
