'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { FORMATS } = require('../../src/main/audio-import/convert');
const { FIXTURES, fixturePath, findBundledFfmpeg } = require('../fixtures/audio-import/fixtures');

/**
 * What an import of each type needs from FFmpeg: the reader that the ending names, and the decoders of
 * the audio formats that the type usually carries. A type is offered only when the bundled FFmpeg of
 * every platform has all of them. `.m4v` is an MP4 file; FFmpeg's reader called `m4v` is for raw video.
 */
const IMPORT_TYPES = {
  '.mp4': { reader: 'mov', decoders: ['aac', 'mp3float', 'ac3'] },
  '.mov': { reader: 'mov', decoders: ['aac', 'pcm_s16le', 'pcm_s24le'] },
  '.m4v': { reader: 'mov', decoders: ['aac', 'ac3'] },
  '.m4a': { reader: 'mov', decoders: ['aac', 'alac'] },
  '.mkv': { reader: 'matroska', decoders: ['aac', 'opus', 'ac3', 'eac3', 'flac', 'mp3float', 'vorbis'] },
  '.webm': { reader: 'matroska', decoders: ['opus', 'vorbis'] },
  '.avi': { reader: 'avi', decoders: ['mp3float', 'pcm_s16le', 'ac3'] },
  '.wav': { reader: 'wav', decoders: ['pcm_u8', 'pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'pcm_alaw', 'pcm_mulaw'] },
  '.mp3': { reader: 'mp3', decoders: ['mp3float'] },
  '.opus': { reader: 'ogg', decoders: ['opus'] },
};

const SAMPLE_RATE = 16000;
const ffmpegPath = findBundledFfmpeg();
const needsFfmpeg = {
  skip: ffmpegPath ? false : 'no bundled converter was found in build/resources/ffmpeg, and AVANEVIS_TEST_FFMPEG is not set',
};

/** Runs the bundled FFmpeg. Fails when it cannot start, ends with an error or takes more than two minutes. */
function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath, ['-nostdin', '-hide_banner', ...args],
      { encoding: 'buffer', timeout: 120000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`${ffmpegPath} ${args.join(' ')}: ${error.code ?? error.signal}\n${stderr}`));
        else resolve({ stdout, stderr: stderr.toString() });
      });
  });
}

/** The whole names in one of FFmpeg's lists. The line of dashes above the names is as wide as their flags. */
function namesInList(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^ -+$/.test(line));
  assert.ok(start >= 0, `not a list of FFmpeg: ${JSON.stringify(text.slice(0, 200))}`);
  const names = lines.slice(start + 1).flatMap((line) => line.slice(lines[start].length).trim().split(/\s+/)[0].split(',')).filter(Boolean);
  assert.ok(names.length > 0, 'FFmpeg listed nothing');
  return new Set(names);
}

const list = async (option) => namesInList((await ffmpeg([option])).stdout.toString());

/** One line for each reader or decoder that a type needs and FFmpeg does not have. */
function missingFor(types, readers, decoders) {
  return Object.entries(types).flatMap(([ext, needs]) => [
    ...(readers.has(needs.reader) ? [] : [`${ext}: no reader "${needs.reader}"`]),
    ...needs.decoders.filter((name) => !decoders.has(name)).map((name) => `${ext}: no decoder "${name}"`),
  ]);
}

/** Decodes the first audio track the way an import does, to plain samples at one rate. */
async function decode(fixture) {
  const { stdout, stderr } = await ffmpeg([
    '-xerror', '-protocol_whitelist', 'file,pipe', '-f', IMPORT_TYPES[fixture.type].reader, '-i', fixturePath(fixture),
    '-map', '0:a:0', '-vn', '-c:a', 'pcm_s16le', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1',
  ]);
  const streams = [...stderr.matchAll(/^ {2}Stream #0:\d+ -> #0:\d+ \((\w+) \((\w+)\) -> /gm)];
  assert.equal(streams.length, 1, `${fixture.file}: one track is decoded\n${stderr}`);
  const [, audio, decoder] = streams[0];
  let peak = 0;
  for (let at = 0; at + 1 < stdout.length; at += 2) peak = Math.max(peak, Math.abs(stdout.readInt16LE(at)));
  return { audio, decoder: decoder === 'native' ? audio : decoder, seconds: stdout.length / 2 / SAMPLE_RATE, peak };
}

test('a missing reader or decoder is named with its ending, by whole names', () => {
  const readers = namesInList('Formats:\r\n D.. = Demuxing supported\r\n ---\r\n D   m4v             raw MPEG-4 video\r\n'
    + ' D   matroska,webm   Matroska / WebM\r\n D d lavfi           Libavfilter virtual input device\r\n');
  assert.deepEqual([...readers], ['m4v', 'matroska', 'webm', 'lavfi']);
  const decoders = namesInList('Decoders:\n A..... = Audio\n ------\n A....D mp3float             MP3 (codec mp3)\n'
    + ' A....D libopus              libopus Opus (codec opus)\n');
  assert.deepEqual(missingFor({
    '.m4v': { reader: 'mov', decoders: ['mp3float'] },
    '.mkv': { reader: 'matroska', decoders: ['mp3', 'opus'] },
  }, readers, decoders), ['.m4v: no reader "mov"', '.mkv: no decoder "mp3"', '.mkv: no decoder "opus"']);
  assert.throws(() => namesInList(''), /not a list of FFmpeg/);
  assert.throws(() => namesInList('Decoders:\n ------\n'), /listed nothing/);
});

test('the types that import today are read the way the app reads them', () => {
  for (const [ext, reader] of Object.entries(FORMATS)) assert.equal(IMPORT_TYPES[ext]?.reader, reader, ext);
});

test('the bundled converter has every reader and decoder that the import types need', needsFfmpeg, async (t) => {
  const version = (await ffmpeg(['-version'])).stdout.toString().split(/\r?\n/)[0];
  assert.match(version, /^ffmpeg version /);
  t.diagnostic(`converter: ${path.relative(process.cwd(), ffmpegPath)}`);
  t.diagnostic(version);
  const [readers, decoders] = await Promise.all([list('-demuxers'), list('-decoders')]);
  assert.deepEqual(missingFor(IMPORT_TYPES, readers, decoders), []);
});

test('the bundled converter can write the library file and is able to use files and pipes', needsFfmpeg, async () => {
  const [encoders, writers, protocols] = await Promise.all([list('-encoders'), list('-muxers'), ffmpeg(['-protocols'])]);
  assert.ok(encoders.has('libopus'), 'no encoder "libopus"');
  assert.ok(writers.has('opus'), 'no writer "opus"');
  const [input, output] = protocols.stdout.toString().split(/^Output:/m).map((part) => part.split(/\s+/));
  for (const name of ['file', 'pipe']) {
    assert.ok(input.includes(name), `no input protocol "${name}"`);
    assert.ok(output?.includes(name), `no output protocol "${name}"`);
  }
});

test('the made-up files are the ones on the list, with every decoder of the new types', () => {
  const others = ['README.md', 'fixtures.js', 'make-fixtures.js'];
  const files = fs.readdirSync(path.dirname(fixturePath(FIXTURES[0]))).filter((name) => !others.includes(name));
  assert.deepEqual(files.sort(), FIXTURES.map((fixture) => fixture.file).sort());
  for (const [ext, { decoders }] of Object.entries(IMPORT_TYPES)) {
    if (Object.hasOwn(FORMATS, ext)) continue;
    // FFmpeg reads the MP3 format with its decoder `mp3float`; the others have the name of the format.
    const covered = FIXTURES.filter((fixture) => fixture.type === ext).map(({ audio }) => (audio === 'mp3' ? 'mp3float' : audio));
    assert.deepEqual(covered.sort(), [...decoders].sort(), ext);
  }
});

for (const fixture of FIXTURES) {
  test(`the bundled converter reads the sound of ${fixture.file}`, needsFfmpeg, async () => {
    const heard = await decode(fixture);
    assert.equal(heard.audio, fixture.audio);
    assert.ok(IMPORT_TYPES[fixture.type].decoders.includes(heard.decoder), `${heard.decoder} is not on the list of ${fixture.type}`);
    assert.ok(Math.abs(heard.seconds - fixture.seconds) < 0.15, `${heard.seconds} seconds instead of ${fixture.seconds}`);
    assert.ok(heard.peak > 1000, `the tone is not there: the loudest sample is ${heard.peak}`);
  });
}
