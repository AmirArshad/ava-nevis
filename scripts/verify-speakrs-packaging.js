#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  SPEAKRS_MODEL_PACK_ARTIFACTS,
  buildSpeakrsSourceArtifacts,
  buildSpeakrsSourceDownloadUrl,
  normalizeSpeakrsRelativePath,
  resolveContainedSpeakrsPath,
} = require('../src/ai-addon/speakrs-pack-spec');
const { isAllowedDownloadUrl } = require('../src/ai-addon/download-helpers');
const {
  assertSpeakrsCliArchitecture,
} = require('../build/prepare-resources');
const {
  inspectPackagedSpeakrsLayout,
  SPEAKRS_VALIDATE_WAV_NAME,
} = require('../src/ai-addon/speakrs-cli-integrity');
const { createModelDownloader } = require('./lib/model-download');

const REPO_ROOT = path.join(__dirname, '..');
const WAV_NAME = SPEAKRS_VALIDATE_WAV_NAME;
const REQUIRED_MODEL_PACK_PLATFORMS = Object.freeze(['darwin-arm64', 'linux-x64', 'win32-x64']);

function fail(message) {
  throw new Error(message);
}

function hashFileSha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function artifactDownloadUrl(artifact) {
  return artifact.downloadUrl || artifact.url;
}

function assertPinnedDownloadArtifact(artifact, { label } = {}) {
  const name = label || artifact.id || artifact.fileName || 'artifact';
  const url = artifactDownloadUrl(artifact);
  if (!url || typeof url !== 'string') {
    fail(`Speakrs pin is missing a download URL: ${name}`);
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch (error) {
    fail(`Speakrs pin has a malformed URL for ${name}: ${url}`);
  }
  if (parsed.protocol !== 'https:') {
    fail(`Speakrs pin must use HTTPS for ${name}: ${url}`);
  }
  if (!isAllowedDownloadUrl(url)) {
    fail(`Speakrs pin uses an unallowed download host for ${name}: ${parsed.hostname}`);
  }
  if (!artifact.fileName || typeof artifact.fileName !== 'string') {
    fail(`Speakrs pin is missing a filename for ${name}`);
  }
  const urlFileName = decodeURIComponent(path.posix.basename(parsed.pathname));
  if (urlFileName !== artifact.fileName) {
    fail(`Speakrs pin filename does not match URL for ${name}: ${urlFileName} vs ${artifact.fileName}`);
  }
  if (!/^[a-f0-9]{64}$/.test(String(artifact.sha256 || ''))) {
    fail(`Speakrs pin sha256 is invalid for ${name}`);
  }
  if (!Number.isInteger(artifact.sizeBytes) || artifact.sizeBytes <= 0) {
    fail(`Speakrs pin sizeBytes is invalid for ${name}`);
  }
}

function listReleaseChecksumArtifacts(modelPacks = SPEAKRS_MODEL_PACK_ARTIFACTS) {
  const keys = Object.keys(modelPacks).sort();
  const required = [...REQUIRED_MODEL_PACK_PLATFORMS].sort();
  if (keys.length !== required.length || keys.some((key, index) => key !== required[index])) {
    fail(`Speakrs model platforms must be exactly ${required.join(', ')}`);
  }
  const artifacts = new Map();
  for (const platform of required) {
    if (modelPacks[platform]?.transport !== 'files') {
      fail(`Speakrs direct-file model pins are missing for ${platform}`);
    }
    const files = buildSpeakrsSourceArtifacts(platform);
    if (files.length !== (platform === 'darwin-arm64' ? 67 : 9)) {
      fail(`Speakrs native model file count is invalid for ${platform}`);
    }
    for (const artifact of files) {
      assertPinnedDownloadArtifact(artifact);
      const relative = normalizeSpeakrsRelativePath(artifact.path);
      if (artifact.downloadUrl !== buildSpeakrsSourceDownloadUrl(relative)) {
        fail(`Speakrs model URL is outside the pinned upstream revision: ${relative}`);
      }
      const prior = artifacts.get(relative);
      if (prior && (prior.sha256 !== artifact.sha256 || prior.sizeBytes !== artifact.sizeBytes)) {
        fail(`Speakrs platforms disagree about the checksum or size of ${relative}`);
      }
      artifacts.set(relative, artifact);
    }
  }
  return [...artifacts.values()];
}

function unlinkIfExists(filePath) {
  if (fs.existsSync(filePath)) {
    fs.rmSync(filePath, { force: true });
  }
}

async function verifyArtifactDownload(artifact, cacheDir, download) {
  const dest = resolveContainedSpeakrsPath(cacheDir, artifact.path);
  const tempPath = `${dest}.download`;
  unlinkIfExists(tempPath);

  if (fs.existsSync(dest)) {
    const existingHash = hashFileSha256(dest);
    const existingSize = fs.statSync(dest).size;
    if (existingHash === artifact.sha256 && existingSize === artifact.sizeBytes) {
      process.stdout.write(`Cached ${artifact.fileName} already matches pin\n`);
      return dest;
    }
  }

  process.stdout.write(`Downloading ${artifact.fileName} to verify checksum...\n`);
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await download(artifactDownloadUrl(artifact), tempPath);
    const actual = hashFileSha256(tempPath);
    if (actual !== artifact.sha256) {
      fail(`Checksum mismatch for ${artifact.fileName}. Expected ${artifact.sha256}, got ${actual}.`);
    }
    const sizeBytes = fs.statSync(tempPath).size;
    if (sizeBytes !== artifact.sizeBytes) {
      fail(`Size mismatch for ${artifact.fileName}. Expected ${artifact.sizeBytes}, got ${sizeBytes}.`);
    }
    unlinkIfExists(dest);
    fs.renameSync(tempPath, dest);
  } catch (error) {
    unlinkIfExists(tempPath);
    throw error;
  }
  process.stdout.write(`Verified ${artifact.fileName} ${artifact.sha256}\n`);
  return dest;
}

function resolvePackagedResourcesRoot() {
  const macApp = path.join(REPO_ROOT, 'dist', 'mac-arm64', 'AvaNevis.app', 'Contents', 'Resources');
  const winUnpacked = path.join(REPO_ROOT, 'dist', 'win-unpacked', 'resources');
  const platformResources = {
    darwin: macApp,
    win32: winUnpacked,
    linux: path.join(REPO_ROOT, 'dist', 'linux-unpacked', 'resources'),
  };
  const resources = platformResources[process.platform];
  if (resources && fs.existsSync(resources)) return resources;
  fail('Packaged app resources were not found under dist/.');
}

function assertPackagedSpeakrsLayout(resourcesRoot = resolvePackagedResourcesRoot()) {
  const inspection = inspectPackagedSpeakrsLayout({
    platform: process.platform,
    resourcesPath: resourcesRoot,
  });
  if (!inspection.ok && inspection.kind === 'cli') {
    if (inspection.reason === 'missing') {
      fail(`Packaged speakrs-cli is missing: ${inspection.cliPath}`);
    }
    if (inspection.reason === 'empty' || inspection.reason === 'directory' || inspection.reason === 'not-a-file') {
      fail(`Packaged speakrs-cli is empty: ${inspection.cliPath}`);
    }
    if (inspection.reason === 'non-executable') {
      fail(`Packaged speakrs-cli is not executable: ${inspection.cliPath}`);
    }
    fail(`Packaged speakrs-cli failed integrity checks (${inspection.reason}): ${inspection.cliPath}`);
  }
  if (!inspection.ok) {
    if (inspection.reason === 'missing') {
      fail(`Packaged Speakrs validation fixture WAV is missing at the canonical path: ${inspection.wavPath}`);
    }
    if (inspection.reason === 'empty' || inspection.reason === 'directory' || inspection.reason === 'not-a-file') {
      fail(`Packaged Speakrs validation fixture WAV is empty: ${inspection.wavPath}`);
    }
    fail(`Packaged Speakrs validation fixture WAV failed integrity checks (${inspection.reason}): ${inspection.wavPath}`);
  }

  const cliPath = inspection.cliPath;
  const cliStat = fs.statSync(cliPath);
  if (process.platform !== 'win32' && (cliStat.mode & 0o111) === 0) {
    fail(`Packaged speakrs-cli is not executable: ${cliPath}`);
  }
  assertSpeakrsCliArchitecture(cliPath);

  const canonicalWav = inspection.wavPath;

  const duplicateCopies = [
    path.join(resourcesRoot, 'backend', 'diarization', 'fixtures', WAV_NAME),
    path.join(resourcesRoot, 'tests', 'fixtures', WAV_NAME),
  ];
  for (const extra of duplicateCopies) {
    if (fs.existsSync(extra)) {
      fail(`Packaged app must not ship a duplicate Speakrs fixture at ${extra}`);
    }
  }

  if (process.platform === 'darwin') {
    const verify = spawnSync('codesign', ['--verify', '--strict', '--verbose=2', cliPath], {
      encoding: 'utf8',
    });
    if (verify.status !== 0) {
      fail(`Packaged speakrs-cli is not codesigned: ${verify.stderr || verify.stdout}`);
    }
  }
  if (process.platform === 'win32') {
    const staleHelper = path.join(resourcesRoot, 'bin', 'audiocapture-helper');
    if (fs.existsSync(staleHelper)) {
      fail('Windows package contains stale macOS audiocapture-helper');
    }
  }
  process.stdout.write(`Packaged Speakrs layout OK (${cliPath})\n`);
  return cliPath;
}

async function verifyPinnedModelChecksums() {
  const artifacts = listReleaseChecksumArtifacts();
  const cacheDir = path.join(REPO_ROOT, '.cache', 'speakrs-pack-verify');
  fs.mkdirSync(cacheDir, { recursive: true });
  const download = createModelDownloader();
  for (const artifact of artifacts) {
    await verifyArtifactDownload(artifact, cacheDir, download);
  }
}

function assertProductRejectsTestModes(executable) {
  const cli = path.resolve(executable);
  const fixture = path.join(REPO_ROOT, 'tests', 'fixtures', WAV_NAME);
  for (const mode of ['cpu', 'cuda-fast', 'coreml-fast']) {
    const env = { ...process.env, SPEAKRS_MODE: mode, SPEAKRS_MODELS_DIR: path.dirname(fixture) };
    delete env.SPEAKRS_NUM_SPEAKERS;
    const result = spawnSync(cli, [fixture], { env, encoding: 'utf8', timeout: 30000 });
    let payload;
    try {
      payload = JSON.parse(result.stdout);
    } catch (_error) {
      fail(`Product Speakrs CLI did not return JSON when rejecting ${mode}.`);
    }
    if (!result.status || payload.success !== false || !payload.error?.includes('unsupported SPEAKRS_MODE')) {
      fail(`Product Speakrs CLI did not reject ${mode}.`);
    }
  }
  process.stdout.write('Product Speakrs CLI rejected CPU and fast modes.\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const args = new Set(argv);
  const modesAt = argv.indexOf('--check-product-modes');
  const executable = modesAt >= 0 ? argv[modesAt + 1] : null;
  // A misspelt option must not end in success with nothing checked.
  const unknown = argv.find((arg, index) => !(modesAt >= 0 && index === modesAt + 1)
    && !['--check-product-modes', '--require-binary', '--packaged', '--verify-pack-checksums'].includes(arg));
  if (unknown) fail(`Unknown option: ${unknown}`);
  if (modesAt >= 0) {
    if (!executable || executable.startsWith('--')) fail('--check-product-modes requires the built CLI path.');
    assertProductRejectsTestModes(executable);
  }
  if (args.has('--require-binary') || args.has('--packaged')) {
    assertPackagedSpeakrsLayout();
  }
  if (args.has('--verify-pack-checksums')) {
    await verifyPinnedModelChecksums();
  }
  if (args.size === 0) {
    listReleaseChecksumArtifacts();
    process.stdout.write('Speakrs catalog pins are complete.\n');
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = {
  REQUIRED_MODEL_PACK_PLATFORMS,
  assertPackagedSpeakrsLayout,
  assertPinnedDownloadArtifact,
  listReleaseChecksumArtifacts,
  verifyArtifactDownload,
  verifyPinnedModelChecksums,
};
