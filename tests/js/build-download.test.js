'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { getSourceDownloads } = require('../../build/tinyasr-cli');
const { BUILD_DOWNLOAD_HOSTS, downloadFile, downloadHttps, isBuildDownloadUrl } = require('../../build/build-download');
const { BUILD_DOWNLOADS, hashString } = require('../../build/download-manifest');
const catalog = require('../../src/main/transcription-engine-catalog');
const { serveHttpsLocally } = require('./fixtures/download-server');

const CONTENTS = 'pinned archive bytes';
const URL_ON_GITHUB = 'https://github.com/example/tool/releases/download/1/tool.zip';
const DOWNLOAD = { label: 'example', url: URL_ON_GITHUB, sha256: hashString(CONTENTS) };

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-build-download-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'tool.zip');
}

function redirect(response, location, status = 302) {
  response.writeHead(status, location === undefined ? {} : { Location: location }).end('moved');
}

async function assertNothingWritten(destination) {
  assert.deepEqual(fs.readdirSync(path.dirname(destination)), []);
}

test('every pinned build download is on an allowed host, and every allowed host has a reason', () => {
  const urls = Object.values(BUILD_DOWNLOADS).map(({ url }) => url);
  for (const [platform, arch] of [['darwin', 'arm64'], ['win32', 'x64'], ['linux', 'x64']]) {
    catalog.loadLock(catalog.getBaseAdapterId({ platform, arch })).wheels.forEach(({ url }) => urls.push(url));
  }
  getSourceDownloads().forEach(({ url }) => urls.push(url));
  for (const url of urls) assert.equal(isBuildDownloadUrl(url), true, url);

  // Everything else on the list is where GitHub sends its release files.
  const pinned = new Set(urls.map((url) => new URL(url).hostname));
  assert.deepEqual(BUILD_DOWNLOAD_HOSTS.filter((host) => !pinned.has(host)), [
    'github-releases.githubusercontent.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
  ]);
});

test('only HTTPS on the exact host is allowed, without a port or credentials', () => {
  for (const url of [
    'http://github.com/a', 'https://github.com:8443/a', 'https://user@github.com/a', 'https://github.com./a',
    'https://github.com.example.org/a', 'https://sub.ffmpeg.org/a', 'https://gist.githubusercontent.com/a', 'ftp://ffmpeg.org/a',
  ]) {
    assert.equal(isBuildDownloadUrl(url), false, url);
  }
});

test('made-up files never land in the download cache of a real build', async (t) => {
  const cacheDir = path.join(path.dirname(tempFile(t)), 'cache');
  const previous = process.env.AVANEVIS_DOWNLOAD_CACHE_DIR;
  process.env.AVANEVIS_DOWNLOAD_CACHE_DIR = cacheDir;
  t.after(() => {
    if (previous === undefined) delete process.env.AVANEVIS_DOWNLOAD_CACHE_DIR;
    else process.env.AVANEVIS_DOWNLOAD_CACHE_DIR = previous;
  });
  await t.test('a test with the local server', async (inner) => {
    const requested = await serveHttpsLocally(inner, (_url, response) => response.end(CONTENTS));
    await downloadFile(DOWNLOAD, tempFile(inner));
    await downloadFile(DOWNLOAD, tempFile(inner));
    assert.equal(requested.length, 2);
  });
  assert.equal(fs.existsSync(cacheDir), false);
  assert.equal(process.env.AVANEVIS_DOWNLOAD_CACHE_DIR, cacheDir);
});

test('a release file is followed to its allowed host, for every redirect status, relative or absolute', async (t) => {
  let status;
  const requested = await serveHttpsLocally(t, (url, response) => {
    if (url.hostname === 'github.com' && url.pathname.endsWith('/tool.zip')) redirect(response, '../2/moved', status);
    else if (url.hostname === 'github.com') redirect(response, 'https://release-assets.githubusercontent.com/f?sig=secret', status);
    else response.end(CONTENTS);
  });
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  for (status of [301, 302, 303, 307, 308]) {
    const destination = tempFile(t);
    requested.length = 0;
    await downloadFile(DOWNLOAD, destination);
    assert.equal(fs.readFileSync(destination, 'utf8'), CONTENTS);
    assert.deepEqual(fs.readdirSync(path.dirname(destination)), ['tool.zip']);
    assert.deepEqual(requested, [
      URL_ON_GITHUB,
      'https://github.com/example/tool/releases/download/2/moved',
      'https://release-assets.githubusercontent.com/f?sig=secret',
    ]);
  }
  assert.doesNotMatch(lines.join('\n'), /secret/);
});

test('a redirect to an unlisted host, to HTTP or to another scheme is refused before it is asked', async (t) => {
  let location;
  const requested = await serveHttpsLocally(t, (url, response) => {
    if (url.pathname === '/hop') redirect(response, location);
    else redirect(response, 'https://objects.githubusercontent.com/hop');
  });
  for (location of [
    'https://example.org/f?sig=secret', '//example.org/f', 'http://github.com/f', 'https://github.com:444/f',
    'https://github.com@example.org/f', 'file:///etc/passwd',
  ]) {
    const destination = tempFile(t);
    requested.length = 0;
    await assert.rejects(downloadFile(DOWNLOAD, destination), (error) => {
      assert.match(error.message, /^Refusing redirect to .* not an allowed download host$/);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
    assert.deepEqual(requested, [URL_ON_GITHUB, 'https://objects.githubusercontent.com/hop']);
    await assertNothingWritten(destination);
  }
  requested.length = 0;
  await assert.rejects(downloadFile({ ...DOWNLOAD, url: 'https://example.org/tool.zip' }, tempFile(t)), /Refusing download to https:\/\/example\.org/);
  assert.deepEqual(requested, []);
});

test('redirects are bounded, need a location, and other answers fail with their status', async (t) => {
  let answer;
  const requested = await serveHttpsLocally(t, (_url, response) => answer(response));
  for (const [handler, message, requests] of [
    [(response) => redirect(response, URL_ON_GITHUB), /Too many redirects \(max 5\)/, 6],
    [(response) => redirect(response), /missing Location header/, 1],
    [(response) => response.writeHead(404).end(), /HTTP 404 from github\.com/, 1],
    [(response) => response.writeHead(206).end(CONTENTS), /HTTP 206 from github\.com/, 1],
  ]) {
    answer = handler;
    const destination = tempFile(t);
    requested.length = 0;
    await assert.rejects(downloadFile(DOWNLOAD, destination), message);
    assert.equal(requested.length, requests);
    await assertNothingWritten(destination);
  }
});

test('wrong bytes, a dropped connection and a stall leave no file behind', async (t) => {
  let answer;
  await serveHttpsLocally(t, (_url, response) => answer(response));

  answer = (response) => response.end('other bytes');
  let destination = tempFile(t);
  await assert.rejects(downloadFile(DOWNLOAD, destination), /Checksum mismatch for example/);
  await assertNothingWritten(destination);

  answer = (response) => {
    response.writeHead(200, { 'Content-Length': CONTENTS.length });
    response.write(CONTENTS.slice(0, 5), () => response.destroy());
  };
  destination = tempFile(t);
  await assert.rejects(downloadFile(DOWNLOAD, destination), { code: 'ECONNRESET' });
  await assertNothingWritten(destination);

  const waits = { isAllowedUrl: isBuildDownloadUrl, connectTimeoutMs: 50, idleTimeoutMs: 50 };
  answer = () => {};
  await assert.rejects(downloadHttps(URL_ON_GITHUB, tempFile(t), waits), /timed out after 50ms connecting to github\.com/);
  answer = (response) => response.write('first bytes');
  await assert.rejects(
    downloadHttps(URL_ON_GITHUB, tempFile(t), { ...waits, connectTimeoutMs: 30000 }),
    /stalled after 50ms with no data from github\.com/,
  );
});
