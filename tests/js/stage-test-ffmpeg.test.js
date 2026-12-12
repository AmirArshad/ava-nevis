'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const { stageTestFfmpeg } = require('../../scripts/stage-test-ffmpeg');

test('stageTestFfmpeg stages POSIX ffmpeg with executable permissions', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-stage-ffmpeg-posix-'));
  try {
    for (const platform of ['darwin', 'linux']) {
      const destDir = path.join(tempDir, platform);
      let seenDownload = null;
      const staged = await stageTestFfmpeg(platform, {
        destDir,
        async downloadFileFn(download, dest) {
          seenDownload = download;
          fs.writeFileSync(dest, `fake-${platform}-ffmpeg`);
        },
      });
      assert.equal(staged, path.join(destDir, 'ffmpeg'));
      assert.equal(fs.readFileSync(staged, 'utf8'), `fake-${platform}-ffmpeg`);
      assert.ok(seenDownload && seenDownload.sha256);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(staged).mode & 0o111, 0o111);
      }
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('stageTestFfmpeg extracts Windows bin/ffmpeg.exe atomically and fails closed when missing', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-stage-ffmpeg-win-'));
  try {
    const destDir = path.join(tempDir, 'win-good');
    const staged = await stageTestFfmpeg('win32', {
      destDir,
      async downloadFileFn(_download, zipPath) {
        const zip = new AdmZip();
        zip.addFile('ffmpeg-8.1.2/bin/ffmpeg.exe', Buffer.from('MZ-fake-ffmpeg'));
        zip.writeZip(zipPath);
      },
    });
    assert.equal(staged, path.join(destDir, 'ffmpeg.exe'));
    assert.equal(fs.readFileSync(staged, 'utf8'), 'MZ-fake-ffmpeg');
    assert.deepEqual(fs.readdirSync(destDir), ['ffmpeg.exe']);

    const badDir = path.join(tempDir, 'win-bad');
    await assert.rejects(
      () => stageTestFfmpeg('win32', {
        destDir: badDir,
        async downloadFileFn(_download, zipPath) {
          const zip = new AdmZip();
          zip.addFile('ffmpeg-8.1.2/README.txt', Buffer.from('no binary'));
          zip.writeZip(zipPath);
        },
      }),
      /bin\/ffmpeg\.exe not found/,
    );
    assert.deepEqual(fs.readdirSync(badDir), []);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('stageTestFfmpeg rejects unsupported platforms', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-stage-ffmpeg-bad-'));
  try {
    await assert.rejects(
      () => stageTestFfmpeg('freebsd', { destDir: tempDir }),
      /Unsupported platform/,
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
