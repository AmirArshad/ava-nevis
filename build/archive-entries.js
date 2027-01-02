'use strict';

// Reads the zip archives of a build. The tar archives go through extract-python-archive.py, which
// refuses the same names.

const AdmZip = require('adm-zip');

const { isZipSymlinkEntry } = require('./shared/ai-addon-archive-helpers');

const FFMPEG_LICENSE_NAMES = Object.freeze(['LICENSE', 'COPYING.GPLv3', 'COPYING', 'license.txt']);

function isUnsafeEntryName(name) {
  return !name
    || /[\0\\]/.test(name)
    || name.startsWith('/')
    || /^[a-zA-Z]:/.test(name)
    || name.split('/').includes('..');
}

/** Opens a zip and refuses it as a whole when one entry could be written outside its folder. */
function openSafeZip(zipPath) {
  const zip = new AdmZip(zipPath);
  for (const entry of zip.getEntries()) {
    if (isUnsafeEntryName(entry.entryName)) {
      throw new Error(`Refusing unsafe zip archive entry path: ${JSON.stringify(entry.entryName)}`);
    }
    if (isZipSymlinkEntry(entry)) {
      throw new Error(`Refusing link in zip archive: ${entry.entryName}`);
    }
  }
  return zip;
}

/**
 * The two files the Windows build takes from the FFmpeg zip. They are read from the archive itself,
 * so there is no extraction folder an older version could be left in.
 */
function readWindowsFfmpegArchive(zipPath) {
  const zip = openSafeZip(zipPath);
  const binaries = zip.getEntries().filter((entry) => /^[^/]+\/bin\/ffmpeg\.exe$/.test(entry.entryName));
  if (binaries.length !== 1) {
    throw new Error(binaries.length === 0
      ? 'bin/ffmpeg.exe not found in ffmpegWin archive'
      : 'ffmpegWin archive contains more than one bin/ffmpeg.exe');
  }
  const root = binaries[0].entryName.split('/')[0];
  const licenseName = FFMPEG_LICENSE_NAMES.find((name) => zip.getEntry(`${root}/${name}`));
  return {
    binary: binaries[0].getData(),
    license: licenseName ? { name: licenseName, contents: zip.getEntry(`${root}/${licenseName}`).getData() } : null,
  };
}

module.exports = { openSafeZip, readWindowsFfmpegArchive };
