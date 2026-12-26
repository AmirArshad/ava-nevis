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

const special = (name, type, audio, tones, more = {}) => ({
  file: `${name}${type}`, type, audio, tracks: tones.length, seconds: 1, tones, ...more,
});

/**
 * Files with something out of the ordinary. `tones` has the pitch of each audio track in Hz, so that a
 * test can tell which one it hears. `firstSeconds` is the length of the first track when it is not 1.
 */
const SPECIAL_FIXTURES = [
  special('no-audio', '.mp4', null, []),
  special('no-audio', '.mkv', null, []),
  special('no-audio', '.avi', null, []),
  special('two-tracks', '.mp4', 'aac', [440, 880]),
  special('three-tracks', '.mkv', 'aac', [440, 880, 1320]),
  special('two-tracks', '.avi', 'mp3', [440, 880]),
  special('empty-first', '.mkv', 'aac', [440, 880], { firstSeconds: 0 }),
  special('short-first', '.mov', 'pcm_s16le', [440, 880], { firstSeconds: 0.02 }),
  // A place, a device and a chapter; the MP4 file has a cover picture too.
  special('tagged', '.mov', 'aac', [440], { tags: true }),
  special('tagged', '.mp4', 'aac', [440], { tags: true }),
  // The same, with a tag, a chapter and a language that pose as lines about more tracks.
  special('fake-tracks', '.mkv', 'aac', [440], { tags: true }),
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

module.exports = { FIXTURES, SPECIAL_FIXTURES, fixturePath, findBundledFfmpeg };
