#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { readStoreLlamaCudaMajorBuffer } = require('../src/main-process/store-llama-cuda');
const { listPackage } = require('@electron/asar');

const {
  DEFAULT_APPX_ASSETS_DIR,
  FORBIDDEN_NVIDIA_DIR_SEGMENTS,
  MSIX_ALLOWED_FIRST_PARTY_PATHS,
  MSIX_DEFAULT_MIN_VERSION,
  MSIX_REQUIRED_ASSETS,
  MSIX_TEST_IDENTITY,
  OTHER_ARCHIVE,
  STORE_DISTRIBUTION_MARKER,
  UNQUALIFIED_ASSET_CONFLICTS,
  ZIP_ARCHIVE,
  assertNoForbiddenNvidiaPayload,
  inspectArchiveEntries,
  inspectPngBuffer,
  matchesForbiddenNvidiaName,
  sha256Buffer,
  verifyAllowedFirstPartyFiles,
  verifyMsixVisualAssets,
  verifyStagedLlamaCppRuntimeDir,
  verifyStagedParakeetRuntimeDir,
} = require('./build-msix');
const {
  DISTRIBUTION_MODES,
  DISTRIBUTION_MODE_MARKER_FILENAME,
  STORE_CHANNELS,
  resolveDistributionMode,
} = require('../src/main/distribution-mode');
const {
  SPEAKRS_PACKAGED_INTEGRITY_MANIFEST_NAME,
  SPEAKRS_VALIDATE_WAV_NAME,
  WINDOWS_PE_MACHINE_AMD64,
  inspectPackagedSpeakrsLayout,
  readWindowsPeMachine,
} = require('../src/ai-addon/speakrs-cli-integrity');
const { TINYASR_INTEGRITY_MANIFEST_NAME, inspectPackagedTinyAsrCli } = require('../src/ai-addon/tinyasr-cli-integrity');
const {
  SUPPORTED_PYTHON_ABI_TAG,
  extractPythonExtensionAbiTag,
} = require('../src/main-process/python-abi-helpers');
const {
  WINDOWS_PYTHON_REQUIRED_PATHS,
  findWindowsPythonTrimViolations,
  matchWindowsPythonPrunablePath,
} = require('../build/windows-python-trim');
const { STORE_PARAKEET_LAUNCHER_FILES, matchStoreParakeetPrunablePath } = require('../build/store-parakeet-trim');
const {
  STORE_RUNTIME_PINS,
  assertStoreRuntimePinsInArchive,
  assertStoreRuntimePinsInDir,
} = require('../build/store-runtime-pins');
const { toMsixFourPartVersion } = require('../build/store-version');
const { findMissingStoreLicenceTexts } = require('../build/store-licence-texts');
const {
  describePackagedAppCodeProblems,
  findPackagedAppCodeProblems,
  findPackagedAppCodeProblemsInDir,
} = require('./lib/packaged-app-code');

const REPO_ROOT = path.resolve(__dirname, '..');
const MAX_DISTRIBUTION_MARKER_BYTES = 4096;

const RESTRICTED_APPX_IDS = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

function createError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function createBufferFsModule(buffer) {
  return {
    statSync: () => ({ size: buffer.length }),
    readFileSync: () => buffer,
  };
}

function normalizeZipEntryPath(rawName) {
  return String(rawName || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

/** An MSIX stores names percent-encoded. Every check looks at the name that Windows will write. */
function decodeMsixEntryName(name) {
  try {
    return decodeURIComponent(name);
  } catch {
    throw createError('MSIX_ARCHIVE_INVALID_ENTRY', `Entry name in MSIX cannot be decoded: ${name}`);
  }
}

function validateZipEntryPath(rawName, { isDirectory = false } = {}) {
  if (typeof rawName !== 'string' || !rawName || rawName.includes('\0')) {
    throw createError('MSIX_ARCHIVE_INVALID_ENTRY', `Unsafe ZIP entry path in MSIX: ${String(rawName || '')}`);
  }
  if (/^[A-Za-z]:/.test(rawName) || /^[\\/]/.test(rawName)) {
    throw createError('MSIX_ARCHIVE_INVALID_ENTRY', `Unsafe ZIP entry path in MSIX: ${rawName}`);
  }
  const trimmed = isDirectory && rawName.endsWith('/') ? rawName.slice(0, -1) : rawName;
  const rawSegments = trimmed.split(/[\\/]/);
  if (rawSegments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw createError('MSIX_ARCHIVE_INVALID_ENTRY', `Unsafe ZIP entry path in MSIX: ${rawName}`);
  }
  const normalized = trimmed.replace(/\\/g, '/');
  if (!normalized || path.isAbsolute(normalized)) {
    throw createError('MSIX_ARCHIVE_INVALID_ENTRY', `Unsafe ZIP entry path in MSIX: ${rawName}`);
  }
  return normalized;
}

function isForbiddenPipRelativePath(relPosix) {
  const normalized = normalizeZipEntryPath(relPosix);
  if (!/^(?:app\/)?resources\/(?:python|runtimes\/parakeet)\//i.test(normalized)) {
    return false;
  }
  const rest = normalized.replace(/^(?:app\/)?resources\/(?:python|runtimes\/parakeet)\//i, '');
  const segments = rest.split('/').filter(Boolean);
  if (segments.some((segment) => {
    const lower = segment.toLowerCase();
    return lower === 'ensurepip'
      || lower === 'pip'
      || /^pip-[^/]+\.(?:dist|egg)-info$/i.test(segment)
      || /^pip(?:-[^/]+)?\.pth$/i.test(segment);
  })) {
    return true;
  }
  const baseName = segments.at(-1) || '';
  return /^pip(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(baseName);
}

function assertNoForbiddenPipEntries(relativePaths) {
  const violations = [];
  for (const relPosix of relativePaths) {
    if (isForbiddenPipRelativePath(relPosix)) {
      violations.push(relPosix);
    }
  }
  if (violations.length > 0) {
    const preview = violations.slice(0, 10).join(', ');
    throw createError(
      'MSIX_FORBIDDEN_PIP_PAYLOAD',
      `Packaged Store output must not bundle pip or ensurepip (${violations.length}): ${preview}`,
      { violations },
    );
  }
}

function collectRegularRelativePaths(rootDir, { fsModule = fs } = {}) {
  const results = [];
  const queue = [rootDir];
  while (queue.length > 0) {
    const current = queue.shift();
    const entries = fsModule
      .readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      const lstat = fsModule.lstatSync(fullPath);
      if (lstat.isSymbolicLink()) {
        continue;
      }
      if (lstat.isDirectory()) {
        queue.push(fullPath);
      } else if (lstat.isFile()) {
        results.push(path.relative(rootDir, fullPath).split(path.sep).join('/'));
      }
    }
  }
  return results;
}

function decodeXmlEntities(text) {
  return String(text || '').replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (entity) => {
    switch (entity) {
      case '&amp;': return '&';
      case '&lt;': return '<';
      case '&gt;': return '>';
      case '&quot;': return '"';
      case '&apos;': return "'";
      default: {
        const isHex = entity.startsWith('&#x');
        const codePoint = Number.parseInt(entity.slice(isHex ? 3 : 2, -1), isHex ? 16 : 10);
        if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10FFFF) {
          return entity;
        }
        return String.fromCodePoint(codePoint);
      }
    }
  });
}

function stripXmlComments(xmlText) {
  const stripped = String(xmlText || '').replace(/<!--[\s\S]*?-->/g, '');
  if (stripped.includes('<!--')) {
    throw createError('MSIX_MANIFEST_INVALID', 'AppxManifest.xml contains an unclosed XML comment.');
  }
  return stripped;
}

function normalizeRdnString(value) {
  return String(value || '')
    .split(',')
    .map((part) => part.trim().replace(/\s*=\s*/g, '=').replace(/\s+/g, ' '))
    .filter(Boolean)
    .join(',')
    .toLowerCase();
}

function isValidFourPartVersion(value, { requireWin10Prefix = false } = {}) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(String(value || '').trim());
  if (!match) {
    return false;
  }
  const parts = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 65535)) {
    return false;
  }
  if (requireWin10Prefix && (parts[0] !== 10 || parts[1] !== 0)) {
    return false;
  }
  return true;
}

function parseXmlAttributes(tagBody) {
  const attrs = {};
  const pattern = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = pattern.exec(tagBody)) !== null) {
    const rawValue = match[2] !== undefined ? match[2] : match[3];
    attrs[match[1]] = decodeXmlEntities(rawValue);
  }
  return attrs;
}

function parseAppxManifestIdentity(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) {
    throw createError('MSIX_MANIFEST_INVALID', 'AppxManifest.xml is empty.');
  }
  const cleanedXml = stripXmlComments(xmlText);
  if (!cleanedXml.trim()) {
    throw createError('MSIX_MANIFEST_INVALID', 'AppxManifest.xml is empty.');
  }
  const identityMatches = [...cleanedXml.matchAll(/<Identity\b([^>]*?)\/?>/gi)];
  if (identityMatches.length === 0) {
    throw createError('MSIX_MANIFEST_INVALID', 'AppxManifest.xml is missing its <Identity> element.');
  }
  if (identityMatches.length > 1) {
    throw createError('MSIX_MANIFEST_INVALID', 'AppxManifest.xml must contain exactly one <Identity> element.');
  }
  const identityAttrs = parseXmlAttributes(identityMatches[0][1]);
  const publisherDisplayMatch = /<PublisherDisplayName>([\s\S]*?)<\/PublisherDisplayName>/i.exec(cleanedXml);
  const displayNameMatch = /<DisplayName>([\s\S]*?)<\/DisplayName>/i.exec(cleanedXml);

  const capabilities = [];
  const capPattern = /<(?:[A-Za-z0-9_-]+:)?(Capability|DeviceCapability)\b([^>]*?)\/?>/gi;
  let capMatch;
  while ((capMatch = capPattern.exec(cleanedXml)) !== null) {
    const capAttrs = parseXmlAttributes(capMatch[2]);
    if (capAttrs.Name) {
      capabilities.push({
        type: capMatch[1],
        name: capAttrs.Name,
      });
    }
  }

  const targetDeviceFamilies = [];
  const tdfPattern = /<(?:[A-Za-z0-9_-]+:)?TargetDeviceFamily\b([^>]*?)\/?>/gi;
  let tdfMatch;
  while ((tdfMatch = tdfPattern.exec(cleanedXml)) !== null) {
    const tdfAttrs = parseXmlAttributes(tdfMatch[1]);
    targetDeviceFamilies.push({
      name: tdfAttrs.Name || '',
      minVersion: tdfAttrs.MinVersion || '',
      maxVersionTested: tdfAttrs.MaxVersionTested || '',
    });
  }

  const applications = [];
  const appPattern = /<(?:[A-Za-z0-9_-]+:)?Application\b([^>]*?)\/?>/gi;
  let appMatch;
  while ((appMatch = appPattern.exec(cleanedXml)) !== null) {
    const appAttrs = parseXmlAttributes(appMatch[1]);
    applications.push({
      id: appAttrs.Id || '',
      executable: appAttrs.Executable || '',
    });
  }

  return {
    name: identityAttrs.Name || '',
    publisher: identityAttrs.Publisher || '',
    version: identityAttrs.Version || '',
    processorArchitecture: identityAttrs.ProcessorArchitecture || '',
    publisherDisplayName: publisherDisplayMatch ? decodeXmlEntities(publisherDisplayMatch[1]).trim() : '',
    displayName: displayNameMatch ? decodeXmlEntities(displayNameMatch[1]).trim() : '',
    capabilities,
    targetDeviceFamilies,
    applications,
  };
}

function hasPlaceholderOrControlChars(value) {
  return /[\x00-\x1f\x7f<>]/.test(value);
}

function verifyAppxManifestXml(xmlText, { allowTestIdentity = false, appVersion = null } = {}) {
  const parsed = parseAppxManifestIdentity(xmlText);

  if (parsed.processorArchitecture !== 'x64') {
    throw createError(
      'MSIX_MANIFEST_ARCH_INVALID',
      `AppxManifest.xml ProcessorArchitecture must be "x64", got "${parsed.processorArchitecture || '(missing)'}".`,
    );
  }

  if (!/^[1-9]\d*\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.0$/.test(parsed.version) || !isValidFourPartVersion(parsed.version)) {
    throw createError(
      'MSIX_MANIFEST_VERSION_INVALID',
      `AppxManifest.xml Identity Version must have 4 parts, not start with 0 and end in ".0", got "${parsed.version || '(missing)'}".`,
    );
  }
  if (appVersion && parsed.version !== toMsixFourPartVersion(appVersion)) {
    throw createError(
      'MSIX_MANIFEST_VERSION_INVALID',
      `AppxManifest.xml Identity Version is ${parsed.version}, but app version ${appVersion} is ${toMsixFourPartVersion(appVersion)} in the Store.`,
    );
  }

  if (
    !parsed.name
    || parsed.name.length < 3
    || parsed.name.length > 50
    || !/^[A-Za-z0-9.-]+$/.test(parsed.name)
    || RESTRICTED_APPX_IDS.has(parsed.name.toUpperCase())
    || hasPlaceholderOrControlChars(parsed.name)
  ) {
    throw createError(
      'MSIX_MANIFEST_IDENTITY_INVALID',
      `AppxManifest.xml Identity Name is missing or invalid: "${parsed.name}".`,
    );
  }

  if (
    !parsed.publisher
    || hasPlaceholderOrControlChars(parsed.publisher)
    || !/^\s*CN\s*=\s*[^,=\s][^]*$/i.test(parsed.publisher)
  ) {
    throw createError(
      'MSIX_MANIFEST_IDENTITY_INVALID',
      `AppxManifest.xml Identity Publisher is missing or invalid: "${parsed.publisher}".`,
    );
  }

  const normalizedName = parsed.name.trim().toLowerCase();
  const normalizedPublisher = normalizeRdnString(parsed.publisher);
  const normalizedPublisherDisplay = parsed.publisherDisplayName.trim().replace(/\s+/g, ' ').toLowerCase();
  const isTestIdentity = normalizedName === MSIX_TEST_IDENTITY.identityName.toLowerCase()
    || normalizedPublisher === normalizeRdnString(MSIX_TEST_IDENTITY.publisher)
    || normalizedPublisherDisplay === MSIX_TEST_IDENTITY.publisherDisplayName.toLowerCase();
  if (isTestIdentity && !allowTestIdentity) {
    throw createError(
      'MSIX_TEST_IDENTITY_FORBIDDEN',
      `AppxManifest.xml uses local test identity (${parsed.name} / ${parsed.publisher}). Pass --allow-test-identity only for local sideload testing.`,
    );
  }

  const desktopTarget = parsed.targetDeviceFamilies.find((entry) => entry.name === 'Windows.Desktop');
  if (!desktopTarget) {
    throw createError(
      'MSIX_MANIFEST_INVALID',
      'AppxManifest.xml is missing <TargetDeviceFamily Name="Windows.Desktop" ...>.',
    );
  }
  if (
    !isValidFourPartVersion(desktopTarget.minVersion, { requireWin10Prefix: true })
    || !isValidFourPartVersion(desktopTarget.maxVersionTested)
  ) {
    throw createError(
      'MSIX_MANIFEST_INVALID',
      `AppxManifest.xml TargetDeviceFamily has invalid MinVersion ("${desktopTarget.minVersion}") or MaxVersionTested ("${desktopTarget.maxVersionTested}").`,
    );
  }
  if (desktopTarget.minVersion !== MSIX_DEFAULT_MIN_VERSION) {
    throw createError(
      'MSIX_MANIFEST_INVALID',
      `AppxManifest.xml must ask for Windows 11 (MinVersion ${MSIX_DEFAULT_MIN_VERSION}), got ${desktopTarget.minVersion}.`,
    );
  }

  const hasValidApplication = parsed.applications.some(
    (app) => app.id.trim().length > 0 && app.executable.trim().length > 0,
  );
  if (!hasValidApplication) {
    throw createError(
      'MSIX_MANIFEST_INVALID',
      'AppxManifest.xml must declare at least one <Application> with non-empty Id and Executable.',
    );
  }

  const capNames = new Set(parsed.capabilities.map((cap) => cap.name));
  for (const required of ['runFullTrust', 'microphone']) {
    if (!capNames.has(required)) {
      throw createError(
        'MSIX_MANIFEST_CAPABILITY_MISSING',
        `AppxManifest.xml is missing required capability "${required}".`,
      );
    }
  }

  return {
    ...parsed,
    isTestIdentity,
  };
}

function verifyStoreDistributionMarkerFile(resourcesDir, { fsModule = fs } = {}) {
  const markerPath = path.join(resourcesDir, DISTRIBUTION_MODE_MARKER_FILENAME);
  let markerStat;
  try {
    markerStat = fsModule.lstatSync(markerPath);
  } catch (_error) {
    throw createError(
      'MSIX_DISTRIBUTION_MARKER_INVALID',
      `Missing Store ${DISTRIBUTION_MODE_MARKER_FILENAME} at ${markerPath}.`,
    );
  }
  if (!markerStat || markerStat.isSymbolicLink() || !markerStat.isFile()) {
    throw createError(
      'MSIX_DISTRIBUTION_MARKER_INVALID',
      `Store ${DISTRIBUTION_MODE_MARKER_FILENAME} must be a regular non-symlink file: ${markerPath}`,
    );
  }

  const resolved = resolveDistributionMode({
    isPackaged: true,
    platform: 'win32',
    env: {},
    processFlags: { windowsStore: false, mas: false },
    resourcesPath: resourcesDir,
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
      `Store ${DISTRIBUTION_MODE_MARKER_FILENAME} did not resolve to Microsoft Store capabilities.`,
    );
  }
  return resolved;
}

function assertNoSymlinkAlongRelativePaths(rootDir, relativePaths, { fsModule = fs } = {}) {
  const realRoot = typeof fsModule.realpathSync === 'function'
    ? path.resolve(fsModule.realpathSync(rootDir))
    : null;
  for (const relPosix of relativePaths) {
    const segments = String(relPosix || '').split('/').filter(Boolean);
    let current = rootDir;
    for (const segment of segments) {
      current = path.join(current, segment);
      let lstat;
      try {
        lstat = fsModule.lstatSync(current);
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          break;
        }
        throw error;
      }
      if (lstat && lstat.isSymbolicLink()) {
        throw createError(
          'MSIX_FORBIDDEN_SYMLINK',
          `Unpacked Store resource path must not be a symbolic link: ${path.relative(rootDir, current).split(path.sep).join('/')}`,
        );
      }
      if (realRoot && typeof fsModule.realpathSync === 'function') {
        const realEntry = path.resolve(fsModule.realpathSync(current));
        const rel = path.relative(realRoot, realEntry);
        if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          throw createError(
            'MSIX_FORBIDDEN_SYMLINK',
            `Unpacked Store resource path resolves outside root: ${relPosix}`,
          );
        }
      }
    }
  }
}

function throwPythonTrimViolations(violations) {
  if (violations.length > 0) {
    throw createError(
      'MSIX_PYTHON_TRIM_VIOLATION',
      `Packaged Store Python fails the Windows build-time trims (${violations.length}): ${violations.slice(0, 10).join('; ')}`,
      { violations },
    );
  }
}

function verifyStoreLicenceTexts(sizeOf) {
  const missing = findMissingStoreLicenceTexts(sizeOf);
  if (missing.length > 0) {
    throw createError('MSIX_LICENCE_TEXT_MISSING', `The Store package lacks ${missing.length} licence text(s): ${missing.slice(0, 5).join(', ')}`, { missing });
  }
}

/** The programs that the app starts with: its own, ffmpeg and the no-site Python that Parakeet needs. */
function verifyStorePrograms(executable, sizeOf) {
  const missing = [
    executable,
    'resources/ffmpeg/ffmpeg.exe',
    ...[...STORE_PARAKEET_LAUNCHER_FILES, 'python314._pth'].map((name) => `resources/python/parakeet/${name}`),
  ].filter((file) => !(sizeOf(file) > 0));
  if (missing.length > 0) {
    throw createError('MSIX_PROGRAM_MISSING', `The Store package lacks ${missing.length} program file(s): ${missing.slice(0, 5).join(', ')}`, { missing });
  }
}

function throwAppCodeProblems(problems) {
  if (problems.length > 0) throw createError('MSIX_APP_CODE_INVALID', describePackagedAppCodeProblems(problems), { problems });
}

function verifyUnpackedStoreDir(unpackedDir, { fsModule = fs, repoRoot = REPO_ROOT } = {}) {
  if (typeof unpackedDir !== 'string' || !unpackedDir.trim()) {
    throw createError('MSIX_VERIFY_CLI_INVALID', 'Unpacked directory path is required.');
  }
  const resolvedDir = path.resolve(unpackedDir);
  let dirStat;
  try {
    dirStat = fsModule.lstatSync(resolvedDir);
  } catch (_error) {
    throw createError('MSIX_UNPACKED_MISSING', `Unpacked directory does not exist: ${resolvedDir}`);
  }
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw createError('MSIX_UNPACKED_MISSING', `Unpacked path must be a regular non-symlink directory: ${resolvedDir}`);
  }

  assertNoSymlinkAlongRelativePaths(
    resolvedDir,
    [
      `resources/${DISTRIBUTION_MODE_MARKER_FILENAME}`,
      `resources/bin/${SPEAKRS_PACKAGED_INTEGRITY_MANIFEST_NAME}`,
      'resources/bin/speakrs-cli.exe',
      `resources/bin/${SPEAKRS_VALIDATE_WAV_NAME}`,
      'resources/bin/tinyasr-cli.exe',
      `resources/bin/${TINYASR_INTEGRITY_MANIFEST_NAME}`,
    ],
    { fsModule },
  );

  const resourcesDir = path.join(resolvedDir, 'resources');
  verifyStoreDistributionMarkerFile(resourcesDir, { fsModule });

  const speakrsLayout = inspectPackagedSpeakrsLayout({
    platform: 'win32',
    resourcesPath: resourcesDir,
    fsModule,
  });
  if (!speakrsLayout.ok) {
    throw createError(
      'MSIX_SPEAKRS_INTEGRITY_FAILED',
      `Packaged Speakrs integrity check failed (${speakrsLayout.kind || 'layout'}: ${speakrsLayout.reason}).`,
      { speakrsLayout },
    );
  }
  assertStoreTinyAsr(inspectPackagedTinyAsrCli({ platform: 'win32', resourcesPath: resourcesDir, fsModule }));

  const relativeFiles = collectRegularRelativePaths(resolvedDir, { fsModule });
  assertNoForbiddenPipEntries(relativeFiles);
  throwPythonTrimViolations(findWindowsPythonTrimViolations(path.join(resourcesDir, 'python')));

  const nvidiaScan = assertNoForbiddenNvidiaPayload(resolvedDir, {
    fsModule,
    ignoreRelativePaths: new Set(MSIX_ALLOWED_FIRST_PARTY_PATHS),
  });
  verifyAllowedFirstPartyFiles(resolvedDir, { fsModule, repoRoot });

  const forbiddenParakeetBase = path.join(resourcesDir, 'runtimes', 'parakeet-base');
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
      `Store MSIX unpacked output must not include direct-only resources/runtimes/parakeet-base (${forbiddenParakeetBase}).`,
    );
  }

  const llamaInspection = verifyStagedLlamaCppRuntimeDir(
    path.join(resourcesDir, 'runtimes', 'llama-cpp'),
    { fsModule },
  );
  verifyAppLocalCrt(path.dirname(llamaInspection.executablePath), resourcesDir, (file) =>
    fsModule.existsSync(file) ? fsModule.readFileSync(file) : null, path);
  const parakeetInspection = verifyStagedParakeetRuntimeDir(
    path.join(resourcesDir, 'runtimes', 'parakeet'),
    SUPPORTED_PYTHON_ABI_TAG,
    fsModule,
  );
  const sizeOf = (file) => fsModule.statSync(path.join(resolvedDir, file), { throwIfNoEntry: false })?.size || 0;
  verifyStoreLicenceTexts((file) => sizeOf(`resources/${file}`));
  verifyStorePrograms('AvaNevis.exe', sizeOf);
  throwAppCodeProblems(findPackagedAppCodeProblemsInDir(resourcesDir, { repoRoot }));

  // Runtime inspection returns canonical paths, so use the same root for reporting.
  const realRoot = path.resolve(fsModule.realpathSync(resolvedDir));

  return {
    ok: true,
    unpackedDir: resolvedDir,
    scannedFiles: nvidiaScan.scannedFiles,
    scannedDirs: nvidiaScan.scannedDirs,
    llamaExecutable: path.relative(realRoot, llamaInspection.executablePath).split(path.sep).join('/'),
    llamaServerExecutable: path.relative(realRoot, llamaInspection.serverExecutablePath).split(path.sep).join('/'),
    llamaCudaMajor: llamaInspection.cudaMajor,
    parakeetFileCount: parakeetInspection.fileCount,
  };
}

function verifyMsixDistributionMarkerBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_DISTRIBUTION_MARKER_BYTES) {
    throw createError(
      'MSIX_DISTRIBUTION_MARKER_INVALID',
      `MSIX app/resources/${DISTRIBUTION_MODE_MARKER_FILENAME} is missing, empty, or oversized.`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch (error) {
    throw createError(
      'MSIX_DISTRIBUTION_MARKER_INVALID',
      `MSIX app/resources/${DISTRIBUTION_MODE_MARKER_FILENAME} is not valid JSON: ${error.message}`,
    );
  }
  if (
    !parsed
    || typeof parsed !== 'object'
    || Array.isArray(parsed)
    || parsed.mode !== STORE_DISTRIBUTION_MARKER.mode
    || parsed.channel !== STORE_DISTRIBUTION_MARKER.channel
  ) {
    throw createError(
      'MSIX_DISTRIBUTION_MARKER_INVALID',
      `MSIX app/resources/${DISTRIBUTION_MODE_MARKER_FILENAME} must specify mode="store" and channel="microsoft-store".`,
    );
  }
  return parsed;
}

function assertStoreTinyAsr({ ok, reason }) {
  if (!ok) throw createError('MSIX_TINYASR_INTEGRITY_FAILED', `Packaged TinyASR integrity check failed (${reason}).`);
}

function verifyMsixTinyAsrIntegrity(entriesByPath) {
  const find = (filePath) => {
    const entry = entriesByPath.get(filePath.replaceAll('\\', '/'));
    if (!entry) throw Object.assign(new Error(`not in the archive: ${filePath}`), { code: 'ENOENT' });
    return entry;
  };
  const statSync = (filePath) => ({ isFile: () => true, size: find(filePath).getData().length });
  assertStoreTinyAsr(inspectPackagedTinyAsrCli({
    platform: 'win32',
    resourcesPath: 'app/resources',
    fsModule: {
      lstatSync: statSync,
      statSync,
      readFileSync: (filePath, encoding) => (encoding ? find(filePath).getData().toString(encoding) : find(filePath).getData()),
    },
  }));
}

function verifyMsixSpeakrsIntegrity(entriesByPath) {
  const manifestPath = `app/resources/bin/${SPEAKRS_PACKAGED_INTEGRITY_MANIFEST_NAME}`;
  const cliPath = 'app/resources/bin/speakrs-cli.exe';
  const wavPath = `app/resources/bin/${SPEAKRS_VALIDATE_WAV_NAME}`;

  const manifestEntry = entriesByPath.get(manifestPath);
  const cliEntry = entriesByPath.get(cliPath);
  const wavEntry = entriesByPath.get(wavPath);
  if (!manifestEntry || !cliEntry || !wavEntry) {
    throw createError(
      'MSIX_SPEAKRS_INTEGRITY_FAILED',
      'MSIX archive is missing Speakrs CLI, validation WAV fixture, or speakrs-integrity.json.',
    );
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestEntry.getData().toString('utf8'));
  } catch (error) {
    throw createError(
      'MSIX_SPEAKRS_INTEGRITY_FAILED',
      `MSIX speakrs-integrity.json is invalid JSON: ${error.message}`,
    );
  }

  const pins = manifest?.version === 1 ? manifest?.platforms?.['win32-x64'] : null;
  for (const key of ['cli', 'validationWav']) {
    const pin = pins?.[key];
    if (!Number.isInteger(pin?.sizeBytes) || pin.sizeBytes <= 0 || !/^[a-f0-9]{64}$/.test(pin?.sha256 || '')) {
      throw createError(
        'MSIX_SPEAKRS_INTEGRITY_FAILED',
        `MSIX speakrs-integrity.json has missing or malformed win32-x64 pin for ${key}.`,
      );
    }
  }

  const cliBuffer = cliEntry.getData();
  if (cliBuffer.length !== pins.cli.sizeBytes || sha256Buffer(cliBuffer) !== pins.cli.sha256) {
    throw createError(
      'MSIX_SPEAKRS_INTEGRITY_FAILED',
      'MSIX app/resources/bin/speakrs-cli.exe raw bytes do not match speakrs-integrity.json.',
    );
  }

  let machine;
  try {
    machine = readWindowsPeMachine(cliPath, createBufferFsModule(cliBuffer));
  } catch (error) {
    throw createError('MSIX_SPEAKRS_INTEGRITY_FAILED', `MSIX speakrs-cli.exe PE header check failed: ${error.message}`);
  }
  if (machine !== WINDOWS_PE_MACHINE_AMD64) {
    throw createError(
      'MSIX_SPEAKRS_INTEGRITY_FAILED',
      `MSIX speakrs-cli.exe must be Windows x64 PE, got machine 0x${machine.toString(16)}.`,
    );
  }

  const wavBuffer = wavEntry.getData();
  if (wavBuffer.length !== pins.validationWav.sizeBytes || sha256Buffer(wavBuffer) !== pins.validationWav.sha256) {
    throw createError(
      'MSIX_SPEAKRS_INTEGRITY_FAILED',
      `MSIX app/resources/bin/${SPEAKRS_VALIDATE_WAV_NAME} raw bytes do not match speakrs-integrity.json.`,
    );
  }

  return {
    cliSizeBytes: cliBuffer.length,
    wavSizeBytes: wavBuffer.length,
  };
}

function verifyMsixVisualAssetsFromZip(entriesByPath) {
  for (const conflictName of UNQUALIFIED_ASSET_CONFLICTS) {
    if (entriesByPath.has(`assets/${conflictName}`)) {
      throw createError(
        'MSIX_ASSET_CONFLICT',
        `Unqualified MSIX asset "assets/${conflictName}" conflicts with explicit .scale-100.png qualifiers.`,
      );
    }
  }

  for (const spec of MSIX_REQUIRED_ASSETS) {
    const entryPath = `assets/${spec.fileName}`;
    const entry = entriesByPath.get(entryPath);
    if (!entry) {
      throw createError('MSIX_ASSET_MISSING', `MSIX archive is missing required visual asset: ${entryPath}`);
    }
    const info = inspectPngBuffer(entry.getData(), entryPath);
    if (info.width !== spec.width || info.height !== spec.height) {
      throw createError(
        'MSIX_ASSET_DIMENSION_MISMATCH',
        `MSIX visual asset ${entryPath} has dimensions ${info.width}x${info.height}, expected ${spec.width}x${spec.height}.`,
      );
    }
    if (info.forbiddenChunks.length > 0) {
      throw createError(
        'MSIX_ASSET_METADATA_FORBIDDEN',
        `MSIX visual asset ${entryPath} contains unstripped PNG metadata chunk(s): ${info.forbiddenChunks.join(', ')}.`,
      );
    }
  }

  return MSIX_REQUIRED_ASSETS.length;
}

function assertMsixWindowsPeAmd64(entryPath, entry, errorCode) {
  const buffer = entry.getData();
  if (!buffer.length) {
    throw createError(errorCode, `MSIX Windows binary is empty: ${entryPath}`);
  }
  try {
    if (readWindowsPeMachine(entryPath, createBufferFsModule(buffer)) !== WINDOWS_PE_MACHINE_AMD64) {
      throw new Error('Expected a Windows x64 PE binary.');
    }
  } catch (error) {
    throw createError(errorCode, `Invalid MSIX Windows x64 binary (${entryPath}): ${error.message}`);
  }
}

function verifyAppLocalCrt(llamaDir, resourcesDir, read, paths) {
  for (const name of ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'msvcp140_1.dll']) {
    const source = paths.join(resourcesDir, 'python', name);
    const bytes = read(source);
    if (!bytes) throw createError('MSIX_CRT_INVALID', `Missing CRT file: ${source}`);
    assertMsixWindowsPeAmd64(source, { getData: () => bytes }, 'MSIX_CRT_INVALID');
    const dirs = name === 'msvcp140_1.dll' ? [] : [llamaDir];
    if (name === 'vcruntime140.dll') dirs.push(paths.join(resourcesDir, 'bin'));
    for (const dir of dirs) {
      const file = paths.join(dir, name);
      if (!read(file)?.equals(bytes)) {
        throw createError('MSIX_CRT_INVALID', `Missing or mismatched app-local CRT: ${file}`);
      }
    }
  }
}

function verifyMsixBundledRuntimesFromZip(entriesByPath) {
  const llamaPrefix = 'app/resources/runtimes/llama-cpp/';
  const parakeetPrefix = 'app/resources/runtimes/parakeet/';
  const llamaEntries = [];
  const parakeetEntries = [];
  const llamaLowerMap = new Map();
  const parakeetLowerMap = new Map();
  for (const [entryPath, entry] of entriesByPath.entries()) {
    const lowerPath = entryPath.toLowerCase();
    if (lowerPath.startsWith(llamaPrefix)) {
      llamaEntries.push([entryPath, entry]);
      llamaLowerMap.set(lowerPath, [entryPath, entry]);
    } else if (lowerPath.startsWith(parakeetPrefix)) {
      parakeetEntries.push([entryPath, entry]);
      parakeetLowerMap.set(lowerPath, [entryPath, entry]);
    }
  }

  if (llamaEntries.length === 0) {
    throw createError('MSIX_LLAMA_RUNTIME_INVALID', 'MSIX archive is missing bundled app/resources/runtimes/llama-cpp/.');
  }
  const extractTriplet = [
    `${llamaPrefix}extract/llama-cli.exe`,
    `${llamaPrefix}extract/llama-server.exe`,
    `${llamaPrefix}extract/ggml-cuda.dll`,
  ];
  const rootTriplet = [
    `${llamaPrefix}llama-cli.exe`,
    `${llamaPrefix}llama-server.exe`,
    `${llamaPrefix}ggml-cuda.dll`,
  ];
  const hasAnyExtract = extractTriplet.some((p) => llamaLowerMap.has(p));
  const hasAnyRoot = rootTriplet.some((p) => llamaLowerMap.has(p));
  if (hasAnyExtract && hasAnyRoot) {
    throw createError(
      'MSIX_LLAMA_RUNTIME_INVALID',
      'MSIX llama.cpp runtime must not mix root and extract/ binaries.',
    );
  }
  const candidateTriplet = hasAnyExtract ? extractTriplet : rootTriplet;
  if (!llamaLowerMap.has(candidateTriplet[0]) || !llamaLowerMap.has(candidateTriplet[1])) {
    throw createError(
      'MSIX_LLAMA_RUNTIME_INVALID',
      'MSIX llama.cpp runtime must include llama-cli.exe and llama-server.exe in the same directory.',
    );
  }
  if (!llamaLowerMap.has(candidateTriplet[2])) {
    throw createError(
      'MSIX_LLAMA_RUNTIME_INVALID',
      `MSIX llama.cpp runtime is missing required ${candidateTriplet[2]}.`,
    );
  }
  const requiredExactBasenames = ['llama-cli.exe', 'llama-server.exe', 'ggml-cuda.dll'];
  for (let i = 0; i < candidateTriplet.length; i += 1) {
    const [actualEntryPath] = llamaLowerMap.get(candidateTriplet[i]);
    if (path.posix.basename(actualEntryPath) !== requiredExactBasenames[i]) {
      throw createError(
        'MSIX_LLAMA_RUNTIME_INVALID',
        `MSIX llama.cpp binary must use exact lowercase filename ${requiredExactBasenames[i]} (got ${actualEntryPath}).`,
      );
    }
  }
  const matchedPair = candidateTriplet;
  verifyAppLocalCrt(path.posix.dirname(llamaLowerMap.get(matchedPair[0])[0]), 'app/resources',
    (file) => entriesByPath.get(file)?.getData(), path.posix);
  for (const [entryPath, entry] of llamaEntries) {
    if (/\.(?:exe|dll|pyd)$/i.test(entryPath)) {
      assertMsixWindowsPeAmd64(entryPath, entry, 'MSIX_LLAMA_RUNTIME_INVALID');
    }
  }

  const llamaCudaMajor = readStoreLlamaCudaMajorBuffer(llamaLowerMap.get(matchedPair[2])[1].getData());
  if (!llamaCudaMajor) {
    throw createError('MSIX_LLAMA_RUNTIME_INVALID', 'MSIX ggml-cuda.dll must have valid, unambiguous CUDA 13 imports.');
  }
  // Decision S1-A: the Store bundles the CUDA 13.5 llama.cpp build only.
  if (llamaCudaMajor !== 13) {
    throw createError('MSIX_LLAMA_RUNTIME_INVALID', `MSIX ggml-cuda.dll must be the CUDA 13 build; found CUDA ${llamaCudaMajor} imports.`);
  }

  const forbiddenParakeetBasePrefix = 'app/resources/runtimes/parakeet-base/';
  for (const entryPath of entriesByPath.keys()) {
    const lower = entryPath.toLowerCase();
    if (lower === 'app/resources/runtimes/parakeet-base' || lower.startsWith(forbiddenParakeetBasePrefix)) {
      throw createError(
        'MSIX_PARAKEET_RUNTIME_INVALID',
        `MSIX archive must not include direct-only ${entryPath}.`,
      );
    }
  }

  if (parakeetEntries.length === 0) {
    throw createError('MSIX_PARAKEET_RUNTIME_INVALID', 'MSIX archive is missing bundled app/resources/runtimes/parakeet/.');
  }
  for (const moduleName of ['onnx_asr', 'onnxruntime']) {
    const initPath = `${parakeetPrefix}${moduleName}/__init__.py`;
    if (!parakeetLowerMap.has(initPath)) {
      throw createError('MSIX_PARAKEET_RUNTIME_INVALID', `MSIX Parakeet runtime is missing ${initPath}.`);
    }
  }
  const parakeetTrimViolations = parakeetEntries
    .map(([entryPath]) => entryPath)
    .filter((entryPath) => matchStoreParakeetPrunablePath(entryPath.slice(parakeetPrefix.length)));
  if (parakeetTrimViolations.length > 0) {
    throw createError(
      'MSIX_PARAKEET_RUNTIME_INVALID',
      `MSIX Parakeet runtime still carries pruned build-time payload (${parakeetTrimViolations.length}): ${parakeetTrimViolations.slice(0, 5).join(', ')}`,
      { violations: parakeetTrimViolations },
    );
  }
  const foreignAbis = new Set();
  for (const [entryPath, entry] of parakeetEntries) {
    const abiTag = extractPythonExtensionAbiTag(path.posix.basename(entryPath));
    if (abiTag && abiTag.toLowerCase() !== SUPPORTED_PYTHON_ABI_TAG) {
      foreignAbis.add(abiTag.toLowerCase());
    }
    if (/\.(?:exe|dll|pyd)$/i.test(entryPath)) {
      assertMsixWindowsPeAmd64(entryPath, entry, 'MSIX_PARAKEET_RUNTIME_INVALID');
    }
  }
  if (foreignAbis.size > 0) {
    throw createError(
      'MSIX_PARAKEET_RUNTIME_INVALID',
      `MSIX Parakeet runtime contains incompatible Python ABI extension(s): ${[...foreignAbis].sort().join(', ')}.`,
    );
  }

  return {
    llamaFiles: llamaEntries.length,
    llamaCudaMajor,
    parakeetFiles: parakeetEntries.length,
  };
}

/** Archive view of findWindowsPythonTrimViolations for app/resources/python/. */
function verifyMsixPythonTrimFromZip(entriesByPath) {
  const pythonPrefix = 'app/resources/python/';
  const present = new Set();
  const violations = [];
  for (const entryPath of entriesByPath.keys()) {
    if (!entryPath.toLowerCase().startsWith(pythonPrefix)) {
      continue;
    }
    const relPath = entryPath.slice(pythonPrefix.length);
    present.add(relPath.toLowerCase());
    const label = matchWindowsPythonPrunablePath(relPath);
    if (label) {
      violations.push(`${label} still present: ${relPath}`);
    }
  }
  const missing = WINDOWS_PYTHON_REQUIRED_PATHS
    .filter((required) => !present.has(required.toLowerCase()))
    .map((required) => `required path missing: ${required}`);
  throwPythonTrimViolations([...missing, ...violations]);
  return present.size;
}

function verifyMsixEntriesZeroNvidiaAndPip(entriesByPath, { fsModule = fs, repoRoot = REPO_ROOT } = {}) {
  assertNoForbiddenPipEntries(entriesByPath.keys());

  const allowedSet = new Set(
    MSIX_ALLOWED_FIRST_PARTY_PATHS.map((rel) => `app/${rel}`.toLowerCase()),
  );
  const violations = [];
  const pipViolations = [];
  let tempAsarDir = null;

  try {
    for (const [entryPath, entry] of entriesByPath.entries()) {
      const lower = entryPath.toLowerCase();
      if (allowedSet.has(lower)) {
        const repoRel = entryPath.replace(/^app\/resources\//i, '');
        const sourcePath = path.join(repoRoot, ...repoRel.split('/'));
        const expectedHash = sha256Buffer(fsModule.readFileSync(sourcePath));
        const actualHash = sha256Buffer(entry.getData());
        if (actualHash !== expectedHash) {
          throw createError(
            'MSIX_FORBIDDEN_NVIDIA_PAYLOAD',
            `MSIX allowlisted first-party file failed SHA-256 integrity check against source: ${entryPath}`,
            { path: entryPath, expectedHash, actualHash },
          );
        }
        continue;
      }

      const segments = entryPath.split('/').filter(Boolean);
      if (segments.some((segment) => matchesForbiddenNvidiaName(segment)
        || FORBIDDEN_NVIDIA_DIR_SEGMENTS.has(segment.toLowerCase()))) {
        violations.push(entryPath);
        continue;
      }

      const base = segments.at(-1) || '';
      if (lower === 'app/resources/app.asar') {
        tempAsarDir = tempAsarDir || fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-asar-'));
        const asarFile = path.join(tempAsarDir, 'app.asar');
        fs.writeFileSync(asarFile, entry.getData());
        inspectArchiveEntries(listPackage(asarFile), entryPath, violations);
      } else if (ZIP_ARCHIVE.test(base)) {
        const nested = new AdmZip(entry.getData());
        const nestedNames = nested.getEntries().map((member) => member.rawEntryName.toString());
        inspectArchiveEntries(nestedNames, entryPath, violations);
        const entryDir = path.posix.dirname(entryPath);
        for (const memberName of nestedNames) {
          const candidate = `${entryDir}/${normalizeZipEntryPath(memberName)}`;
          if (isForbiddenPipRelativePath(candidate)) {
            pipViolations.push(`${entryPath}:${memberName}`);
          }
        }
      } else if (OTHER_ARCHIVE.test(base)) {
        throw createError('MSIX_UNINSPECTED_ARCHIVE', `Unsupported archive in MSIX package: ${entryPath}`);
      }
    }
  } finally {
    if (tempAsarDir && fs.existsSync(tempAsarDir)) {
      fs.rmSync(tempAsarDir, { recursive: true, force: true });
    }
  }

  if (pipViolations.length > 0) {
    const preview = pipViolations.slice(0, 10).join(', ');
    throw createError(
      'MSIX_FORBIDDEN_PIP_PAYLOAD',
      `Packaged Store archive must not bundle pip or ensurepip (${pipViolations.length}): ${preview}`,
      { violations: pipViolations },
    );
  }

  if (violations.length > 0) {
    const preview = violations.slice(0, 10).join(', ');
    const suffix = violations.length > 10 ? ` (+${violations.length - 10} more)` : '';
    throw createError(
      'MSIX_FORBIDDEN_NVIDIA_PAYLOAD',
      `Forbidden NVIDIA proprietary CUDA/cuDNN payload detected in MSIX (${violations.length}): ${preview}${suffix}`,
      { violations },
    );
  }
}

function verifyMsixAppCode(entriesByPath, repoRoot) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-msix-app-'));
  try {
    // The archive reader needs a file.
    const asarPath = path.join(tempDir, 'app.asar');
    const asarEntry = entriesByPath.get('app/resources/app.asar');
    if (asarEntry) fs.writeFileSync(asarPath, asarEntry.getData());
    throwAppCodeProblems(findPackagedAppCodeProblems({
      asarPath,
      readResource: (file) => entriesByPath.get(`app/resources/${file}`)?.getData() || null,
      repoRoot,
    }));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function verifyMsixArchive(msixPath, {
  allowTestIdentity = false,
  appVersion = null,
  runtimePins = null,
  fsModule = fs,
  repoRoot = REPO_ROOT,
} = {}) {
  if (typeof msixPath !== 'string' || !msixPath.trim()) {
    throw createError('MSIX_VERIFY_CLI_INVALID', 'MSIX file path is required.');
  }
  const resolvedMsix = path.resolve(msixPath);
  let stat;
  try {
    stat = fsModule.lstatSync(resolvedMsix);
  } catch (_error) {
    throw createError('MSIX_ARCHIVE_MISSING', `MSIX file does not exist: ${resolvedMsix}`);
  }
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    throw createError('MSIX_ARCHIVE_MISSING', `MSIX path must be a regular non-symlink file: ${resolvedMsix}`);
  }

  const zip = new AdmZip(fsModule.readFileSync(resolvedMsix));
  const entriesByPath = new Map();
  const seenLowerPaths = new Set();
  for (const entry of zip.getEntries()) {
    const rawName = entry.entryName;
    const mode = (entry.header && typeof entry.header.attr === 'number')
      ? ((entry.header.attr >>> 16) & 0o170000)
      : 0;
    if (mode === 0o120000) {
      throw createError('MSIX_ARCHIVE_SYMLINK_ENTRY', `MSIX archive must not contain symlink entry: ${rawName}`);
    }
    const normalized = validateZipEntryPath(decodeMsixEntryName(rawName), { isDirectory: Boolean(entry.isDirectory) });
    if (entry.isDirectory) {
      continue;
    }
    const lowerNormalized = normalized.toLowerCase();
    if (seenLowerPaths.has(lowerNormalized) || entriesByPath.has(normalized)) {
      throw createError('MSIX_ARCHIVE_INVALID_ENTRY', `Duplicate ZIP entry path in MSIX: ${normalized}`);
    }
    seenLowerPaths.add(lowerNormalized);
    entriesByPath.set(normalized, entry);
  }

  const manifestEntry = entriesByPath.get('AppxManifest.xml');
  if (!manifestEntry) {
    throw createError('MSIX_MANIFEST_INVALID', 'MSIX archive is missing AppxManifest.xml.');
  }
  const manifest = verifyAppxManifestXml(manifestEntry.getData().toString('utf8'), { allowTestIdentity, appVersion });

  const markerEntry = entriesByPath.get(`app/resources/${DISTRIBUTION_MODE_MARKER_FILENAME}`);
  if (!markerEntry) {
    throw createError(
      'MSIX_DISTRIBUTION_MARKER_INVALID',
      `MSIX archive is missing app/resources/${DISTRIBUTION_MODE_MARKER_FILENAME}.`,
    );
  }
  verifyMsixDistributionMarkerBuffer(markerEntry.getData());

  const speakrs = verifyMsixSpeakrsIntegrity(entriesByPath);
  verifyMsixTinyAsrIntegrity(entriesByPath);
  verifyMsixEntriesZeroNvidiaAndPip(entriesByPath, { fsModule, repoRoot });
  const pythonFiles = verifyMsixPythonTrimFromZip(entriesByPath);
  const visualAssetsCount = verifyMsixVisualAssetsFromZip(entriesByPath);
  const runtimes = verifyMsixBundledRuntimesFromZip(entriesByPath);
  if (runtimePins) assertStoreRuntimePinsInArchive(entriesByPath, runtimePins);
  const sizes = new Map([...entriesByPath].map(([file, entry]) => [file.toLowerCase(), entry.header.size]));
  const sizeOf = (file) => sizes.get(file.toLowerCase()) || 0;
  verifyStoreLicenceTexts((file) => sizeOf(`app/resources/${file}`));
  for (const { executable } of manifest.applications) {
    const program = executable.replace(/\\/g, '/');
    if (!program.startsWith('app/')) throw createError('MSIX_PROGRAM_MISSING', `The manifest starts a program outside app/: ${executable}`);
    verifyStorePrograms(program.slice('app/'.length), (file) => sizeOf(`app/${file}`));
  }
  verifyMsixAppCode(entriesByPath, repoRoot);

  return {
    ok: true,
    msixPath: resolvedMsix,
    entryCount: entriesByPath.size,
    identityName: manifest.name,
    version: manifest.version,
    processorArchitecture: manifest.processorArchitecture,
    isTestIdentity: manifest.isTestIdentity,
    visualAssetsVerified: visualAssetsCount,
    speakrs,
    pythonFiles,
    runtimes,
  };
}

function parseVerifyCliArgs(argv = process.argv.slice(2)) {
  const parsed = {
    assets: false,
    assetsDir: DEFAULT_APPX_ASSETS_DIR,
    unpackedDir: null,
    msixFile: null,
    allowTestIdentity: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--assets': {
        parsed.assets = true;
        const next = argv[i + 1];
        if (next && !next.startsWith('-')) {
          parsed.assetsDir = next;
          i += 1;
        }
        break;
      }
      case '--unpacked':
        parsed.unpackedDir = argv[++i] || null;
        if (!parsed.unpackedDir) {
          throw createError('MSIX_VERIFY_CLI_INVALID', '--unpacked requires a directory path.');
        }
        break;
      case '--msix':
        parsed.msixFile = argv[++i] || null;
        if (!parsed.msixFile) {
          throw createError('MSIX_VERIFY_CLI_INVALID', '--msix requires a .msix file path.');
        }
        break;
      case '--allow-test-identity':
        parsed.allowTestIdentity = true;
        break;
      case '--help':
      case '-h':
        parsed.help = true;
        break;
      default:
        throw createError('MSIX_VERIFY_CLI_INVALID', `Unknown CLI argument: ${arg}`);
    }
  }

  return parsed;
}

function printUsage() {
  process.stdout.write([
    'Usage: node scripts/verify-msix-packaging.js [options]',
    '',
    'Modes (at least one required):',
    '  --assets [dir]            Verify MSIX visual assets under build/appx (or <dir>).',
    '  --unpacked <dir>          Verify unpacked Store directory (marker, Speakrs, zero NVIDIA/pip, bundled runtimes).',
    '  --msix <file>             Verify built .msix archive (AppxManifest, marker, Speakrs, zero NVIDIA/pip, assets, runtimes).',
    '',
    'Options:',
    '  --allow-test-identity     Permit AvaNevis.LocalTest / CN=AvaNevisLocalTest in --msix mode.',
    '  -h, --help                Show this help message.',
    '',
  ].join('\n'));
}

function runMsixVerify({
  argv = process.argv.slice(2),
  fsModule = fs,
  repoRoot = REPO_ROOT,
  runtimePins = STORE_RUNTIME_PINS,
  appVersion = require('../package.json').version,
} = {}) {
  const args = parseVerifyCliArgs(argv);
  if (args.help) {
    printUsage();
    return { ok: true, mode: 'help' };
  }
  if (!args.assets && !args.unpackedDir && !args.msixFile) {
    throw createError(
      'MSIX_VERIFY_CLI_INVALID',
      'Specify at least one verification mode: --assets [dir], --unpacked <dir>, or --msix <file>.',
    );
  }

  const report = { ok: true };
  if (args.assets) {
    const assetsResult = verifyMsixVisualAssets(path.resolve(args.assetsDir), { fsModule });
    report.assets = { count: assetsResult.count, dir: path.resolve(args.assetsDir) };
  }
  if (args.unpackedDir) {
    report.unpacked = verifyUnpackedStoreDir(args.unpackedDir, { fsModule, repoRoot });
    if (runtimePins) {
      assertStoreRuntimePinsInDir(path.join(path.resolve(args.unpackedDir), 'resources', 'runtimes'), runtimePins, { fsModule });
    }
  }
  if (args.msixFile) {
    report.msix = verifyMsixArchive(args.msixFile, {
      allowTestIdentity: args.allowTestIdentity,
      appVersion,
      runtimePins,
      fsModule,
      repoRoot,
    });
  }
  return report;
}

function main() {
  const report = runMsixVerify();
  if (report.mode === 'help') {
    return;
  }
  process.stdout.write(`[verify-msix] OK\n${JSON.stringify(report, null, 2)}\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    const code = error && error.code ? `[${error.code}] ` : '';
    process.stderr.write(`[verify-msix] ERROR: ${code}${error && error.message ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

module.exports = {
  assertNoForbiddenPipEntries,
  isForbiddenPipRelativePath,
  parseAppxManifestIdentity,
  parseVerifyCliArgs,
  runMsixVerify,
  verifyAppxManifestXml,
  verifyMsixArchive,
  verifyUnpackedStoreDir,
};
