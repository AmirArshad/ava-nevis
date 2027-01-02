'use strict';

// The hosts that a download may use: those of the catalog, and where they redirect to.

const { AI_MODEL_CATALOG } = require('./model-catalog');

const GITHUB_RELEASE_ASSET_PATH = /^\/repos\/[\w.-]+\/[\w.-]+\/releases\/assets\/[1-9]\d*$/;

// Explicit redirect/CDN hosts of downloadFile, which fetches every model. Each file
// is SHA-256 pinned as well. When HF/Xet rotates CDN subdomains, add the new host
// here — do not reintroduce *.hf.co / *.huggingface.co wildcards.
const DOWNLOAD_REDIRECT_HOSTS = new Set([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'files.pythonhosted.org',
  'cdn-lfs.hf.co',
  'us.aws.cdn.hf.co',
  'cdn-lfs-us-1.hf.co',
  'cdn-lfs-eu-1.hf.co',
  'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.huggingface.co',
  'cdn-lfs-eu-1.huggingface.co',
  'cas-bridge.xethub.hf.co',
  'cas-server.xethub.hf.co',
  'cas-server.xethub.huggingface.co',
  'cas-bridge.xethub.huggingface.co',
  'transfer.xethub.hf.co',
  'transfer.xethub.huggingface.co',
]);

function collectConfiguredDownloadHosts(value, hosts = new Set(), keyHint = null) {
  if (!value) {
    return hosts;
  }

  // Only collect from download-related keys. licenseUrl / releaseUrl / docs links must
  // not silently expand the download allowlist when a future catalog edit adds a new host.
  const DOWNLOAD_HOST_KEYS = new Set([
    'downloadurl',
    'url',
    'indexurl',
    'extraindexurls',
  ]);

  if (typeof value === 'string') {
    if (keyHint && DOWNLOAD_HOST_KEYS.has(keyHint) && value.startsWith('https://')) {
      try {
        hosts.add(new URL(value).hostname.toLowerCase());
      } catch (error) {
        // Validation below reports malformed configured URLs at their call sites.
      }
    }
    return hosts;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectConfiguredDownloadHosts(item, hosts, keyHint);
    }
    return hosts;
  }

  if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      collectConfiguredDownloadHosts(item, hosts, String(key || '').toLowerCase());
    }
  }

  return hosts;
}

const ALLOWED_DOWNLOAD_HOSTS = new Set([
  ...collectConfiguredDownloadHosts(AI_MODEL_CATALOG),
  ...DOWNLOAD_REDIRECT_HOSTS,
]);

function isAllowedDownloadUrl(url) {
  try {
    const parsedUrl = new URL(String(url || ''));
    if (parsedUrl.username || parsedUrl.password) {
      return false;
    }
    if (parsedUrl.hostname === 'api.github.com' && (!GITHUB_RELEASE_ASSET_PATH.test(parsedUrl.pathname) || parsedUrl.search || parsedUrl.hash)) {
      return false;
    }
    return parsedUrl.protocol === 'https:' && isAllowedDownloadHost(parsedUrl.hostname);
  } catch (error) {
    return false;
  }
}

function isAllowedDownloadHost(hostname) {
  const normalizedHostname = String(hostname || '').toLowerCase();
  // Explicit allowlist only (catalog hosts + known HF/Xet/GitHub redirect hosts).
  // Do not wildcard *.hf.co — pin mistakes should not expand blast radius.
  return ALLOWED_DOWNLOAD_HOSTS.has(normalizedHostname);
}

module.exports = {
  collectConfiguredDownloadHosts,
  isAllowedDownloadHost,
  isAllowedDownloadUrl,
};
