'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

/**
 * Compares the size and SHA-512 that the in-app update will expect with the installer itself.
 * A wrong value makes every in-app update fail. Returns the path of the update file.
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
  const entry = parsed.files.find((item) => item && path.basename(String(item.url || '')) === installerName);
  if (!entry) {
    throw new Error(`${metadataName} is missing files entry for ${installerName}`);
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

module.exports = { assertUpdateMetadata };
