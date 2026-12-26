'use strict';

// Reads a list of files that a Hugging Face repository and our copy of it must both keep
// serving, for scripts/check-pinned-downloads.js. Every fault stops the check: a list that
// is skipped or read in part would pass without having been looked at.

const fs = require('node:fs');
const path = require('node:path');
const { huggingFaceFileUrl } = require('../../src/ai-addon/model-mirrors');

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const COMMIT = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;

// An address loses such a part, or keeps it as `//`, and then names something else than the list does.
const hasOddPart = (name) => String(name).split('/').some((part) => ['', '.', '..'].includes(part));

/** `{ url, sizeBytes, sha256 }` for every file of the list, in our copy and in the original. */
function readPinnedFileList(filePath) {
  const fail = (fault) => {
    throw new Error(`${path.basename(filePath)}: ${fault}.`);
  };
  let list;
  try {
    list = JSON.parse(fs.readFileSync(filePath, 'utf8')) || {};
  } catch (error) {
    fail(`it cannot be read (${error.message})`);
  }

  for (const key of ['upstreamRepository', 'repository']) {
    if (!REPOSITORY.test(list[key])) fail(`"${key}" is not a repository written as owner/name`);
    if (hasOddPart(list[key])) fail(`"${key}" has an empty, "." or ".." part`);
  }
  // The addresses would be the same twice, and our copy would never be looked at.
  if (list.repository === list.upstreamRepository) fail('"repository" and "upstreamRepository" are the same');
  for (const key of ['upstreamRevision', 'revision']) {
    if (!COMMIT.test(list[key])) fail(`"${key}" is not a full 40-character commit`);
  }
  if (!Array.isArray(list.files) || !list.files.length) fail('"files" names no file');

  const seen = new Set();
  let total = 0;
  const files = list.files.flatMap((entry, index) => {
    const { path: name, sizeBytes, sha256 } = entry || {};
    if (!name) fail(`file ${index + 1} has no path`);
    if (hasOddPart(name)) fail(`${name} has an empty, "." or ".." part in its path`);
    if (seen.has(name)) fail(`${name} is listed twice`);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) fail(`${name} has no size in whole bytes above zero`);
    if (!SHA256.test(sha256)) fail(`${name} has no SHA-256 of 64 lower-case hex characters`);
    seen.add(name);
    total += sizeBytes;
    return [[list.repository, list.revision], [list.upstreamRepository, list.upstreamRevision]]
      .map(([repository, revision]) => ({ url: huggingFaceFileUrl(repository, revision, name), sizeBytes, sha256 }));
  });
  if (list.totalSizeBytes !== total) {
    fail(`"totalSizeBytes" is ${list.totalSizeBytes}, but the files add up to ${total}`);
  }
  return files;
}

module.exports = { readPinnedFileList };
