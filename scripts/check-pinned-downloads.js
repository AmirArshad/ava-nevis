#!/usr/bin/env node
'use strict';

// Checks that every file AvaNevis downloads still exists with the pinned size and, where the
// host reports it, the pinned SHA-256. Reads headers only; no model data is downloaded.
//
//   node scripts/check-pinned-downloads.js

const fs = require('node:fs');
const path = require('node:path');
const { readPinnedFileList } = require('./lib/pinned-file-list');
const { isAllowedDownloadUrl } = require('../build/shared/download-hosts');
const { AI_MODEL_CATALOG } = require('../build/shared/model-catalog');
const catalog = require('../build/shared/transcription-engine-catalog');
const { downloadPlan } = require('../src/main/parakeet-setup');
const { downloadPlan: qwen3AsrDownloadPlan } = require('../src/main/qwen3-asr-setup');
const { downloadPlan: tinyAsrDownloadPlan } = require('../src/main/tinyasr-setup');

const ATTEMPTS = 4;
const CONCURRENCY = 8;
const TIMEOUT_MS = 30000;
// The iPhone and iPad app's copies. The desktop app never downloads them, so their lists are here
// and not under src/.
const MOBILE_LISTS = path.join(__dirname, 'model-mirrors');

function addFile(files, url, { sizeBytes, sha256 }) {
  if (!files.has(url)) files.set(url, { url, sizeBytes: Number(sizeBytes) || null, sha256: sha256 || null });
}

function collectPinnedFiles() {
  const files = new Map();
  for (const adapterId of Object.values(catalog.ADAPTERS)) {
    for (const entry of downloadPlan(catalog.loadLock(adapterId))) {
      entry.urls.forEach((url) => addFile(files, url, entry));
    }
  }
  for (const entry of [...qwen3AsrDownloadPlan(), ...tinyAsrDownloadPlan()]) {
    entry.urls.forEach((url) => addFile(files, url, entry));
  }
  (function walk(value) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.downloadUrl === 'string') {
      (value.downloadUrls || [value.downloadUrl]).forEach((url) => addFile(files, url, value));
    }
    Object.values(value).forEach(walk);
  }(AI_MODEL_CATALOG));
  for (const name of fs.readdirSync(MOBILE_LISTS).filter((file) => file.endsWith('.files.json')).sort()) {
    for (const entry of readPinnedFileList(path.join(MOBILE_LISTS, name))) addFile(files, entry.url, entry);
  }
  return [...files.values()];
}

/** Null when the response matches the pin, otherwise the reason it does not. */
function describeMismatch(file, { status, size, sha256 }) {
  if (status !== 200) return `HTTP ${status}`;
  const compareSize = Boolean(file.sizeBytes) && Number.isFinite(size);
  if (!compareSize && !(file.sha256 && sha256)) return 'the host gave neither a size nor a checksum to compare';
  if (compareSize && size !== file.sizeBytes) return `size ${size}, expected ${file.sizeBytes}`;
  if (file.sha256 && sha256 && sha256 !== file.sha256) return `SHA-256 ${sha256}, expected ${file.sha256}`;
  return null;
}

/** Undefined when the header is missing, so that a size of 0 is not taken for "no size". */
function headerSize(response, name) {
  const value = response.headers.get(name);
  return value ? Number(value) : undefined;
}

function isTemporary(status) {
  return status === 429 || status >= 500;
}

async function readHeaders(file) {
  const options = { method: 'HEAD', signal: AbortSignal.timeout(TIMEOUT_MS) };
  if (new URL(file.url).hostname === 'huggingface.co') {
    // Large files answer with a redirect whose headers carry the stored size and SHA-256.
    const response = await fetch(file.url, { ...options, redirect: 'manual', headers: { 'Accept-Encoding': 'identity' } });
    const linked = String(response.headers.get('x-linked-etag') || '').replace(/"/g, '');
    if (/^[0-9a-f]{64}$/.test(linked)) {
      return { status: 200, size: headerSize(response, 'x-linked-size'), sha256: linked };
    }
  }
  const api = new URL(file.url).hostname === 'api.github.com';
  if (api) {
    // Asset metadata; the token only raises the shared CI rate limit.
    const token = process.env.GITHUB_TOKEN;
    const response = await fetch(file.url, {
      ...options, method: 'GET', headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    const asset = response.ok ? await response.json() : {};
    return { status: response.status, size: asset.size, sha256: String(asset.digest || '').replace(/^sha256:/, '') };
  }
  const response = await fetch(file.url, { ...options, headers: { 'Accept-Encoding': 'identity' } });
  return { status: response.status, size: headerSize(response, 'content-length') };
}

async function checkFile(file) {
  if (!isAllowedDownloadUrl(file.url)) return 'not on the app download allowlist';
  for (let attempt = 1; ; attempt += 1) {
    let problem;
    let retry = true;
    try {
      const result = await readHeaders(file);
      problem = describeMismatch(file, result);
      retry = isTemporary(result.status);
    } catch (error) {
      problem = error.message;
    }
    if (!problem || !retry || attempt >= ATTEMPTS) return problem;
    await new Promise((resolve) => { setTimeout(resolve, 2000 * attempt ** 2); });
  }
}

async function main() {
  const files = collectPinnedFiles();
  const failures = [];
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < files.length) {
      const file = files[next];
      next += 1;
      const problem = await checkFile(file);
      if (problem) failures.push(`${file.url}: ${problem}`);
    }
  }));
  failures.sort().forEach((line) => console.error(`FAILED ${line}`));
  console.log(`${files.length - failures.length} of ${files.length} pinned downloads are available and unchanged.`);
  return failures.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = { checkFile, collectPinnedFiles, describeMismatch };
