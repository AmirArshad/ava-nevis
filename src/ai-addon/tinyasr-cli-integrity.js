'use strict';

// Is the bundled tinyasr-cli the program that was built? Checked in every package, and before the app starts it.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { assertSpeakrsCliArchitecture, getSpeakrsPackagedPlatformKey } = require('./speakrs-cli-integrity');
const { lacksUnixExecuteBits } = require('../main-process/posix-file-mode');

const TINYASR_INTEGRITY_MANIFEST_NAME = 'tinyasr-integrity.json';

function getTinyAsrCliName(platform = process.platform) {
  return platform === 'win32' ? 'tinyasr-cli.exe' : 'tinyasr-cli';
}

/** Throws when the file is not a program for the platform and its one processor type. */
function assertTinyAsrCliArchitecture(filePath, platform, fsModule = fs) {
  try {
    assertSpeakrsCliArchitecture(filePath, platform, fsModule);
  } catch (error) {
    // The checks of the headers are shared and name the other program.
    throw new Error(error.message.replace(/speakrs-cli/, 'tinyasr-cli'));
  }
}

function describeFile(contents) {
  return { sizeBytes: contents.length, sha256: crypto.createHash('sha256').update(contents).digest('hex') };
}

/** Written at build time, and again after the program was signed. */
function writeTinyAsrIntegrityManifest(binDir, platform = process.platform) {
  const cliPath = path.join(binDir, getTinyAsrCliName(platform));
  assertTinyAsrCliArchitecture(cliPath, platform);
  const manifestPath = path.join(binDir, TINYASR_INTEGRITY_MANIFEST_NAME);
  const platforms = { [getSpeakrsPackagedPlatformKey(platform)]: { cli: describeFile(fs.readFileSync(cliPath)) } };
  fs.writeFileSync(manifestPath, `${JSON.stringify({ version: 1, platforms }, null, 2)}\n`);
  return manifestPath;
}

/** `ok`, or the reason why the packaged program must not run. */
function inspectPackagedTinyAsrCli({
  platform = process.platform,
  resourcesPath = process.resourcesPath,
  fsModule = fs,
} = {}) {
  const binDir = path.join(resourcesPath, 'bin');
  const cliPath = path.join(binDir, getTinyAsrCliName(platform));
  const refuse = (reason, detail = null) => ({ ok: false, reason, detail, cliPath });
  let contents;
  let pin;
  try {
    const stats = fsModule.lstatSync(cliPath);
    if (!stats.isFile()) return refuse('not-a-file');
    if (platform !== 'win32' && lacksUnixExecuteBits(stats.mode)) return refuse('non-executable');
    contents = fsModule.readFileSync(cliPath);
  } catch (error) {
    return refuse(error.code === 'ENOENT' ? 'missing' : 'unreadable', error.message);
  }
  try {
    assertTinyAsrCliArchitecture(cliPath, platform, fsModule);
  } catch (error) {
    return refuse('wrong-program', error.message);
  }
  try {
    const manifest = JSON.parse(fsModule.readFileSync(path.join(binDir, TINYASR_INTEGRITY_MANIFEST_NAME), 'utf8'));
    pin = manifest.version === 1 ? manifest.platforms[getSpeakrsPackagedPlatformKey(platform)].cli : null;
  } catch (error) {
    return refuse('missing-pin', error.message);
  }
  const actual = describeFile(contents);
  if (!pin) return refuse('missing-pin');
  if (actual.sizeBytes !== pin.sizeBytes || actual.sha256 !== pin.sha256) return refuse('checksum-mismatch');
  return { ok: true, reason: null, detail: null, cliPath };
}

module.exports = {
  TINYASR_INTEGRITY_MANIFEST_NAME,
  assertTinyAsrCliArchitecture,
  getTinyAsrCliName,
  inspectPackagedTinyAsrCli,
  writeTinyAsrIntegrityManifest,
};
