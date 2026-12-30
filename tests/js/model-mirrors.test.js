'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { isAllowedDownloadUrl } = require('../../src/ai-addon/download-helpers');
const { SOURCE_UNREACHABLE } = require('../../src/ai-addon/download-request-failure');
const { MODEL_MIRRORS, downloadFromSources, modelFileUrls } = require('../../src/ai-addon/model-mirrors');
const { getSpeakrsSourceFiles, getSpeakrsModelPackArtifact } = require('../../src/ai-addon/speakrs-pack-spec');

const httpError = (httpStatus) => Object.assign(new Error(`HTTP ${httpStatus}`), { httpStatus });

function failingFirst(error) {
  const calls = [];
  return {
    calls,
    downloader: async (options) => {
      calls.push(options.url);
      if (calls.length === 1) throw error;
      return options;
    },
  };
}

test('every mirror pins full commits in the avanevis organisation', () => {
  assert.equal(MODEL_MIRRORS.length, 7);
  for (const mirror of MODEL_MIRRORS) {
    assert.match(mirror.repository, /^avanevis\/[\w.-]+$/);
    if (mirror.revision === null) {
      // Not published yet: only the original is asked.
      assert.deepEqual(modelFileUrls(mirror.upstreamRepository, mirror.upstreamRevision, 'x').map((url) => new URL(url).pathname),
        [`/${mirror.upstreamRepository}/resolve/${mirror.upstreamRevision}/x`]);
      continue;
    }
    assert.match(mirror.revision, /^[0-9a-f]{40}$/);
    assert.match(mirror.upstreamRevision, /^[0-9a-f]{40}$/);
    const urls = modelFileUrls(mirror.upstreamRepository, mirror.upstreamRevision, 'a b/c.bin');
    assert.deepEqual(urls.map((url) => new URL(url).pathname), [
      `/${mirror.repository}/resolve/${mirror.revision}/a%20b/c.bin`,
      `/${mirror.upstreamRepository}/resolve/${mirror.upstreamRevision}/a%20b/c.bin`,
    ]);
    assert.ok(urls.every(isAllowedDownloadUrl));
  }
  assert.equal(modelFileUrls('someone/else', 'a'.repeat(40), 'x').length, 1);
});

test('Speakrs files download from both sources and keep the upstream identity', () => {
  for (const key of ['win32-x64', 'linux-x64', 'darwin-arm64']) {
    const { files } = getSpeakrsModelPackArtifact(key);
    assert.equal(files.length, getSpeakrsSourceFiles(key).length);
    for (const file of files) {
      assert.equal(file.downloadUrls.length, 2);
      assert.match(file.downloadUrls[0], /\/avanevis\/speakrs-models\/resolve\//);
      assert.equal(file.downloadUrls[1], file.downloadUrl);
    }
  }
});

test('the second source is used only when the first cannot serve the file or cannot be reached', async () => {
  const unreachable = Object.assign(new Error('could not connect'), { failureCode: SOURCE_UNREACHABLE });
  for (const error of [...[401, 403, 404, 410, 500, 503, 599].map(httpError), unreachable]) {
    const { calls, downloader } = failingFirst(error);
    const result = await downloadFromSources(downloader, { urls: ['one', 'two'], expectedSha256: 'pin' });
    assert.deepEqual(calls, ['one', 'two']);
    assert.equal(result.expectedSha256, 'pin');
  }
  // downloadFile alone decides what "cannot be reached" is. A bare system code, or our word in
  // `code`, can come from anywhere and stops.
  for (const error of [
    ...[400, 402, 408, 416, 429, 499, 600].map(httpError),
    new Error('checksum mismatch'),
    ...['ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'ENOSPC', 'CHECKSUM_MISMATCH', SOURCE_UNREACHABLE]
      .map((code) => Object.assign(new Error('x'), { code })),
  ]) {
    const { calls, downloader } = failingFirst(error);
    await assert.rejects(downloadFromSources(downloader, { urls: ['one', 'two'] }), error);
    assert.deepEqual(calls, ['one']);
  }
});

test('when no source can be reached, the last failure is the only one reported', async () => {
  const failures = ['one', 'two'].map((name) => Object.assign(new Error(name), { failureCode: SOURCE_UNREACHABLE }));
  let calls = 0;
  await assert.rejects(
    downloadFromSources(async () => { throw failures[calls++]; }, { urls: ['one', 'two'] }),
    (error) => error === failures[1],
  );
  assert.equal(calls, 2);
});

test('the memory of a set-up stays with it and is not passed on to the downloader', async () => {
  const unreachableSources = new Set();
  await downloadFromSources(async (options) => { assert.deepEqual(Object.keys(options).sort(), ['expectedSha256', 'url']); }, {
    urls: ['https://huggingface.co/avanevis/model/x', 'https://huggingface.co/author/model/x'], expectedSha256: 'pin', unreachableSources,
  });
  assert.equal(unreachableSources.size, 0);
});
