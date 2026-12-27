#!/usr/bin/env node
'use strict';

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { listPackage } = require('@electron/asar');
const {
  readWindowsPeMachine,
  WINDOWS_PE_MACHINE_AMD64,
} = require('../src/ai-addon/speakrs-cli-integrity');
const { resolveLlamaServerBinary } = require('../src/main/history-qa-service');
const { verifyRegularNonSymlinkFile } = require('../src/main-process/system-cuda-detector');
const { readStoreLlamaCudaMajor } = require('../src/main-process/store-llama-cuda');

// Decision S1-A: the Store MSIX bundles only the CUDA 13.5 llama.cpp build.
const STORE_LLAMA_CUDA_MAJOR = 13;
const {
  findStoreParakeetTrimViolations,
  trimStoreParakeetRuntime,
} = require('../build/store-parakeet-trim');

const {
  DISTRIBUTION_MODES,
  DISTRIBUTION_MODE_MARKER_FILENAME,
  STORE_CHANNELS,
  resolveDistributionMode,
} = require('../src/main/distribution-mode');
const {
  verifyBundledParakeetRuntimeDir,
} = require('../src/main/parakeet-runtime');
const { assertNoRetiredWhisperArtifacts } = require('../build/check-packaged-transcription');
const {
  isValidCapabilityName,
} = require('app-builder-lib/out/targets/AppxCapabilities');

const REPO_ROOT = path.resolve(__dirname, '..');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');
const DEFAULT_APPX_ASSETS_DIR = path.join(REPO_ROOT, 'build', 'appx');

const MSIX_PRIVACY_POLICY_URL = 'https://avanevis.com/privacy';
const MSIX_DEFAULT_APPLICATION_ID = 'AvaNevis';
const MSIX_DEFAULT_DISPLAY_NAME = 'AvaNevis';
const MSIX_DEFAULT_BACKGROUND_COLOR = '#101214';
const MSIX_DEFAULT_LANGUAGES = Object.freeze(['en-US']);
const MSIX_DEFAULT_CAPABILITIES = Object.freeze(['runFullTrust', 'microphone']);
const MSIX_DEFAULT_MIN_VERSION = '10.0.19041.0';
const MSIX_DEFAULT_MAX_VERSION_TESTED = '10.0.26100.0';
const MSIX_DEFAULT_ARTIFACT_NAME = '${productName}-Store-${version}-${arch}.msix';
const MSIX_DEFAULT_OUTPUT_DIR = path.join('dist', 'msix');

const STORE_DISTRIBUTION_MARKER = Object.freeze({
  mode: DISTRIBUTION_MODES.STORE,
  channel: STORE_CHANNELS.MICROSOFT_STORE,
});

const MSIX_TEST_IDENTITY = Object.freeze({
  identityName: 'AvaNevis.LocalTest',
  publisher: 'CN=AvaNevisLocalTest',
  publisherDisplayName: 'AvaNevis Local Test',
  applicationId: MSIX_DEFAULT_APPLICATION_ID,
  displayName: MSIX_DEFAULT_DISPLAY_NAME,
});

const RESTRICTED_APPX_IDS = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ALLOWED_PNG_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);
const ZIP_ARCHIVE = /\.(?:zip|whl|jar|egg|npz)$/i;
const OTHER_ARCHIVE = /\.(?:asar|7z|rar|tar|tgz|txz|msix|appx|cab|msi)(?:\.(?:gz|xz|bz2|zst))?$/i;
// Copied beside each other into resources/python/parakeet, with a python314._pth of its own.
const STORE_PARAKEET_LAUNCHER_FILES = Object.freeze(['python.exe', 'python314.dll', 'python3.dll', 'msvcp140.dll',
  'msvcp140_1.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']);

// Matches app-builder-lib AppxTarget asset stems (StoreLogo, Square44x44Logo,
// Square150x150Logo, Wide310x150Logo, SmallTile, LargeTile, SplashScreen) using
// explicit scale/targetsize qualifiers so makepri.exe registers zero PRI252 duplicates.
const MSIX_REQUIRED_ASSETS = Object.freeze([
  // StoreLogo (50x50 base)
  Object.freeze({ fileName: 'StoreLogo.scale-100.png', width: 50, height: 50 }),
  Object.freeze({ fileName: 'StoreLogo.scale-125.png', width: 63, height: 63 }),
  Object.freeze({ fileName: 'StoreLogo.scale-150.png', width: 75, height: 75 }),
  Object.freeze({ fileName: 'StoreLogo.scale-200.png', width: 100, height: 100 }),
  Object.freeze({ fileName: 'StoreLogo.scale-400.png', width: 200, height: 200 }),

  // Square44x44Logo scale variants (44x44 base)
  Object.freeze({ fileName: 'Square44x44Logo.scale-100.png', width: 44, height: 44 }),
  Object.freeze({ fileName: 'Square44x44Logo.scale-125.png', width: 55, height: 55 }),
  Object.freeze({ fileName: 'Square44x44Logo.scale-150.png', width: 66, height: 66 }),
  Object.freeze({ fileName: 'Square44x44Logo.scale-200.png', width: 88, height: 88 }),
  Object.freeze({ fileName: 'Square44x44Logo.scale-400.png', width: 176, height: 176 }),

  // Square44x44Logo targetsize variants (plated + unplated)
  Object.freeze({ fileName: 'Square44x44Logo.targetsize-16.png', width: 16, height: 16 }),
  Object.freeze({ fileName: 'Square44x44Logo.targetsize-16_altform-unplated.png', width: 16, height: 16 }),
  Object.freeze({ fileName: 'Square44x44Logo.targetsize-24.png', width: 24, height: 24 }),
  Object.freeze({ fileName: 'Square44x44Logo.targetsize-24_altform-unplated.png', width: 24, height: 24 }),
  Object.freeze({ fileName: 'Square44x44Logo.targetsize-32.png', width: 32, height: 32 }),
  Object.freeze({ fileName: 'Square44x44Logo.targetsize-32_altform-unplated.png', width: 32, height: 32 }),
  Object.freeze({ fileName: 'Square44x44Logo.targetsize-48.png', width: 48, height: 48 }),
  Object.freeze({ fileName: 'Square44x44Logo.targetsize-48_altform-unplated.png', width: 48, height: 48 }),
  Object.freeze({ fileName: 'Square44x44Logo.targetsize-256.png', width: 256, height: 256 }),
  Object.freeze({ fileName: 'Square44x44Logo.targetsize-256_altform-unplated.png', width: 256, height: 256 }),

  // SmallTile (Square71x71Logo, 71x71 base)
  Object.freeze({ fileName: 'SmallTile.scale-100.png', width: 71, height: 71 }),
  Object.freeze({ fileName: 'SmallTile.scale-125.png', width: 89, height: 89 }),
  Object.freeze({ fileName: 'SmallTile.scale-150.png', width: 107, height: 107 }),
  Object.freeze({ fileName: 'SmallTile.scale-200.png', width: 142, height: 142 }),
  Object.freeze({ fileName: 'SmallTile.scale-400.png', width: 284, height: 284 }),

  // Square150x150Logo (150x150 base)
  Object.freeze({ fileName: 'Square150x150Logo.scale-100.png', width: 150, height: 150 }),
  Object.freeze({ fileName: 'Square150x150Logo.scale-125.png', width: 188, height: 188 }),
  Object.freeze({ fileName: 'Square150x150Logo.scale-150.png', width: 225, height: 225 }),
  Object.freeze({ fileName: 'Square150x150Logo.scale-200.png', width: 300, height: 300 }),
  Object.freeze({ fileName: 'Square150x150Logo.scale-400.png', width: 600, height: 600 }),

  // Wide310x150Logo (310x150 base)
  Object.freeze({ fileName: 'Wide310x150Logo.scale-100.png', width: 310, height: 150 }),
  Object.freeze({ fileName: 'Wide310x150Logo.scale-125.png', width: 388, height: 188 }),
  Object.freeze({ fileName: 'Wide310x150Logo.scale-150.png', width: 465, height: 225 }),
  Object.freeze({ fileName: 'Wide310x150Logo.scale-200.png', width: 620, height: 300 }),
  Object.freeze({ fileName: 'Wide310x150Logo.scale-400.png', width: 1240, height: 600 }),

  // LargeTile (Square310x310Logo, 310x310 base)
  Object.freeze({ fileName: 'LargeTile.scale-100.png', width: 310, height: 310 }),
  Object.freeze({ fileName: 'LargeTile.scale-125.png', width: 388, height: 388 }),
  Object.freeze({ fileName: 'LargeTile.scale-150.png', width: 465, height: 465 }),
  Object.freeze({ fileName: 'LargeTile.scale-200.png', width: 620, height: 620 }),
  Object.freeze({ fileName: 'LargeTile.scale-400.png', width: 1240, height: 1240 }),

  // SplashScreen (620x300 base)
  Object.freeze({ fileName: 'SplashScreen.scale-100.png', width: 620, height: 300 }),
  Object.freeze({ fileName: 'SplashScreen.scale-125.png', width: 775, height: 375 }),
  Object.freeze({ fileName: 'SplashScreen.scale-150.png', width: 930, height: 450 }),
  Object.freeze({ fileName: 'SplashScreen.scale-200.png', width: 1240, height: 600 }),
  Object.freeze({ fileName: 'SplashScreen.scale-400.png', width: 2480, height: 1200 }),
]);

const UNQUALIFIED_ASSET_CONFLICTS = Object.freeze([
  'StoreLogo.png',
  'Square44x44Logo.png',
  'SmallTile.png',
  'Square150x150Logo.png',
  'Wide310x150Logo.png',
  'LargeTile.png',
  'SplashScreen.png',
]);

// Prepared-resource paths pruned inside Store MSIX output before the zero-NVIDIA
// scan. Empty since ctranslate2 (and its bundled cudnn64_9.dll) left with Whisper
// in H-3; any cudnn64_9.dll now fails closed under FORBIDDEN_NVIDIA_NAME_PATTERNS.
const MSIX_PRUNED_PREPARED_RESOURCES = Object.freeze([]);

// First-party files whose names look like NVIDIA payloads, allowed strictly at
// their exact packed path and only when their SHA-256 matches the repository
// source. Empty since the Whisper CUDA loader (nvidia_dll_loader.py) was
// removed in H-4; any `nvidia_`-named file now fails closed.
const MSIX_ALLOWED_FIRST_PARTY_PATHS = Object.freeze([]);

// Forbidden NVIDIA proprietary CUDA / cuDNN / TensorRT / NCCL / driver payloads.
// Intentionally allows MIT-licensed GPU consumers (ggml-cuda.dll,
// onnxruntime_providers_cuda.dll, speakrs-cli.exe) that dynamically load the
// user-installed NVIDIA CUDA Toolkit / cuDNN 9 at runtime.
const FORBIDDEN_NVIDIA_DIR_SEGMENTS = new Set([
  'nvidia',
]);

const FORBIDDEN_NVIDIA_NAME_PATTERNS = Object.freeze([
  /^nvidia[-_]/i,
  /^cudart(?:32|64)?(?:[_.-]|$)/i,
  /^libcudart(?:\.|$)/i,
  /^cublas(?:lt)?(?:32|64)?(?:[_.-]|$)/i,
  /^libcublas(?:lt)?(?:\.|$)/i,
  /^cudnn(?:[a-z0-9_]*?)(?:32|64)?(?:[_.-]|$)/i,
  /^libcudnn(?:[a-z0-9_]*?)(?:\.|$)/i,
  /^cufft(?:w)?(?:32|64)?(?:[_.-]|$)/i,
  /^libcufft(?:w)?(?:\.|$)/i,
  /^curand(?:32|64)?(?:[_.-]|$)/i,
  /^libcurand(?:\.|$)/i,
  /^cusolver(?:mg)?(?:32|64)?(?:[_.-]|$)/i,
  /^libcusolver(?:mg)?(?:\.|$)/i,
  /^cusparse(?:lt)?(?:32|64)?(?:[_.-]|$)/i,
  /^libcusparse(?:lt)?(?:\.|$)/i,
  /^nvrtc(?:-builtins)?(?:32|64)?(?:[_.-]|$)/i,
  /^libnvrtc(?:-builtins)?(?:\.|$)/i,
  /^nvjitlink(?:32|64)?(?:[_.-]|$)/i,
  /^libnvjitlink(?:\.|$)/i,
  /^nvptxcompiler/i,
  /^libnvptxcompiler/i,
  /^nccl(?:32|64)?(?:[_.-]|$)/i,
  /^libnccl(?:\.|$)/i,
  /^(?:nvinfer|nvonnxparser|nvparsers|tensorrt)/i,
  /^lib(?:nvinfer|nvonnxparser|nvparsers|tensorrt)/i,
  /^nvcuda\.dll$/i,
  /^libcuda\.so(?:\.\d+)*$/i,
]);

function createError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function firstNonEmptyEnv(env, keys) {
  if (!env || typeof env !== 'object') {
    return null;
  }
  for (const key of keys) {
    const raw = env[key];
    if (typeof raw === 'string' && raw.trim()) {
      return { key, value: raw.trim() };
    }
  }
  return null;
}

/**
 * Convert a package.json SemVer string (`X.Y.Z`, with optional `-prerelease`
 * and/or `+build` suffixes) into a strict Microsoft Store four-part MSIX
 * version (`X.Y.Z.0`), where each numeric part is in `0..65535`.
 *
 * @param {string} version
 * @returns {string}
 */
function toMsixFourPartVersion(version) {
  if (typeof version !== 'string' || !version.trim()) {
    throw createError('MSIX_INVALID_VERSION', 'Package version must be a non-empty SemVer string.');
  }
  const trimmed = version.trim();
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(trimmed);
  if (!match) {
    throw createError(
      'MSIX_INVALID_VERSION',
      `Invalid SemVer version for MSIX conversion: "${trimmed}". Expected X.Y.Z (with optional SemVer prerelease/build metadata).`,
    );
  }
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (const part of parts) {
    if (!Number.isInteger(part) || part < 0 || part > 65535) {
      throw createError(
        'MSIX_INVALID_VERSION',
        `MSIX version segment out of valid uint16 range (0..65535) in "${trimmed}".`,
      );
    }
  }
  if (parts[0] === 0 && parts[1] === 0 && parts[2] === 0) {
    throw createError(
      'MSIX_INVALID_VERSION',
      `MSIX version "${trimmed}" cannot resolve to 0.0.0.0.`,
    );
  }
  return `${parts[0]}.${parts[1]}.${parts[2]}.0`;
}

function hasControlCharsOrPlaceholders(value) {
  return /[\x00-\x1f\x7f<>]/.test(value);
}

/**
 * Resolve and validate Microsoft Partner Center MSIX identity fields from
 * environment variables (`AVANEVIS_MSIX_*`, with `MSIX_*` aliases matching
 * docs/store/microsoft-identity.md). Fails closed if required variables are
 * missing unless `testIdentity: true` is explicitly requested.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {boolean} [options.testIdentity]
 */
function resolveMsixIdentityConfig({ env = process.env, testIdentity = false } = {}) {
  const identityNameEntry = firstNonEmptyEnv(env, ['AVANEVIS_MSIX_IDENTITY_NAME', 'MSIX_IDENTITY_NAME']);
  const publisherEntry = firstNonEmptyEnv(env, ['AVANEVIS_MSIX_PUBLISHER', 'MSIX_PUBLISHER']);
  const publisherDisplayNameEntry = firstNonEmptyEnv(env, [
    'AVANEVIS_MSIX_PUBLISHER_DISPLAY_NAME',
    'MSIX_PUBLISHER_DISPLAY_NAME',
  ]);
  const applicationIdEntry = firstNonEmptyEnv(env, ['AVANEVIS_MSIX_APPLICATION_ID', 'MSIX_APPLICATION_ID']);
  const displayNameEntry = firstNonEmptyEnv(env, ['AVANEVIS_MSIX_DISPLAY_NAME', 'MSIX_DISPLAY_NAME']);

  const missing = [];
  if (!identityNameEntry && !testIdentity) {
    missing.push('AVANEVIS_MSIX_IDENTITY_NAME (or MSIX_IDENTITY_NAME)');
  }
  if (!publisherEntry && !testIdentity) {
    missing.push('AVANEVIS_MSIX_PUBLISHER (or MSIX_PUBLISHER)');
  }
  if (!publisherDisplayNameEntry && !testIdentity) {
    missing.push('AVANEVIS_MSIX_PUBLISHER_DISPLAY_NAME (or MSIX_PUBLISHER_DISPLAY_NAME)');
  }

  if (missing.length > 0) {
    throw createError(
      'MSIX_IDENTITY_MISSING',
      `Missing required Microsoft Store MSIX identity environment variable(s): ${missing.join(', ')}. `
      + 'Capture real Partner Center values per docs/store/microsoft-identity.md, or pass --test-identity for local dry-run/sideload testing.',
      { missing },
    );
  }

  const identityName = identityNameEntry ? identityNameEntry.value : MSIX_TEST_IDENTITY.identityName;
  const publisher = publisherEntry ? publisherEntry.value : MSIX_TEST_IDENTITY.publisher;
  const publisherDisplayName = publisherDisplayNameEntry
    ? publisherDisplayNameEntry.value
    : MSIX_TEST_IDENTITY.publisherDisplayName;
  const applicationId = applicationIdEntry ? applicationIdEntry.value : MSIX_DEFAULT_APPLICATION_ID;
  const displayName = displayNameEntry ? displayNameEntry.value : MSIX_DEFAULT_DISPLAY_NAME;
  const usedTestIdentity = Boolean(
    testIdentity && (!identityNameEntry || !publisherEntry || !publisherDisplayNameEntry),
  );

  if (
    identityName.length < 3
    || identityName.length > 50
    || !/^[A-Za-z0-9.-]+$/.test(identityName)
    || RESTRICTED_APPX_IDS.has(identityName.toUpperCase())
  ) {
    throw createError(
      'MSIX_IDENTITY_INVALID',
      `Invalid MSIX identityName "${identityName}". Must be 3-50 chars of [A-Za-z0-9.-] and not a Windows reserved device name.`,
    );
  }

  if (hasControlCharsOrPlaceholders(publisher) || !/^CN=[^,=\s][^]*$/i.test(publisher)) {
    throw createError(
      'MSIX_IDENTITY_INVALID',
      `Invalid MSIX publisher "${publisher}". Must be an X.509 distinguished name starting with "CN=" and contain no placeholder brackets.`,
    );
  }

  if (
    !publisherDisplayName
    || publisherDisplayName.length > 256
    || hasControlCharsOrPlaceholders(publisherDisplayName)
  ) {
    throw createError(
      'MSIX_IDENTITY_INVALID',
      `Invalid MSIX publisherDisplayName "${publisherDisplayName}". Must be 1-256 characters with no placeholder brackets.`,
    );
  }

  if (
    applicationId.length < 1
    || applicationId.length > 64
    || !/^([A-Za-z][A-Za-z0-9]*)(\.[A-Za-z][A-Za-z0-9]*)*$/.test(applicationId)
    || RESTRICTED_APPX_IDS.has(applicationId.toUpperCase())
  ) {
    throw createError(
      'MSIX_IDENTITY_INVALID',
      `Invalid MSIX applicationId "${applicationId}". Must be 1-64 dot-separated alphanumeric identifiers starting with an ASCII letter.`,
    );
  }

  if (!displayName || displayName.length > 256 || hasControlCharsOrPlaceholders(displayName)) {
    throw createError(
      'MSIX_IDENTITY_INVALID',
      `Invalid MSIX displayName "${displayName}". Must be 1-256 characters with no placeholder brackets.`,
    );
  }

  return {
    identityName,
    publisher,
    publisherDisplayName,
    applicationId,
    displayName,
    isTestIdentity: usedTestIdentity,
  };
}

function inspectPngBuffer(buffer, label = 'image.png') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 33) {
    throw createError('MSIX_ASSET_INVALID', `PNG asset is empty or truncated: ${label}`);
  }
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw createError('MSIX_ASSET_INVALID', `Asset is not a valid PNG file: ${label}`);
  }
  const ihdrLength = buffer.readUInt32BE(8);
  const ihdrType = buffer.subarray(12, 16).toString('ascii');
  if (ihdrType !== 'IHDR' || ihdrLength !== 13) {
    throw createError('MSIX_ASSET_INVALID', `PNG asset has an invalid IHDR chunk: ${label}`);
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const chunks = [];
  let offset = 8;
  let sawIend = false;
  while (offset + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    const nextOffset = offset + 12 + length;
    if (nextOffset > buffer.length) {
      throw createError('MSIX_ASSET_INVALID', `PNG asset has a truncated chunk (${type}): ${label}`);
    }
    chunks.push(type);
    offset = nextOffset;
    if (type === 'IEND') {
      sawIend = true;
      break;
    }
  }
  if (!sawIend || offset !== buffer.length) {
    throw createError('MSIX_ASSET_INVALID', `PNG asset must end with its IEND chunk: ${label}`);
  }
  const forbiddenChunks = chunks.filter((chunk) => !ALLOWED_PNG_CHUNKS.has(chunk));
  return {
    width,
    height,
    chunks,
    forbiddenChunks,
  };
}

/**
 * Verify every required MSIX visual asset under `appxDir` exists as a non-symlink
 * PNG with exact expected pixel dimensions, zero metadata chunks, and zero
 * unqualified filename collisions that would trigger makepri PRI252 errors.
 *
 * @param {string} [appxDir]
 * @param {object} [options]
 */
function verifyMsixVisualAssets(appxDir = DEFAULT_APPX_ASSETS_DIR, { fsModule = fs } = {}) {
  let dirStat;
  try {
    dirStat = fsModule.lstatSync(appxDir);
  } catch (_error) {
    throw createError('MSIX_ASSETS_MISSING', `MSIX visual assets directory does not exist: ${appxDir}`);
  }
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw createError('MSIX_ASSETS_MISSING', `MSIX visual assets path is not a regular directory: ${appxDir}`);
  }

  for (const conflictName of UNQUALIFIED_ASSET_CONFLICTS) {
    const conflictPath = path.join(appxDir, conflictName);
    if (fsModule.lstatSync(conflictPath, { throwIfNoEntry: false })) {
      throw createError(
        'MSIX_ASSET_CONFLICT',
        `Unqualified MSIX asset "${conflictName}" conflicts with explicit .scale-100.png qualifiers under makepri.exe.`,
      );
    }
  }

  const expectedFiles = new Set(MSIX_REQUIRED_ASSETS.map(({ fileName }) => fileName));
  for (const fileName of fsModule.readdirSync(appxDir)) {
    if (!expectedFiles.has(fileName)) {
      throw createError('MSIX_ASSET_INVALID', `Unexpected MSIX visual asset: ${fileName}`);
    }
  }

  const verified = [];
  for (const spec of MSIX_REQUIRED_ASSETS) {
    const filePath = path.join(appxDir, spec.fileName);
    let stat;
    try {
      stat = fsModule.lstatSync(filePath);
    } catch (_error) {
      throw createError('MSIX_ASSET_MISSING', `Required MSIX visual asset is missing: ${spec.fileName}`);
    }
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      throw createError('MSIX_ASSET_INVALID', `Required MSIX visual asset must be a regular non-symlink file: ${spec.fileName}`);
    }
    const info = inspectPngBuffer(fsModule.readFileSync(filePath), spec.fileName);
    if (info.width !== spec.width || info.height !== spec.height) {
      throw createError(
        'MSIX_ASSET_DIMENSION_MISMATCH',
        `MSIX visual asset ${spec.fileName} has dimensions ${info.width}x${info.height}, expected ${spec.width}x${spec.height}.`,
      );
    }
    if (info.forbiddenChunks.length > 0) {
      throw createError(
        'MSIX_ASSET_METADATA_FORBIDDEN',
        `MSIX visual asset ${spec.fileName} contains unstripped PNG metadata chunk(s): ${info.forbiddenChunks.join(', ')}.`,
      );
    }
    verified.push({
      fileName: spec.fileName,
      width: info.width,
      height: info.height,
      sizeBytes: stat.size,
    });
  }

  return {
    ok: true,
    count: verified.length,
    assets: verified,
  };
}

function isContainedRealPath(rootRealPath, candidateRealPath) {
  const rel = path.relative(rootRealPath, candidateRealPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function matchesForbiddenNvidiaName(entryName) {
  const normalized = String(entryName || '').trim();
  if (!normalized) {
    return false;
  }
  return FORBIDDEN_NVIDIA_NAME_PATTERNS.some((pattern) => pattern.test(normalized));
}

function inspectArchiveEntries(names, archivePath, violations) {
  for (const name of names) {
    const segments = name.split(/[\\/]+/).filter(Boolean);
    if (segments.some((segment) => matchesForbiddenNvidiaName(segment)
      || FORBIDDEN_NVIDIA_DIR_SEGMENTS.has(segment.toLowerCase()))) {
      violations.push(`${archivePath}:${name}`);
      continue;
    }
    const base = segments.at(-1);
    if (ZIP_ARCHIVE.test(base) || OTHER_ARCHIVE.test(base)) {
      throw createError('MSIX_UNINSPECTED_ARCHIVE', `Nested archive in Store resources: ${archivePath}:${name}`);
    }
  }
}

/**
 * Recursively scan `dirPath` and fail closed if any symlink, out-of-root escape,
 * or forbidden NVIDIA CUDA/cuDNN/TensorRT/NCCL/driver payload is present.
 *
 * @param {string} dirPath
 * @param {object} [options]
 */
function assertNoForbiddenNvidiaPayload(dirPath, { fsModule = fs, ignoreRelativePaths = null } = {}) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw createError('MSIX_SCAN_INVALID_ROOT', 'Scan directory path is required.');
  }
  const normalizedIgnoreSet = ignoreRelativePaths
    ? new Set([...ignoreRelativePaths].map((rel) => String(rel || '').replace(/\\/g, '/').toLowerCase()))
    : null;
  let rootLstat;
  try {
    rootLstat = fsModule.lstatSync(dirPath);
  } catch (_error) {
    throw createError('MSIX_SCAN_INVALID_ROOT', `Scan directory does not exist: ${dirPath}`);
  }
  if (!rootLstat || rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw createError('MSIX_SCAN_INVALID_ROOT', `Scan root must be a regular non-symlink directory: ${dirPath}`);
  }
  const realRoot = path.resolve(fsModule.realpathSync(dirPath));

  const violations = [];
  let scannedFiles = 0;
  let scannedDirs = 0;
  const queue = [dirPath];

  while (queue.length > 0) {
    const current = queue.shift();
    const realCurrent = path.resolve(fsModule.realpathSync(current));
    if (!isContainedRealPath(realRoot, realCurrent)) {
      throw createError(
        'MSIX_FORBIDDEN_SYMLINK',
        `Staged directory escaped staging root: ${current}`,
      );
    }
    const entries = fsModule
      .readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      const relPosix = path.relative(dirPath, fullPath).split(path.sep).join('/');
      const lstat = fsModule.lstatSync(fullPath);

      if (lstat.isSymbolicLink()) {
        throw createError(
          'MSIX_FORBIDDEN_SYMLINK',
          `Staged MSIX resource tree must not contain symbolic links: ${relPosix}`,
          { path: relPosix },
        );
      }

      const realEntry = path.resolve(fsModule.realpathSync(fullPath));
      if (!isContainedRealPath(realRoot, realEntry)) {
        throw createError(
          'MSIX_FORBIDDEN_SYMLINK',
          `Staged MSIX resource entry resolves outside root: ${relPosix}`,
          { path: relPosix },
        );
      }

      if (lstat.isDirectory()) {
        scannedDirs += 1;
        if (
          FORBIDDEN_NVIDIA_DIR_SEGMENTS.has(entry.name.toLowerCase())
          || matchesForbiddenNvidiaName(entry.name)
        ) {
          violations.push(relPosix);
        }
        queue.push(fullPath);
        continue;
      }

      if (!lstat.isFile()) {
        throw createError(
          'MSIX_FORBIDDEN_SYMLINK',
          `Staged MSIX resource tree contains a non-regular file entry: ${relPosix}`,
          { path: relPosix },
        );
      }

      scannedFiles += 1;
      const lowerRelPosix = relPosix.toLowerCase();
      if (normalizedIgnoreSet && normalizedIgnoreSet.has(lowerRelPosix)) {
        continue;
      }
      if (matchesForbiddenNvidiaName(entry.name)) {
        violations.push(relPosix);
      } else if (lowerRelPosix === 'app.asar' || lowerRelPosix === 'resources/app.asar') {
        inspectArchiveEntries(listPackage(fullPath), relPosix, violations);
      } else if (ZIP_ARCHIVE.test(entry.name)) {
        const archive = new AdmZip(fsModule.readFileSync(fullPath));
        inspectArchiveEntries(archive.getEntries().map((member) => member.rawEntryName.toString()), relPosix, violations);
      } else if (OTHER_ARCHIVE.test(entry.name)) {
        throw createError('MSIX_UNINSPECTED_ARCHIVE', `Unsupported archive in Store resources: ${relPosix}`);
      }
    }
  }

  if (violations.length > 0) {
    const preview = violations.slice(0, 10).join(', ');
    const suffix = violations.length > 10 ? ` (+${violations.length - 10} more)` : '';
    throw createError(
      'MSIX_FORBIDDEN_NVIDIA_PAYLOAD',
      `Forbidden NVIDIA proprietary CUDA/cuDNN payload detected in Store staging tree (${violations.length}): ${preview}${suffix}`,
      { violations },
    );
  }

  return {
    ok: true,
    scannedFiles,
    scannedDirs,
  };
}

/**
 * Write `distribution-mode.json` for Microsoft Store builds into `targetDir`
 * and verify it round-trips through `resolveDistributionMode`.
 *
 * @param {string} targetDir
 * @param {object} [options]
 * @returns {string}
 */
function writeStoreDistributionModeFile(targetDir, { fsModule = fs } = {}) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) {
    throw createError('MSIX_STAGING_ERROR', 'Target directory for distribution-mode.json is required.');
  }
  fsModule.mkdirSync(targetDir, { recursive: true });
  const filePath = path.join(targetDir, DISTRIBUTION_MODE_MARKER_FILENAME);
  const payload = `${JSON.stringify(STORE_DISTRIBUTION_MARKER, null, 2)}\n`;
  fsModule.writeFileSync(filePath, payload, 'utf8');

  const resolved = resolveDistributionMode({
    isPackaged: true,
    platform: 'win32',
    env: {},
    processFlags: { windowsStore: false, mas: false },
    resourcesPath: targetDir,
    fsModule,
  });
  if (
    !resolved.isStoreBuild
    || resolved.distributionMode !== DISTRIBUTION_MODES.STORE
    || resolved.storeChannel !== STORE_CHANNELS.MICROSOFT_STORE
    || resolved.allowsRuntimeCodeDownload !== false
    || resolved.allowsSelfUpdate !== false
  ) {
    throw createError(
      'MSIX_DISTRIBUTION_MARKER_INVALID',
      'Written distribution-mode.json did not round-trip to Microsoft Store distribution capabilities.',
    );
  }

  return filePath;
}

function copyRegularDirectoryStrict(sourceDir, destinationDir, { fsModule = fs, label = 'runtime' } = {}) {
  let srcLstat;
  try {
    srcLstat = fsModule.lstatSync(sourceDir);
  } catch (_error) {
    throw createError('MSIX_RUNTIME_SOURCE_MISSING', `Store ${label} source directory does not exist: ${sourceDir}`);
  }
  if (!srcLstat || srcLstat.isSymbolicLink() || !srcLstat.isDirectory()) {
    throw createError('MSIX_RUNTIME_SOURCE_INVALID', `Store ${label} source must be a regular non-symlink directory: ${sourceDir}`);
  }
  const realSourceRoot = path.resolve(fsModule.realpathSync(sourceDir));
  const realDestinationDir = path.join(
    fsModule.realpathSync(path.dirname(destinationDir)),
    path.basename(destinationDir),
  );
  if (isContainedRealPath(realSourceRoot, realDestinationDir)) {
    throw createError('MSIX_STAGING_ERROR', `Store ${label} staging must be outside its source directory.`);
  }
  fsModule.mkdirSync(destinationDir);

  let copiedFiles = 0;
  const stack = [{ src: sourceDir, dest: destinationDir }];
  while (stack.length > 0) {
    const { src, dest } = stack.pop();
    const entries = fsModule
      .readdirSync(src, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);
      const relPosix = path.relative(sourceDir, srcPath).split(path.sep).join('/');
      const lstat = fsModule.lstatSync(srcPath);

      if (lstat.isSymbolicLink()) {
        throw createError(
          'MSIX_FORBIDDEN_SYMLINK',
          `Store ${label} source must not contain symbolic links: ${relPosix}`,
          { path: relPosix },
        );
      }

      const realEntry = path.resolve(fsModule.realpathSync(srcPath));
      if (!isContainedRealPath(realSourceRoot, realEntry)) {
        throw createError(
          'MSIX_FORBIDDEN_SYMLINK',
          `Store ${label} source entry resolves outside root: ${relPosix}`,
          { path: relPosix },
        );
      }

      if (lstat.isDirectory()) {
        fsModule.mkdirSync(destPath, { recursive: true });
        stack.push({ src: srcPath, dest: destPath });
      } else if (lstat.isFile()) {
        fsModule.copyFileSync(srcPath, destPath);
        copiedFiles += 1;
      } else {
        throw createError(
          'MSIX_FORBIDDEN_SYMLINK',
          `Store ${label} source contains a non-regular file entry: ${relPosix}`,
          { path: relPosix },
        );
      }
    }
  }

  if (copiedFiles === 0) {
    throw createError('MSIX_RUNTIME_SOURCE_EMPTY', `Store ${label} source directory is empty: ${sourceDir}`);
  }
  return copiedFiles;
}

function verifyStagedLlamaCppRuntimeDir(llamaCppDir, { fsModule = fs } = {}) {
  let realLlamaRoot;
  try {
    realLlamaRoot = path.resolve(fsModule.realpathSync(llamaCppDir));
  } catch (error) {
    throw createError('MSIX_LLAMA_RUNTIME_INVALID', `Store llama.cpp runtime directory is missing or unreadable: ${error.message}`);
  }
  const realExtractRoot = path.join(realLlamaRoot, 'extract');
  const requiredNames = ['llama-cli.exe', 'llama-server.exe', 'ggml-cuda.dll'];
  const hasRootBinary = requiredNames.some((name) => fsModule.existsSync(path.join(realLlamaRoot, name)));
  const hasExtractBinary = requiredNames.some((name) => fsModule.existsSync(path.join(realExtractRoot, name)));
  if (hasRootBinary && hasExtractBinary) {
    throw createError(
      'MSIX_LLAMA_RUNTIME_INVALID',
      'Store llama.cpp runtime must not mix root and extract/ binaries.',
    );
  }
  const options = {
    runtimeDir: llamaCppDir,
    platform: 'win32',
    fsModule,
    pathModule: path,
    bundledRuntime: true,
  };
  const server = resolveLlamaServerBinary(options);
  if (server.mode !== 'server') {
    throw createError(
      'MSIX_LLAMA_RUNTIME_INVALID',
      'The Store llama.cpp runtime must include llama-cli.exe and llama-server.exe in the same directory.',
    );
  }
  const realWorkingDir = path.resolve(fsModule.realpathSync(server.workingDir));
  if (realWorkingDir !== realLlamaRoot && realWorkingDir !== realExtractRoot) {
    throw createError(
      'MSIX_LLAMA_RUNTIME_INVALID',
      'Store llama.cpp binaries must reside directly under llama-cpp/ or llama-cpp/extract/.',
    );
  }
  const executablePath = path.join(server.workingDir, 'llama-cli.exe');
  const serverExecutablePath = server.executablePath;
  const stack = [realLlamaRoot];
  try {
    while (stack.length > 0) {
      const current = stack.pop();
      for (const entry of fsModule.readdirSync(current, { withFileTypes: true })) {
        const fullPath = path.join(current, entry.name);
        const lstat = fsModule.lstatSync(fullPath);
        if (lstat.isSymbolicLink()) {
          throw new Error(`Symbolic link is not allowed in Store llama.cpp runtime: ${entry.name}`);
        }
        if (lstat.isDirectory()) {
          stack.push(fullPath);
          continue;
        }
        if (lstat.isFile() && /\.(?:exe|dll|pyd)$/i.test(entry.name)) {
          if (readWindowsPeMachine(fullPath, fsModule) !== WINDOWS_PE_MACHINE_AMD64) {
            throw new Error(`Expected a Windows x64 binary: ${entry.name}`);
          }
        }
      }
    }
  } catch (error) {
    throw createError('MSIX_LLAMA_RUNTIME_INVALID', `Invalid Store llama.cpp binary: ${error.message}`);
  }
  const backendPath = path.join(server.workingDir, 'ggml-cuda.dll');
  const backend = verifyRegularNonSymlinkFile(backendPath, { fsModule, containingDir: server.workingDir });
  const cudaMajor = backend.ok ? readStoreLlamaCudaMajor(backend.path, fsModule) : null;
  if (!cudaMajor) {
    throw createError('MSIX_LLAMA_RUNTIME_INVALID', 'Store ggml-cuda.dll must have valid, unambiguous CUDA 13 imports.');
  }
  // Decision S1-A: the Store bundles the CUDA 13.5 llama.cpp build only.
  if (cudaMajor !== STORE_LLAMA_CUDA_MAJOR) {
    throw createError('MSIX_LLAMA_RUNTIME_INVALID', `Store ggml-cuda.dll must be the CUDA ${STORE_LLAMA_CUDA_MAJOR} build; found CUDA ${cudaMajor} imports.`);
  }
  return { executablePath, serverExecutablePath, cudaMajor };
}

function verifyStagedParakeetRuntimeDir(parakeetDir, expectedPythonAbi, fsModule) {
  const inspection = verifyBundledParakeetRuntimeDir(parakeetDir, { expectedPythonAbi, fsModule });
  for (const moduleName of ['onnx_asr', 'onnxruntime']) {
    const entry = path.join(parakeetDir, moduleName, '__init__.py');
    if (!fsModule.existsSync(entry) || !fsModule.statSync(entry).isFile()) {
      throw createError('MSIX_PARAKEET_RUNTIME_INVALID', `Store Parakeet runtime is missing the ${moduleName} package.`);
    }
  }
  // Store build-time trims (build/store-parakeet-trim.js) must hold in staged and packed output.
  const trimViolations = findStoreParakeetTrimViolations(parakeetDir);
  if (trimViolations.length > 0) {
    throw createError(
      'MSIX_PARAKEET_RUNTIME_INVALID',
      `Store Parakeet runtime still carries pruned build-time payload (${trimViolations.length}): ${trimViolations.slice(0, 5).join('; ')}`,
      { violations: trimViolations },
    );
  }
  return inspection;
}

/**
 * Stage trimmed Store runtimes under `<stagingRoot>/runtimes/` and check
 * the staged files before they are copied into the app package.
 */
function stageStoreRuntimes({
  stagingRoot,
  llamaCppSourceDir,
  parakeetSourceDir,
  expectedPythonAbi = 'cp314',
  fsModule = fs,
} = {}) {
  if (!stagingRoot || typeof stagingRoot !== 'string') {
    throw createError('MSIX_STAGING_ERROR', 'stagingRoot is required to stage Store runtimes.');
  }
  if (!llamaCppSourceDir || !parakeetSourceDir) {
    throw createError(
      'MSIX_RUNTIME_SOURCE_MISSING',
      'Both --llama-cpp-dir (AVANEVIS_MSIX_LLAMA_CPP_DIR) and --parakeet-dir (AVANEVIS_MSIX_PARAKEET_DIR) are required for Store runtime staging.',
    );
  }

  const runtimesRoot = path.join(stagingRoot, 'runtimes');
  const llamaCppDir = path.join(runtimesRoot, 'llama-cpp');
  const parakeetDir = path.join(runtimesRoot, 'parakeet');

  fsModule.mkdirSync(runtimesRoot);
  copyRegularDirectoryStrict(llamaCppSourceDir, llamaCppDir, { fsModule, label: 'llama.cpp' });
  copyRegularDirectoryStrict(parakeetSourceDir, parakeetDir, { fsModule, label: 'Parakeet' });
  // Trim the staged copy only; the operator's source directory stays untouched.
  const parakeetTrim = trimStoreParakeetRuntime(parakeetDir);

  const scan = assertNoForbiddenNvidiaPayload(runtimesRoot, { fsModule });
  const llamaInspection = verifyStagedLlamaCppRuntimeDir(llamaCppDir, { fsModule });
  const parakeetInspection = verifyStagedParakeetRuntimeDir(parakeetDir, expectedPythonAbi, fsModule);

  return {
    runtimesRoot,
    llamaCppDir,
    parakeetDir,
    scannedFiles: scan.scannedFiles,
    scannedDirs: scan.scannedDirs,
    llamaExecutablePath: llamaInspection.executablePath,
    llamaServerExecutablePath: llamaInspection.serverExecutablePath,
    llamaCudaMajor: llamaInspection.cudaMajor,
    parakeetFileCount: parakeetInspection.fileCount,
    parakeetTrim: parakeetTrim.map(({ label, removed, bytes }) => ({ label, removedPaths: removed.length, bytes })),
  };
}

/**
 * Build an isolated electron-builder configuration for the Windows Store MSIX
 * (`appx`) target without modifying `package.json` or touching direct NSIS config.
 *
 * @param {object} options
 */
function writeMsixEmptyBaseConfigFile(stagingRoot, { fsModule = fs } = {}) {
  const baseConfigPath = path.join(stagingRoot, 'electron-builder-msix-base.json');
  fsModule.mkdirSync(stagingRoot, { recursive: true });
  fsModule.writeFileSync(baseConfigPath, '{}\n', 'utf8');
  return baseConfigPath;
}

function buildMsixElectronBuilderConfig({
  packageJson,
  identity,
  stagingRoot,
  outputDir = MSIX_DEFAULT_OUTPUT_DIR,
  includeStagedRuntimes = true,
  afterPackHook = 'build/after-pack.js',
  capabilities = MSIX_DEFAULT_CAPABILITIES,
  languages = MSIX_DEFAULT_LANGUAGES,
  baseConfigPath = null,
} = {}) {
  if (!packageJson || typeof packageJson !== 'object') {
    throw createError('MSIX_CONFIG_INVALID', 'packageJson object is required.');
  }
  if (!identity || typeof identity !== 'object') {
    throw createError('MSIX_CONFIG_INVALID', 'Resolved MSIX identity config is required.');
  }
  if (!stagingRoot || typeof stagingRoot !== 'string') {
    throw createError('MSIX_CONFIG_INVALID', 'stagingRoot path is required.');
  }

  const msixVersion = toMsixFourPartVersion(packageJson.version);

  const normalizedCapabilities = [...new Set(Array.isArray(capabilities) ? capabilities : [])];
  if (!normalizedCapabilities.includes('runFullTrust')) {
    normalizedCapabilities.unshift('runFullTrust');
  }
  for (const cap of normalizedCapabilities) {
    if (!isValidCapabilityName(cap)) {
      throw createError('MSIX_CAPABILITY_INVALID', `Unsupported electron-builder AppX capability: ${cap}`);
    }
  }

  const normalizedLanguages = (Array.isArray(languages) && languages.length > 0 ? languages : MSIX_DEFAULT_LANGUAGES)
    .map((lang) => String(lang || '').trim())
    .filter(Boolean);

  const winExtraResources = [
    {
      from: path.join(stagingRoot, DISTRIBUTION_MODE_MARKER_FILENAME),
      to: DISTRIBUTION_MODE_MARKER_FILENAME,
    },
  ];
  if (includeStagedRuntimes) {
    winExtraResources.push(
      {
        from: path.join(stagingRoot, 'runtimes', 'llama-cpp'),
        to: 'runtimes/llama-cpp',
        filter: ['**/*'],
      },
      {
        from: path.join(stagingRoot, 'runtimes', 'parakeet'),
        to: 'runtimes/parakeet',
        filter: ['**/*'],
      },
    );
  }

  // Only verified app-builder-lib AppXOptions schema keys (additionalProperties: false).
  const appx = {
    identityName: identity.identityName,
    publisher: identity.publisher,
    publisherDisplayName: identity.publisherDisplayName,
    applicationId: identity.applicationId,
    displayName: identity.displayName,
    backgroundColor: MSIX_DEFAULT_BACKGROUND_COLOR,
    languages: normalizedLanguages,
    showNameOnTiles: true,
    addAutoLaunchExtension: false,
    electronUpdaterAware: false,
    setBuildNumber: false,
    capabilities: normalizedCapabilities,
    minVersion: MSIX_DEFAULT_MIN_VERSION,
    maxVersionTested: MSIX_DEFAULT_MAX_VERSION_TESTED,
    artifactName: MSIX_DEFAULT_ARTIFACT_NAME,
    publish: null,
  };

  const baseBuild = baseConfigPath && packageJson && packageJson.build && typeof packageJson.build === 'object'
    ? JSON.parse(JSON.stringify(packageJson.build))
    : {};
  const baseWin = baseBuild.win && typeof baseBuild.win === 'object' ? { ...baseBuild.win } : {};
  const baseDirectories = baseBuild.directories && typeof baseBuild.directories === 'object'
    ? { ...baseBuild.directories }
    : {};

  // When baseConfigPath points to an empty JSON file (always set by runMsixBuild),
  // clone package.json's build config and override win.extraResources/win.target
  // wholesale so electron-builder does not array-concatenate package.json's
  // direct-only win.extraResources (such as runtimes/parakeet-base) into MSIX.
  const builderConfig = {
    ...baseBuild,
    ...(baseConfigPath ? { extends: baseConfigPath } : {}),
    publish: null,
    compression: 'normal',
    afterPack: afterPackHook,
    directories: {
      ...baseDirectories,
      buildResources: 'build',
      output: outputDir,
    },
    win: {
      ...baseWin,
      target: [
        {
          target: 'appx',
          arch: ['x64'],
        },
      ],
      icon: 'build/icon.ico',
      extraResources: winExtraResources,
    },
    appx,
  };

  return {
    msixVersion,
    privacyPolicyUrl: MSIX_PRIVACY_POLICY_URL,
    identity,
    builderConfig,
  };
}

function pruneStorePreparedResources(resourcesPath, { fsModule = fs } = {}) {
  let rootLstat;
  try {
    rootLstat = fsModule.lstatSync(resourcesPath);
  } catch (_error) {
    throw createError('MSIX_SCAN_INVALID_ROOT', `Store resources directory does not exist: ${resourcesPath}`);
  }
  if (!rootLstat || rootLstat.isSymbolicLink()) {
    throw createError(
      'MSIX_FORBIDDEN_SYMLINK',
      `Store resources directory must not be a symbolic link: ${resourcesPath}`,
    );
  }
  if (!rootLstat.isDirectory()) {
    throw createError('MSIX_SCAN_INVALID_ROOT', `Store resources root must be a directory: ${resourcesPath}`);
  }
  const realResourcesRoot = path.resolve(fsModule.realpathSync(resourcesPath));
  const pruned = [];
  for (const relPosix of MSIX_PRUNED_PREPARED_RESOURCES) {
    const targetPath = path.join(resourcesPath, ...relPosix.split('/'));
    let lstat;
    try {
      lstat = fsModule.lstatSync(targetPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) {
      throw createError(
        'MSIX_FORBIDDEN_SYMLINK',
        `Expected a regular non-symlink file to prune in Store resources: ${relPosix}`,
        { path: relPosix },
      );
    }
    const realTarget = path.resolve(fsModule.realpathSync(targetPath));
    if (!isContainedRealPath(realResourcesRoot, realTarget)) {
      throw createError(
        'MSIX_FORBIDDEN_SYMLINK',
        `Store prune target resolves outside resources root: ${relPosix}`,
        { path: relPosix },
      );
    }
    fsModule.unlinkSync(targetPath);
    pruned.push(relPosix);
  }
  return pruned;
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function verifyAllowedFirstPartyFiles(appOutDir, { fsModule = fs, repoRoot = REPO_ROOT } = {}) {
  for (const relPosix of MSIX_ALLOWED_FIRST_PARTY_PATHS) {
    const packedPath = path.join(appOutDir, ...relPosix.split('/'));
    let packedLstat;
    try {
      packedLstat = fsModule.lstatSync(packedPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    if (!packedLstat || packedLstat.isSymbolicLink() || !packedLstat.isFile()) {
      throw createError(
        'MSIX_FORBIDDEN_SYMLINK',
        `Allowed first-party Store path must be a regular non-symlink file: ${relPosix}`,
        { path: relPosix },
      );
    }
    const repoRel = relPosix.replace(/^resources\//, '');
    const sourcePath = path.join(repoRoot, ...repoRel.split('/'));
    const expectedHash = sha256Buffer(fsModule.readFileSync(sourcePath));
    const actualHash = sha256Buffer(fsModule.readFileSync(packedPath));
    if (actualHash !== expectedHash) {
      throw createError(
        'MSIX_FORBIDDEN_NVIDIA_PAYLOAD',
        `Packed first-party allowlisted file failed SHA-256 integrity check against source: ${relPosix}`,
        { path: relPosix, expectedHash, actualHash },
      );
    }
  }
}

/**
 * Create an `afterPack` hook for MSIX builds that preserves `build/after-pack.js`
 * (Speakrs raw-byte integrity refresh + inspection), confirms the Store
 * `distribution-mode.json` marker is present inside packed resources, prunes
 * Store-excluded wheel shims inside the packed output, and enforces zero
 * forbidden NVIDIA payloads right before `makeappx.exe` runs.
 */
function createMsixAfterPackHook({
  baseAfterPack = require('../build/after-pack'),
  fsModule = fs,
  repoRoot = REPO_ROOT,
} = {}) {
  return async function msixAfterPack(context) {
    const manifestPath = await baseAfterPack(
      context ? { ...context, deferRetiredWhisperArtifactCheck: true } : context,
    );
    if (!context || context.electronPlatformName !== 'win32') {
      return manifestPath;
    }

    const resourcesPath = path.join(context.appOutDir, 'resources');
    const resolved = resolveDistributionMode({
      isPackaged: true,
      platform: 'win32',
      env: {},
      processFlags: { windowsStore: false, mas: false },
      resourcesPath,
      fsModule,
    });
    if (!resolved.isStoreBuild || resolved.storeChannel !== STORE_CHANNELS.MICROSOFT_STORE) {
      throw createError(
        'MSIX_DISTRIBUTION_MARKER_INVALID',
        `msixAfterPack: packed resources missing valid Microsoft Store distribution-mode.json at ${resourcesPath}`,
      );
    }

    pruneStorePreparedResources(resourcesPath, { fsModule });
    const forbiddenParakeetBase = path.join(resourcesPath, 'runtimes', 'parakeet-base');
    let hasForbiddenParakeetBase = false;
    try {
      fsModule.lstatSync(forbiddenParakeetBase);
      hasForbiddenParakeetBase = true;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        throw error;
      }
    }
    if (hasForbiddenParakeetBase) {
      throw createError(
        'MSIX_PARAKEET_RUNTIME_INVALID',
        `msixAfterPack: Store MSIX must not ship direct-only runtimes/parakeet-base (${forbiddenParakeetBase}).`,
      );
    }
    assertNoForbiddenNvidiaPayload(context.appOutDir, {
      fsModule,
      ignoreRelativePaths: new Set(MSIX_ALLOWED_FIRST_PARTY_PATHS),
    });
    assertNoRetiredWhisperArtifacts(resourcesPath);
    verifyAllowedFirstPartyFiles(context.appOutDir, { fsModule, repoRoot });
    const llama = verifyStagedLlamaCppRuntimeDir(path.join(resourcesPath, 'runtimes', 'llama-cpp'), { fsModule });
    // Both the flat and extract/ layouts need the CRT beside the executables.
    for (const name of ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']) {
      const source = path.join(resourcesPath, 'python', name);
      if (readWindowsPeMachine(source, fsModule) !== WINDOWS_PE_MACHINE_AMD64) {
        throw createError('MSIX_CRT_INVALID', `Expected an x64 CRT binary: ${name}`);
      }
      fsModule.copyFileSync(source, path.join(path.dirname(llama.executablePath), name));
    }
    verifyStagedParakeetRuntimeDir(path.join(resourcesPath, 'runtimes', 'parakeet'), 'cp314', fsModule);
    // A cached executable outside WindowsApps cannot load the package's
    // native Python extensions. Keep the no-site interpreter in the MSIX.
    const python = path.join(resourcesPath, 'python');
    const isolated = path.join(python, 'parakeet');
    fsModule.mkdirSync(isolated, { recursive: true });
    for (const name of STORE_PARAKEET_LAUNCHER_FILES) {
      fsModule.copyFileSync(path.join(python, name), path.join(isolated, name));
    }
    fsModule.writeFileSync(path.join(isolated, 'python314._pth'),
      '../Lib\n../DLLs\n..\n../../backend\n../../runtimes/parakeet\n');
    return manifestPath;
  };
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const parsed = {
    dryRun: false,
    stageOnly: false,
    testIdentity: false,
    skipPrepareBuild: false,
    help: false,
    llamaCppDir: null,
    parakeetDir: null,
    outputDir: MSIX_DEFAULT_OUTPUT_DIR,
    stagingDir: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--dry-run':
        parsed.dryRun = true;
        break;
      case '--stage-only':
        parsed.stageOnly = true;
        break;
      case '--test-identity':
        parsed.testIdentity = true;
        break;
      case '--skip-prepare-build':
        parsed.skipPrepareBuild = true;
        break;
      case '--help':
      case '-h':
        parsed.help = true;
        break;
      case '--llama-cpp-dir':
        parsed.llamaCppDir = argv[++i] || null;
        if (!parsed.llamaCppDir) {
          throw createError('MSIX_CLI_INVALID', '--llama-cpp-dir requires a directory path.');
        }
        break;
      case '--parakeet-dir':
        parsed.parakeetDir = argv[++i] || null;
        if (!parsed.parakeetDir) {
          throw createError('MSIX_CLI_INVALID', '--parakeet-dir requires a directory path.');
        }
        break;
      case '--output-dir':
        parsed.outputDir = argv[++i] || null;
        if (!parsed.outputDir) {
          throw createError('MSIX_CLI_INVALID', '--output-dir requires a directory path.');
        }
        break;
      case '--staging-dir':
        parsed.stagingDir = argv[++i] || null;
        if (!parsed.stagingDir) {
          throw createError('MSIX_CLI_INVALID', '--staging-dir requires a directory path.');
        }
        break;
      default:
        throw createError('MSIX_CLI_INVALID', `Unknown CLI argument: ${arg}`);
    }
  }

  return parsed;
}

function printUsage() {
  process.stdout.write([
    'Usage: node scripts/build-msix.js [options]',
    '',
    'Options:',
    '  --dry-run                Validate assets, identity, distribution marker, and MSIX config without building.',
    '  --stage-only             Stage distribution-mode.json + Store runtimes and verify zero NVIDIA payloads.',
    '  --test-identity          Use explicit local test MSIX identity (AvaNevis.LocalTest) instead of Partner Center env vars.',
    '  --llama-cpp-dir <dir>    Pre-staged trimmed non-NVIDIA llama.cpp Windows runtime directory (env: AVANEVIS_MSIX_LLAMA_CPP_DIR).',
    '  --parakeet-dir <dir>     Pre-staged non-NVIDIA Parakeet Windows runtime directory (env: AVANEVIS_MSIX_PARAKEET_DIR).',
    '  --output-dir <dir>       MSIX output directory (default: dist/msix).',
    '  --staging-dir <dir>      New directory to retain a successful --stage-only run.',
    '  --skip-prepare-build     Skip running build/prepare-resources.js on Windows.',
    '  -h, --help               Show this help message.',
    '',
    'Required Partner Center environment variables (unless --test-identity):',
    '  AVANEVIS_MSIX_IDENTITY_NAME            (alias: MSIX_IDENTITY_NAME)',
    '  AVANEVIS_MSIX_PUBLISHER                (alias: MSIX_PUBLISHER)',
    '  AVANEVIS_MSIX_PUBLISHER_DISPLAY_NAME   (alias: MSIX_PUBLISHER_DISPLAY_NAME)',
    'Optional:',
    '  AVANEVIS_MSIX_APPLICATION_ID           (alias: MSIX_APPLICATION_ID, default: AvaNevis)',
    '  AVANEVIS_MSIX_DISPLAY_NAME             (alias: MSIX_DISPLAY_NAME, default: AvaNevis)',
    '',
  ].join('\n'));
}

async function runMsixBuild({
  argv = process.argv.slice(2),
  env = process.env,
  platform = process.platform,
  repoRoot = REPO_ROOT,
  appxDir = DEFAULT_APPX_ASSETS_DIR,
  packageJson = null,
  fsModule = fs,
  electronBuilder = null,
  runPrepareResources = null,
} = {}) {
  const args = parseCliArgs(argv);
  if (args.help) {
    printUsage();
    return { ok: true, mode: 'help' };
  }

  const pkg = packageJson || JSON.parse(fsModule.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

  // Assert direct NSIS config in package.json remains untouched.
  const winTargets = pkg.build && pkg.build.win && Array.isArray(pkg.build.win.target)
    ? pkg.build.win.target.map((entry) => (typeof entry === 'string' ? entry : entry && entry.target))
    : [];
  if (!winTargets.includes('nsis') || winTargets.includes('appx')) {
    throw createError(
      'MSIX_DIRECT_CONFIG_DRIFT',
      'package.json build.win.target must remain strictly nsis; keep appx isolated in scripts/build-msix.js.',
    );
  }

  const assetsReport = verifyMsixVisualAssets(appxDir, { fsModule });
  const identity = resolveMsixIdentityConfig({ env, testIdentity: args.testIdentity });
  const msixVersion = toMsixFourPartVersion(pkg.version);

  const llamaCppSourceDir = args.llamaCppDir
    || (firstNonEmptyEnv(env, ['AVANEVIS_MSIX_LLAMA_CPP_DIR']) || {}).value
    || null;
  const parakeetSourceDir = args.parakeetDir
    || (firstNonEmptyEnv(env, ['AVANEVIS_MSIX_PARAKEET_DIR']) || {}).value
    || null;

  if (!args.dryRun && !args.stageOnly && platform !== 'win32') {
    throw createError(
      'MSIX_UNSUPPORTED_HOST',
      `Live MSIX builds require a Windows (win32) host with Windows SDK makeappx.exe/makepri.exe (current host: ${platform}). `
      + 'Use --dry-run (or --stage-only) to validate MSIX assets, config, and runtime staging on non-Windows hosts.',
    );
  }

  const keepStaging = Boolean(args.stageOnly && args.stagingDir);
  const stagingRoot = keepStaging
    ? path.resolve(args.stagingDir)
    : fsModule.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-stage-'));

  if (keepStaging) {
    fsModule.mkdirSync(stagingRoot);
  }
  let preserveStaging = false;
  try {
    const markerPath = writeStoreDistributionModeFile(stagingRoot, { fsModule });
    const baseConfigPath = writeMsixEmptyBaseConfigFile(stagingRoot, { fsModule });

    let stagedRuntimes = null;
    const hasBothRuntimeDirs = Boolean(llamaCppSourceDir && parakeetSourceDir);
    const hasPartialRuntimeDirs = Boolean(llamaCppSourceDir) !== Boolean(parakeetSourceDir);

    if (hasPartialRuntimeDirs) {
      throw createError(
        'MSIX_RUNTIME_SOURCE_MISSING',
        'Both --llama-cpp-dir (AVANEVIS_MSIX_LLAMA_CPP_DIR) and --parakeet-dir (AVANEVIS_MSIX_PARAKEET_DIR) must be provided together.',
      );
    }

    if (!args.dryRun && !hasBothRuntimeDirs) {
      throw createError(
        'MSIX_RUNTIME_SOURCE_MISSING',
        'Store MSIX packaging requires pre-staged non-NVIDIA --llama-cpp-dir (AVANEVIS_MSIX_LLAMA_CPP_DIR) and --parakeet-dir (AVANEVIS_MSIX_PARAKEET_DIR) directories.',
      );
    }

    if (hasBothRuntimeDirs) {
      stagedRuntimes = stageStoreRuntimes({
        stagingRoot,
        llamaCppSourceDir: path.resolve(llamaCppSourceDir),
        parakeetSourceDir: path.resolve(parakeetSourceDir),
        fsModule,
      });
    }

    const msixConfig = buildMsixElectronBuilderConfig({
      packageJson: pkg,
      identity,
      stagingRoot,
      outputDir: args.outputDir,
      includeStagedRuntimes: Boolean(stagedRuntimes || !args.dryRun),
      afterPackHook: args.dryRun || args.stageOnly ? 'build/after-pack.js' : createMsixAfterPackHook({ fsModule }),
      baseConfigPath,
    });

    if (args.dryRun) {
      return {
        ok: true,
        mode: 'dry-run',
        msixVersion,
        privacyPolicyUrl: MSIX_PRIVACY_POLICY_URL,
        identity,
        assetsCount: assetsReport.count,
        markerPath,
        stagedRuntimes,
        builderConfig: msixConfig.builderConfig,
      };
    }

    if (args.stageOnly) {
      preserveStaging = keepStaging;
      return {
        ok: true,
        mode: 'stage-only',
        msixVersion,
        privacyPolicyUrl: MSIX_PRIVACY_POLICY_URL,
        identity,
        assetsCount: assetsReport.count,
        stagingRoot,
        markerPath,
        stagedRuntimes,
        builderConfig: msixConfig.builderConfig,
      };
    }

    // Live Windows build path: prepare bundled Python/FFmpeg/Speakrs resources
    // unless already freshly prepared, verify zero NVIDIA payloads in build/resources,
    // then run electron-builder programmatically for the isolated appx target.
    if (!args.skipPrepareBuild) {
      if (typeof runPrepareResources === 'function') {
        await runPrepareResources();
      } else {
        const prepareResult = spawnSync(
          process.execPath,
          [path.join(repoRoot, 'build', 'prepare-resources.js')],
          { cwd: repoRoot, stdio: 'inherit', env },
        );
        if (prepareResult.status !== 0) {
          throw createError(
            'MSIX_PREPARE_RESOURCES_FAILED',
            `build/prepare-resources.js exited with status ${prepareResult.status === null ? 'signal' : prepareResult.status}.`,
          );
        }
      }
    }

    const preparedResourcesDir = path.join(repoRoot, 'build', 'resources');
    assertNoForbiddenNvidiaPayload(preparedResourcesDir, {
      fsModule,
      ignoreRelativePaths: new Set(MSIX_PRUNED_PREPARED_RESOURCES),
    });

    const builder = electronBuilder || require('electron-builder');
    const targets = builder.Platform.WINDOWS.createTarget('appx', builder.Arch.x64);
    const artifacts = await builder.build({
      targets,
      publish: 'never',
      config: msixConfig.builderConfig,
    });

    return {
      ok: true,
      mode: 'build',
      msixVersion,
      privacyPolicyUrl: MSIX_PRIVACY_POLICY_URL,
      identity,
      assetsCount: assetsReport.count,
      stagedRuntimes,
      artifacts,
    };
  } finally {
    if (!preserveStaging && fsModule.existsSync(stagingRoot)) {
      fsModule.rmSync(stagingRoot, { recursive: true, force: true });
    }
  }
}

async function main() {
  const result = await runMsixBuild();
  if (result.mode === 'help') {
    return;
  }
  const summary = {
    mode: result.mode,
    msixVersion: result.msixVersion,
    identityName: result.identity.identityName,
    publisher: result.identity.publisher,
    publisherDisplayName: result.identity.publisherDisplayName,
    applicationId: result.identity.applicationId,
    displayName: result.identity.displayName,
    isTestIdentity: result.identity.isTestIdentity,
    privacyPolicyUrl: result.privacyPolicyUrl,
    visualAssetsVerified: result.assetsCount,
    runtimesStaged: Boolean(result.stagedRuntimes),
    ...(result.stagedRuntimes ? { parakeetTrim: result.stagedRuntimes.parakeetTrim } : {}),
    outputDir: result.builderConfig ? result.builderConfig.directories.output : MSIX_DEFAULT_OUTPUT_DIR,
    ...(result.stagingRoot ? { stagingRoot: result.stagingRoot } : {}),
    ...(result.artifacts ? { artifacts: result.artifacts } : {}),
  };
  process.stdout.write(`[build-msix] OK (${result.mode})\n${JSON.stringify(summary, null, 2)}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    const code = error && error.code ? `[${error.code}] ` : '';
    process.stderr.write(`[build-msix] ERROR: ${code}${error && error.message ? error.message : String(error)}\n`);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_APPX_ASSETS_DIR,
  FORBIDDEN_NVIDIA_DIR_SEGMENTS,
  FORBIDDEN_NVIDIA_NAME_PATTERNS,
  MSIX_DEFAULT_APPLICATION_ID,
  MSIX_DEFAULT_ARTIFACT_NAME,
  MSIX_DEFAULT_BACKGROUND_COLOR,
  MSIX_DEFAULT_CAPABILITIES,
  MSIX_DEFAULT_DISPLAY_NAME,
  MSIX_DEFAULT_LANGUAGES,
  MSIX_DEFAULT_MAX_VERSION_TESTED,
  MSIX_DEFAULT_MIN_VERSION,
  MSIX_DEFAULT_OUTPUT_DIR,
  MSIX_ALLOWED_FIRST_PARTY_PATHS,
  MSIX_PRIVACY_POLICY_URL,
  MSIX_PRUNED_PREPARED_RESOURCES,
  MSIX_REQUIRED_ASSETS,
  MSIX_TEST_IDENTITY,
  OTHER_ARCHIVE,
  PACKAGE_JSON_PATH,
  STORE_PARAKEET_LAUNCHER_FILES,
  STORE_DISTRIBUTION_MARKER,
  UNQUALIFIED_ASSET_CONFLICTS,
  ZIP_ARCHIVE,
  assertNoForbiddenNvidiaPayload,
  buildMsixElectronBuilderConfig,
  createMsixAfterPackHook,
  inspectArchiveEntries,
  inspectPngBuffer,
  matchesForbiddenNvidiaName,
  parseCliArgs,
  resolveMsixIdentityConfig,
  runMsixBuild,
  sha256Buffer,
  stageStoreRuntimes,
  toMsixFourPartVersion,
  verifyAllowedFirstPartyFiles,
  verifyMsixVisualAssets,
  verifyStagedLlamaCppRuntimeDir,
  verifyStagedParakeetRuntimeDir,
  writeMsixEmptyBaseConfigFile,
  writeStoreDistributionModeFile,
};
