#!/usr/bin/env node
'use strict';

/**
 * Makes every file of `fixtures.js` again from nothing: a tone and a plain blue picture that FFmpeg
 * draws itself. Run it by hand, never from the tests: `node tests/fixtures/audio-import/make-fixtures.js`
 */

const { execFileSync } = require('node:child_process');
const { FIXTURES, fixturePath, findBundledFfmpeg } = require('./fixtures');

// H.264 without the text that its encoder writes into the first picture.
const H264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-bsf:v', 'filter_units=remove_types=6'];
// The writer of each type, and its picture. An M4A has none.
const TYPES = {
  '.mp4': { writer: 'mp4', picture: H264 },
  '.mov': { writer: 'mov', picture: H264 },
  '.m4v': { writer: 'ipod', picture: H264 },
  '.m4a': { writer: 'ipod', picture: null },
  '.mkv': { writer: 'matroska', picture: H264 },
  '.webm': { writer: 'webm', picture: ['-c:v', 'libvpx'] },
  // Without the smaller index, 8 KB of each AVI would be empty.
  '.avi': { writer: 'avi', picture: ['-c:v', 'mpeg4', '-reserve_index_space', '280'] },
};
// A low rate keeps the files small. AC-3 starts at 32,000 Hz.
const AUDIO = {
  aac: { rate: 16000, encoder: ['aac', '-b:a', '16k'] },
  mp3: { rate: 16000, encoder: ['libmp3lame', '-b:a', '16k'] },
  ac3: { rate: 32000, encoder: ['ac3', '-b:a', '32k'] },
  eac3: { rate: 32000, encoder: ['eac3', '-b:a', '32k'] },
  opus: { rate: 48000, encoder: ['libopus', '-b:a', '16k'] },
  vorbis: { rate: 16000, encoder: ['libvorbis', '-q:a', '0'] },
  flac: { rate: 4000, encoder: ['flac'] },
  alac: { rate: 4000, encoder: ['alac'] },
  pcm_s16le: { rate: 4000, encoder: ['pcm_s16le'] },
  pcm_s24le: { rate: 4000, encoder: ['pcm_s24le'] },
};

function makeFixture(ffmpegPath, fixture) {
  const { writer, picture } = TYPES[fixture.type];
  const { rate, encoder } = AUDIO[fixture.audio];
  const sound = ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=${rate}:duration=${fixture.seconds}`];
  const plain = ['-f', 'lavfi', '-i', `color=c=blue:size=16x16:rate=1:duration=${fixture.seconds}`];
  execFileSync(ffmpegPath, [
    '-nostdin', '-v', 'error',
    // The picture comes first, as in most real files.
    ...(picture ? [...plain, ...sound, '-map', '0:v', '-map', '1:a', ...picture] : [...sound, '-map', '0:a']),
    '-c:a', ...encoder, '-threads', '1',
    // No date, no version of the writer, no name of any kind, and the same bytes every time.
    '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact',
    '-f', writer, '-y', fixturePath(fixture),
  ], { stdio: 'inherit' });
}

const ffmpegPath = findBundledFfmpeg();
if (!ffmpegPath) throw new Error('No bundled FFmpeg in build/resources/ffmpeg. Set AVANEVIS_TEST_FFMPEG to it.');
FIXTURES.forEach((fixture) => makeFixture(ffmpegPath, fixture));
