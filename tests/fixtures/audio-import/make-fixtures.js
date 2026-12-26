#!/usr/bin/env node
'use strict';

/**
 * Makes every file of `fixtures.js` again from nothing: a tone and a plain blue picture that FFmpeg
 * draws itself. Run it by hand, never from the tests: `node tests/fixtures/audio-import/make-fixtures.js`
 */

const { execFileSync } = require('node:child_process');
const { FIXTURES, SPECIAL_FIXTURES, fixturePath, findBundledFfmpeg } = require('./fixtures');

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

// No date, no version of the writer, no name of any kind, and the same bytes every time.
const PLAIN = ['-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact'];
const FAKE_TRACK = '\n  Stream #0:7: Audio: aac, 8000 Hz';

/** The made-up tags and the chapter of a file, in FFmpeg's own text form. */
function tagText(fixture) {
  const fake = fixture.file.startsWith('fake') ? FAKE_TRACK : '';
  const tags = {
    title: 'Made-up title', location: '+12.3456+065.4321/', comment: 'Examplephone 9', 'com.apple.quicktime.make': 'Made-up maker', 'com.apple.quicktime.model': 'Examplephone 9',
    'com.apple.quicktime.location.ISO6709': '+12.3456+065.4321/', ...(fake ? { [`fake${fake}`]: `value${fake}` } : {}),
  };
  const escaped = (text) => text.replace(/[=;#\\\n]/g, '\\$&');
  return [';FFMETADATA1', ...Object.entries(tags).map(([key, value]) => `${escaped(key)}=${escaped(value)}`),
    '[CHAPTER]', 'TIMEBASE=1/1000', 'START=0', 'END=500', `title=${escaped(`Made-up chapter${fake}`)}`, ''].join('\n');
}

function makeFixture(ffmpegPath, fixture) {
  const { writer, picture } = TYPES[fixture.type];
  const { rate, encoder } = AUDIO[fixture.audio] || {};
  const lavfi = (text) => ['-f', 'lavfi', '-i', text];
  const plain = `color=c=blue:size=16x16:rate=1:duration=${fixture.seconds}`;
  const tones = fixture.tones || [440];
  const lengths = tones.map((_, index) => (index === 0 ? fixture.firstSeconds ?? fixture.seconds : fixture.seconds));
  // The picture comes first, as in most real files. A length of 0 for the tone would mean without end.
  const inputs = [...(picture ? [plain] : []), ...tones.map((tone, index) => `sine=frequency=${tone}:sample_rate=${rate}:duration=${lengths[index] || 1}`
    + (lengths[index] ? '' : ',atrim=end_sample=0'))];
  // The writer of MOV files knows no cover picture.
  const cover = fixture.tags && writer !== 'mov' ? inputs.push('color=c=red:size=16x16:rate=1:duration=1') - 1 : null;
  execFileSync(ffmpegPath, [
    '-nostdin', '-v', 'error', ...inputs.flatMap(lavfi),
    ...(fixture.tags ? ['-f', 'ffmetadata', '-i', 'pipe:0'] : []),
    ...inputs.flatMap((_, index) => ['-map', String(index)]),
    ...(picture || []), ...(encoder ? ['-c:a', ...encoder] : []),
    ...(cover === null ? [] : ['-filter:v:1', 'null', '-c:v:1', 'mjpeg', '-pix_fmt:v:1', 'yuvj420p', '-bsf:v:1', 'null', '-disposition:v:1', 'attached_pic']),
    '-threads', '1',
    ...(fixture.tags ? ['-map_metadata', String(inputs.length), '-map_chapters', String(inputs.length)] : ['-map_metadata', '-1']),
    ...(fixture.tags && writer === 'mov' ? ['-movflags', 'use_metadata_tags'] : []),
    ...(fixture.file.startsWith('fake') ? ['-metadata:s:a:0', `language=en${FAKE_TRACK}`] : []),
    ...PLAIN, '-f', writer, '-y', fixturePath(fixture),
  ], { stdio: ['pipe', 'inherit', 'inherit'], input: fixture.tags ? tagText(fixture) : '' });
}

const ffmpegPath = findBundledFfmpeg();
if (!ffmpegPath) throw new Error('No bundled FFmpeg in build/resources/ffmpeg. Set AVANEVIS_TEST_FFMPEG to it.');
[...FIXTURES, ...SPECIAL_FIXTURES].forEach((fixture) => makeFixture(ffmpegPath, fixture));
