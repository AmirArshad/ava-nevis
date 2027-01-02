'use strict';

// Fetches the pinned files of a build. A file appears at its destination only after its
// SHA-256 was checked, so a failed or interrupted download leaves nothing that looks finished.

const fs = require('fs');
const https = require('https');
const path = require('path');
const { pipeline } = require('stream/promises');

const { verifyFileChecksum } = require('./download-manifest');

const MAX_REDIRECTS = 5;
const CONNECT_TIMEOUT_MS = 30000;
const IDLE_TIMEOUT_MS = 60000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

// The hosts of download-manifest.js, of the Parakeet wheel locks and of the source of TinyASR, and the hosts GitHub names for
// release files (https://api.github.com/meta, domains.actions_inbound). No wildcards: a new pin on a
// new host needs its entry here, and tests/js/build-download.test.js fails until it has one.
const BUILD_DOWNLOAD_HOSTS = Object.freeze([
  'download.visualstudio.microsoft.com',
  'ffmpeg.org',
  'files.pythonhosted.org',
  'github.com',
  'github-releases.githubusercontent.com',
  'nodejs.org',
  'objects.githubusercontent.com',
  'raw.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

function isBuildDownloadUrl(url) {
  const { protocol, hostname, port, username, password } = new URL(url);
  return protocol === 'https:' && !port && !username && !password && BUILD_DOWNLOAD_HOSTS.includes(hostname);
}

/** Resolves with the response once its headers are there. Later stalls destroy the response. */
function openResponse(url, { connectTimeoutMs, idleTimeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let response = null;
    const request = https.get(url, { timeout: connectTimeoutMs, signal }, (incoming) => {
      response = incoming;
      request.setTimeout(idleTimeoutMs);
      resolve(response);
    });
    request.on('timeout', () => {
      const { hostname } = new URL(url);
      const error = new Error(response
        ? `Download stalled after ${idleTimeoutMs}ms with no data from ${hostname}`
        : `Download timed out after ${connectTimeoutMs}ms connecting to ${hostname}`);
      (response || request).destroy(Object.assign(error, { code: 'ETIMEDOUT' }));
    });
    request.on('error', reject);
  });
}

/**
 * Follows redirects by hand, so every hop is checked before anything is sent to it. Messages name
 * only the host of a redirect: its address can carry a signature.
 */
async function openDownload(url, { isAllowedUrl, ...limits }) {
  let current = url;
  for (let redirects = 0; ; redirects += 1) {
    if (!isAllowedUrl(current)) {
      const { protocol, host } = new URL(current);
      throw new Error(`Refusing ${redirects ? 'redirect' : 'download'} to ${protocol}//${host} for ${url}: not an allowed download host`);
    }
    const response = await openResponse(current, limits);
    if (response.statusCode === 200) {
      return response;
    }
    response.destroy();
    if (!REDIRECT_STATUS_CODES.has(response.statusCode)) {
      const error = new Error(`Failed to download ${url}: HTTP ${response.statusCode} from ${new URL(current).host}`);
      throw Object.assign(error, { statusCode: response.statusCode });
    }
    if (!response.headers.location) {
      throw new Error(`Redirect response missing Location header for ${url}`);
    }
    if (redirects >= MAX_REDIRECTS) {
      throw new Error(`Too many redirects (max ${MAX_REDIRECTS}) while downloading ${url}`);
    }
    current = new URL(response.headers.location, current).toString();
  }
}

function createProgressLogger(totalSize) {
  let downloaded = 0;
  let nextPercent = 10;
  let nextBytes = 5 * 1024 * 1024;
  return async function* countBytes(source) {
    for await (const chunk of source) {
      downloaded += chunk.length;
      if (totalSize > 0) {
        const percent = Math.floor((downloaded / totalSize) * 100);
        if (percent >= nextPercent) {
          console.log(`  Progress: ${percent}%`);
          nextPercent = (Math.floor(percent / 10) + 1) * 10;
        }
      } else if (downloaded >= nextBytes) {
        console.log(`  Progress: ${(downloaded / (1024 * 1024)).toFixed(1)} MB`);
        nextBytes = downloaded + 5 * 1024 * 1024;
      }
      yield chunk;
    }
  };
}

/** Writes the raw bytes of an HTTPS URL to a new file. The caller checks the hash. */
async function downloadHttps(url, destination, {
  isAllowedUrl,
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  signal,
  logProgress = false,
}) {
  const response = await openDownload(url, { isAllowedUrl, connectTimeoutMs, idleTimeoutMs, signal });
  await pipeline(
    response,
    ...(logProgress ? [createProgressLogger(Number(response.headers['content-length']))] : []),
    fs.createWriteStream(destination, { flags: 'wx' }),
    { signal },
  );
}

function getBuildDownloadCachePath(download) {
  const cacheDir = process.env.AVANEVIS_DOWNLOAD_CACHE_DIR;
  if (!cacheDir || !/^[a-f0-9]{64}$/i.test(download.sha256)) {
    return null;
  }

  const archivePath = download.archiveFileName || new URL(download.url).pathname;
  const basename = path.posix.basename(archivePath.replaceAll('\\', '/'))
    .replace(/[^a-zA-Z0-9._+-]/g, '_')
    .replace(/\.+$/, '') || 'archive';
  return path.join(cacheDir, `${download.sha256.toLowerCase()}-${basename}`);
}

async function publishVerifiedDownload(download, destination, writeTo) {
  const stagingDir = await fs.promises.mkdtemp(path.join(path.dirname(destination), '.avanevis-download-'));
  const staged = path.join(stagingDir, 'archive');
  try {
    await writeTo(staged);
    // Verify the private snapshot that will be renamed, even if the source changed during copying.
    const verifiedHash = await verifyFileChecksum(staged, download);
    await fs.promises.rename(staged, destination);
    return verifiedHash;
  } finally {
    await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function restoreCachedDownload(download, cachePath, destination) {
  let entry;
  try {
    entry = await fs.promises.lstat(cachePath, { bigint: true });
    if (!entry.isFile()) {
      throw new Error('Cache entry is not a regular file');
    }

    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const input = await fs.promises.open(cachePath, O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
    try {
      const opened = await input.stat({ bigint: true });
      // Windows can report a device ID only for the open handle.
      if (!opened.isFile() || opened.ino !== entry.ino || (entry.dev !== 0n && opened.dev !== entry.dev)) {
        throw new Error('Cache entry changed before it could be opened');
      }
      await publishVerifiedDownload(download, destination, (staged) =>
        pipeline(input.createReadStream({ autoClose: false }), fs.createWriteStream(staged, { flags: 'wx' })));
    } finally {
      await input.close();
    }

    console.log(`Using verified cached download: ${download.label}`);
    return true;
  } catch (error) {
    if (entry) {
      await fs.promises.unlink(cachePath).catch(() => {});
    }
    if (error.code !== 'ENOENT') {
      console.warn(`Ignoring build download cache entry for ${download.label}: ${error.message}`);
    }
    return false;
  }
}

/** Puts a pinned file at `destination`, from the optional verified cache or from its allowed host. */
async function downloadFile(download, destination) {
  const cachePath = getBuildDownloadCachePath(download);
  if (cachePath && await restoreCachedDownload(download, cachePath, destination)) {
    return;
  }

  console.log(`Downloading: ${download.url}`);
  const verifiedHash = await publishVerifiedDownload(download, destination, (staged) =>
    downloadHttps(download.url, staged, { isAllowedUrl: isBuildDownloadUrl, logProgress: true }));
  console.log(`  Verified SHA-256: ${verifiedHash}`);
  console.log('  Download complete!\n');

  if (cachePath) {
    try {
      await fs.promises.mkdir(path.dirname(cachePath), { recursive: true });
      await publishVerifiedDownload(download, cachePath, (staged) =>
        fs.promises.copyFile(destination, staged, fs.constants.COPYFILE_EXCL));
    } catch (error) {
      console.warn(`Could not cache verified download for ${download.label}: ${error.message}`);
    }
  }
}

module.exports = {
  BUILD_DOWNLOAD_HOSTS,
  downloadFile,
  downloadHttps,
  isBuildDownloadUrl,
};
