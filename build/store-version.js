'use strict';

// The package number of the Microsoft Store. The Store refuses a first number of 0, so every Store
// package counts one higher there: 0.5.7 becomes 1.5.7.0 and 1.0.0 becomes 2.0.0.0. The app itself
// and the Direct installers keep the number of package.json.

const fs = require('node:fs');

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const IDENTITY_VERSION = /(<Identity\b[^>]*?\sVersion\s*=\s*)(["'])[^"']*\2/g;

function versionError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** `X.Y.Z` of package.json as the four numbers of the Store package. The last one must be 0. */
function toMsixFourPartVersion(version) {
  const match = typeof version === 'string' ? SEMVER.exec(version.trim()) : null;
  if (!match) {
    throw versionError('MSIX_INVALID_VERSION', `Invalid SemVer version for MSIX conversion: "${version}". Expected X.Y.Z.`);
  }
  const parts = [Number(match[1]) + 1, Number(match[2]), Number(match[3])];
  if (parts.some((part) => part > 65535)) {
    throw versionError('MSIX_INVALID_VERSION', `MSIX version numbers of "${version}" must stay below 65536.`);
  }
  if (version.trim().startsWith('0.0.0')) {
    throw versionError('MSIX_INVALID_VERSION', 'Version 0.0.0 cannot be packaged for the Store.');
  }
  return `${parts.join('.')}.0`;
}

/**
 * electron-builder takes the number of package.json and has no option for another one. This runs as
 * its `appxManifestCreated` hook: the manifest is on disk and not yet packed.
 */
function writeStoreManifestVersion(manifestPath, msixVersion, { fsModule = fs } = {}) {
  const xml = fsModule.readFileSync(manifestPath, 'utf8');
  const found = xml.match(IDENTITY_VERSION) || [];
  if (found.length !== 1) {
    throw versionError('MSIX_MANIFEST_VERSION_INVALID', `Expected one Identity version in ${manifestPath}, found ${found.length}.`);
  }
  fsModule.writeFileSync(manifestPath, xml.replace(IDENTITY_VERSION, `$1$2${msixVersion}$2`), 'utf8');
}

module.exports = { toMsixFourPartVersion, writeStoreManifestVersion };
