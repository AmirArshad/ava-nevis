'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { isAllowedDownloadUrl } = require('../../src/ai-addon/download-helpers');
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
  assert.equal(MODEL_MIRRORS.length, 6);
  for (const mirror of MODEL_MIRRORS) {
    assert.match(mirror.repository, /^avanevis\/[\w.-]+$/);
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

test('the second source is used only when the first cannot serve the file', async () => {
  for (const status of [401, 403, 404, 410, 500, 503]) {
    const { calls, downloader } = failingFirst(httpError(status));
    const result = await downloadFromSources(downloader, { urls: ['one', 'two'], expectedSha256: 'pin' });
    assert.deepEqual(calls, ['one', 'two']);
    assert.equal(result.expectedSha256, 'pin');
  }
  for (const error of [httpError(416), new Error('checksum mismatch'), Object.assign(new Error('x'), { code: 'ENOTFOUND' })]) {
    const { calls, downloader } = failingFirst(error);
    await assert.rejects(downloadFromSources(downloader, { urls: ['one', 'two'] }), error);
    assert.deepEqual(calls, ['one']);
  }
});
