'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');

const tone = (type, audio) => ({
  file: `tone-${audio.replaceAll('_', '-')}${type}`, type, audio, tracks: 1, seconds: 1,
});

/**
 * Every made-up file in this folder: its type, the audio format as FFmpeg names it, how many audio
 * tracks it has and how long its sound is. `make-fixtures.js` makes them all from this list.
 */
const FIXTURES = [
  tone('.mp4', 'aac'), tone('.mp4', 'mp3'), tone('.mp4', 'ac3'),
  tone('.mov', 'aac'), tone('.mov', 'pcm_s16le'), tone('.mov', 'pcm_s24le'),
  tone('.m4v', 'aac'), tone('.m4v', 'ac3'),
  tone('.m4a', 'aac'), tone('.m4a', 'alac'),
  tone('.mkv', 'aac'), tone('.mkv', 'opus'), tone('.mkv', 'ac3'), tone('.mkv', 'eac3'),
  tone('.mkv', 'flac'), tone('.mkv', 'mp3'), tone('.mkv', 'vorbis'),
  tone('.webm', 'opus'), tone('.webm', 'vorbis'),
  tone('.avi', 'mp3'), tone('.avi', 'pcm_s16le'), tone('.avi', 'ac3'),
];

const fixturePath = (fixture) => path.join(__dirname, fixture.file);

/**
 * The FFmpeg that the app bundles for this platform, or null when there is none here. A path that was
 * given counts also when nothing is there, and an FFmpeg on the PATH never does.
 */
function findBundledFfmpeg(env = process.env, platform = process.platform) {
  if (env.AVANEVIS_TEST_FFMPEG) return path.resolve(env.AVANEVIS_TEST_FFMPEG);
  const bundled = path.join(ROOT, 'build', 'resources', 'ffmpeg', platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  return fs.existsSync(bundled) ? bundled : null;
}

module.exports = { FIXTURES, fixturePath, findBundledFfmpeg };
