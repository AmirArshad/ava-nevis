#!/usr/bin/env node
'use strict';

/**
 * Stage only the manifest-pinned FFmpeg binary into build/resources/ffmpeg/
 * for CI test jobs that skip full app packaging (H-15).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const { BUILD_DOWNLOADS } = require('../build/download-manifest');
const { downloadFile } = require('../build/prepare-resources');

async function stageTestFfmpeg(platform = process.platform) {
  const destDir = path.join(__dirname, '..', 'build', 'resources', 'ffmpeg');
  fs.mkdirSync(destDir, { recursive: true });

  if (platform === 'darwin' || platform === 'linux') {
    const download = platform === 'darwin' ? BUILD_DOWNLOADS.ffmpegMac : BUILD_DOWNLOADS.ffmpegLinux;
    const dest = path.join(destDir, 'ffmpeg');
    await downloadFile(download, dest);
    fs.chmodSync(dest, 0o755);
    return dest;
  }

  if (platform === 'win32') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-win-ffmpeg-'));
    try {
      const zipPath = path.join(tmpDir, 'ffmpeg.zip');
      await downloadFile(BUILD_DOWNLOADS.ffmpegWin, zipPath);
      const zip = new AdmZip(zipPath);
      const entry = zip.getEntries().find(
        (candidate) => !candidate.isDirectory && /(?:^|\/)bin\/ffmpeg\.exe$/i.test(candidate.entryName.replace(/\\/g, '/')),
      );
      if (!entry) {
        throw new Error('bin/ffmpeg.exe not found in ffmpegWin archive');
      }
      const dest = path.join(destDir, 'ffmpeg.exe');
      fs.writeFileSync(dest, entry.getData());
      return dest;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  throw new Error(`Unsupported platform for stage-test-ffmpeg: ${platform}`);
}

if (require.main === module) {
  stageTestFfmpeg().catch((error) => {
    console.error(error && error.stack ? error.stack : String(error));
    process.exit(1);
  });
}

module.exports = { stageTestFfmpeg };
