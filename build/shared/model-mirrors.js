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

module.exports = {
  MODEL_MIRRORS,
  getModelMirror,
  huggingFaceFileUrl,
  modelFileUrls,
};
