'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

/** Whether the updater sees a file of this kind in the entry. It looks at the path of the address too. */
function isOfKind(item, extension) {
  try {
    return new URL(String(item?.url || ''), 'https://release.invalid/').pathname.toLowerCase().endsWith(extension);
  } catch {
    return false;
  }
}

/**
 * Compares the size and SHA-512 that the in-app update will expect with the installer itself.
 * A wrong value makes every in-app update fail. The updater takes the first entry of its kind, so the
 * installer must be the only one, under exactly its published name. Other kinds may stand beside it.
 * Returns the path of the update file.
 */
function assertUpdateMetadata(distDir, metadataName, installerPath) {
  const metadataPath = path.join(distDir, metadataName);
  if (!fs.existsSync(metadataPath) || fs.statSync(metadataPath).size <= 0) {
    throw new Error(`Missing or empty auto-update metadata: ${metadataPath}`);
  }
  const parsed = yaml.load(fs.readFileSync(metadataPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.files)) {
    throw new Error(`Invalid ${metadataName} structure: ${metadataPath}`);
  }
  const installerName = path.basename(installerPath);
  const extension = path.extname(installerName).toLowerCase();
  const sameKind = parsed.files.filter((item) => isOfKind(item, extension));
  const entry = sameKind.find((item) => item.url === installerName);
  if (!entry) {
    throw new Error(`${metadataName} is missing files entry for ${installerName}`);
  }
  if (sameKind.length !== 1) {
    throw new Error(`${metadataName} must list one ${extension} file, but lists: ${sameKind.map((item) => item.url).join(', ')}`);
  }
  const actualSha512 = crypto.createHash('sha512').update(fs.readFileSync(installerPath)).digest('base64');
  const actualSize = fs.statSync(installerPath).size;
  if (entry.sha512 !== actualSha512) {
    throw new Error(`${metadataName} sha512 mismatch for ${installerName}: expected ${actualSha512}, got ${entry.sha512}`);
  }
  if (Number(entry.size) !== actualSize) {
    throw new Error(`${metadataName} size mismatch for ${installerName}: expected ${actualSize}, got ${entry.size}`);
  }
  return metadataPath;
}

/**
 * Writes the size and SHA-512 of a file that was made again into its entry, and into the older fields at the top
 * when they name it. Everything else stays. Returns false when the update file does not list it.
 */
function setUpdateEntry(metadataPath, fileName, { sha512, size, blockMapSize }) {
  const parsed = yaml.load(fs.readFileSync(metadataPath, 'utf8'));
  const named = (value) => path.basename(String(value || '')) === fileName;
  const entries = (Array.isArray(parsed?.files) ? parsed.files : []).filter((entry) => named(entry?.url));
  for (const entry of entries) {
    Object.assign(entry, { sha512, size });
    // Only a block map inside the file itself has a size here.
    if (blockMapSize === undefined) delete entry.blockMapSize;
    else entry.blockMapSize = blockMapSize;
  }
  const isTop = named(parsed?.path);
  if (isTop) parsed.sha512 = sha512;
  if (entries.length === 0 && !isTop) return false;
  fs.writeFileSync(`${metadataPath}.new`, yaml.dump(parsed, { lineWidth: -1, noRefs: true }), 'utf8');
  fs.renameSync(`${metadataPath}.new`, metadataPath);
  return true;
}

module.exports = { assertUpdateMetadata, setUpdateEntry };
