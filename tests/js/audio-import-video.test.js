'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { createAudioImportService } = require('../../src/main/audio-import-service');
const { createAudioConverter } = require('../../src/main/audio-import/convert');
const { isCutOff } = require('../../src/main/audio-import/cut-off');
const { createFactsReader } = require('../../src/main/audio-import/facts');
const { FIXTURES, SPECIAL_FIXTURES, fixturePath, findBundledFfmpeg } = require('../fixtures/audio-import/fixtures');
const { fakeDecoder } = require('../fixtures/audio-import/stand-in-decoder');

const run = promisify(execFile);
const ffmpegPath = findBundledFfmpeg();
const needsFfmpeg = { skip: ffmpegPath ? false : 'no bundled converter was found in build/resources/ffmpeg, and AVANEVIS_TEST_FFMPEG is not set' };

const INVALID = { success: false, code: 'IMPORT_INVALID_AUDIO', error: 'Couldn’t read the audio in this file. It may be damaged or incomplete. Choose another file.' };
const NO_AUDIO = { success: false, code: 'IMPORT_NO_AUDIO_TRACK', error: 'This file has no audio track. Choose another file.' };
const CHANGED = { success: false, code: 'IMPORT_SOURCE_CHANGED', error: 'The file changed during the import. Wait until it is complete, then try again.' };
const TOO_LONG = { success: false, code: 'IMPORT_TOO_LONG', error: 'This file is longer than 7 days and can’t be imported. Choose a shorter file.' };
const FACTS = ['-nostdin', '-hide_banner'];

const special = (file) => SPECIAL_FIXTURES.find((fixture) => fixture.file === file) || assert.fail(file);
const bytesOf = (file) => fs.readFile(fixturePath({ file }));
const hashOf = async (file) => createHash('sha256').update(await fs.readFile(file)).digest('hex');

/** Runs several at once, but not so many that a slow computer has nothing else to do. */
async function each(items, work, workers = 3) {
  const left = [...items.entries()];
  await Promise.all(Array.from({ length: workers }, async () => {
    for (let next = left.shift(); next; next = left.shift()) await work(next[1], next[0]);
  }));
}

/** What is in an imported file: how long it is, the pitch of its sound in Hz, and everything it says about itself. */
async function listen(file) {
  const { stdout, stderr } = await run(ffmpegPath, [...FACTS, '-i', file, '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'],
    { encoding: 'buffer', maxBuffer: 64e6 });
  const about = stderr.toString().split(/^Stream mapping:/m)[0];
  let crossings = 0;
  for (let at = 2; at + 1 < stdout.length; at += 2) if (stdout.readInt16LE(at - 2) < 0 && stdout.readInt16LE(at) >= 0) crossings += 1;
  const seconds = stdout.length / 32000;
  // Without the first line, which has the path of the file.
  return { seconds, pitch: crossings / seconds, about: about.replace(/^Input #0.*\r?\n/m, '') };
}

/** Imports files with a service of its own for each. Checks after every one what must always hold. */
async function setUp(t, conversion = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'avanevis-import-video-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let count = 0;
  const begin = async (name, { changes = false, gone = false, ...options } = {}) => {
    // A path with forward slashes, which Windows takes too, is the one from which FFmpeg finds a neighbour.
    const source = path.join(root, name).replaceAll(path.sep, '/');
    const recordings = path.join(root, `recordings-${count += 1}`);
    const events = [];
    let saved = null;
    const service = createAudioImportService({
      dialog: { showOpenDialog: async () => ({ filePaths: [source] }) }, getMainWindow: () => null,
      getRecordingsDir: () => recordings, ffmpegPath: ffmpegPath || 'no converter',
      isQuitCommitted: () => false, validateImportSelection: async () => {},
      sendToRenderer: (channel, payload) => { assert.equal(channel, 'import-audio-progress'); events.push(payload); },
      finalizeRecordingTranscription: async ({ audioPath, duration }) => {
        saved = { duration, ...await listen(audioPath) };
        return { success: true, meeting: { id: 'saved' } };
      },
      conversion: { ...conversion, ...options },
    });
    const before = await hashOf(source);
    assert.equal((await service.select()).success, true, name);
    const result = service.start({}).then(async (reply) => {
      // Nothing holds the source any more, and nothing is left of the import.
      if (!gone) {
        await fs.rename(source, `${source}.moved`);
        await fs.rename(`${source}.moved`, source);
        if (!changes) assert.equal(await hashOf(source), before, `${name}: the source is as it was`);
      }
      assert.deepEqual(await fs.readdir(recordings), [], `${name}: nothing is left in the recordings folder`);
      assert.doesNotMatch(reply.error || '', /ffmpeg|\[|0x|avanevis-import|\.(mp4|mov|mkv|avi)/i);
      assert.equal(Boolean(saved), reply.success, `${name}: only a success is saved`);
      return { reply, saved, events };
    });
    return { service, result, recordings, events, source };
  };
  return {
    root,
    begin,
    file: (name) => path.join(root, name),
    put: (name, bytes) => fs.writeFile(path.join(root, name), bytes),
    /** Puts existing tracks into another file. Nothing is encoded. */
    copy: (from, name, ...args) => run(ffmpegPath, [...FACTS, '-v', 'error', '-i', from, '-map', '0:v?', '-map', '0:a', '-c', 'copy', ...args, '-y', path.join(root, name)]),
    start: async (name, options) => (await begin(name, options)).result,
    startBytes: async (name, bytes, options) => { await fs.writeFile(path.join(root, name), bytes); return (await begin(name, options)).result; },
  };
}

/** A WAV made from bytes, 16 bits a sample, with a tone in it. */
function wavBytes({ rate, seconds, pitch = 440 }) {
  const samples = Math.round(rate * seconds);
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(36 + samples * 2, 4);
  bytes.write('WAVEfmt ', 8);
  [[16, 16], [24, rate], [28, rate * 2], [40, samples * 2]].forEach(([at, value]) => bytes.writeUInt32LE(value, at));
  [[20, 1], [22, 1], [32, 2], [34, 16]].forEach(([at, value]) => bytes.writeUInt16LE(value, at));
  bytes.write('data', 36);
  for (let index = 0; index < samples; index += 1) bytes.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * pitch * index / rate)), 44 + index * 2);
  return bytes;
}

function assertSound(saved, { seconds = 1, pitch = 440 }, name) {
  assert.ok(saved, `${name}: it was saved`);
  for (const length of [saved.duration, saved.seconds]) assert.ok(Math.abs(length - seconds) < 0.15, `${name}: ${length} seconds instead of ${seconds}`);
  assert.ok(Math.abs(saved.pitch - pitch) < pitch * 0.12, `${name}: ${saved.pitch} Hz instead of ${pitch}`);
}

/**
 * The samples that the converter hands to the encoder, with its own arguments. `stamps` gives the frames of 20 ms
 * other time stamps before the filters of the converter see them.
 */
async function storedSamples(source, stamps) {
  const output = `${source}.samples`;
  const converter = createAudioConverter({
    ffmpegPath,
    spawn: (command, args, options) => {
      const changed = [...args];
      const codec = changed.indexOf('libopus');
      if (codec > 0) changed.splice(codec, 3, 'pcm_s16le', '-f', 's16le');
      const filters = changed.indexOf('-af') + 1;
      if (codec > 0 && stamps) changed[filters] = `asetnsamples=960,asetpts='${stamps}',${changed[filters]}`;
      return spawn(command, changed, options);
    },
  });
  const seconds = await converter.convert(source, output, {});
  const bytes = await fs.readFile(output);
  return { seconds, samples: Array.from({ length: bytes.length / 2 }, (_, index) => bytes.readInt16LE(index * 2)) };
}

// Each test starts FFmpeg several times and waits for it, so some of them run side by side.
describe('importing a video', { concurrency: 4 }, () => {
  // --- choosing a file --------------------------------------------------------------------------------

  test('the dialog offers audio and video together, and the reply says which of the two was chosen', async () => {
    let asked;
    let chosen;
    const service = createAudioImportService({
      dialog: { showOpenDialog: async (_window, options) => { asked = options; return { filePaths: [path.join('private', chosen)] }; } },
      getMainWindow: () => null, isQuitCommitted: () => false,
    });
    const kinds = { mp3: 'audio', wav: 'audio', opus: 'audio', m4a: 'audio', mp4: 'video', mov: 'video', m4v: 'video', mkv: 'video', webm: 'video', avi: 'video' };
    for (const [ending, kind] of Object.entries(kinds)) {
      chosen = `call.${ending.toUpperCase()}`;
      assert.deepEqual(await service.select(), { success: true, name: chosen, kind });
    }
    assert.deepEqual(asked.filters, [{ name: 'Audio and video', extensions: Object.keys(kinds) }]);
    for (chosen of ['call.txt', 'call.m3u8', 'call', 'call.constructor', '.mp4']) {
      const reply = await service.select();
      assert.deepEqual(reply, { success: false, code: 'IMPORT_UNSUPPORTED_TYPE', error: 'Can’t import this type of file. Choose another file.' });
      assert.deepEqual(await service.start({}), { success: false, error: 'Choose a file first.' });
    }
  });

  // --- what imports -----------------------------------------------------------------------------------

  test('a file of every new type imports, with the right sound and length and nothing but sound', needsFfmpeg, async (t) => {
    const { put, start } = await setUp(t);
    await each(FIXTURES, async ({ file }) => {
      await put(file, await bytesOf(file));
      const { reply, saved, events } = await start(file);
      assert.deepEqual(reply, { success: true, meeting: { id: 'saved' }, audioTracks: 1 }, file);
      assertSound(saved, {}, file);
      assert.equal(saved.about.match(/Stream #/g).length, 1, saved.about);
      assert.deepEqual([events[0], events.at(-1)], [{ phase: 'preparing' }, { phase: 'saving' }]);
      const { totalSeconds, ...others } = events[1];
      assert.deepEqual(others, { phase: 'preparing', audioTracks: 1, doneSeconds: 0 });
      // FFmpeg counts the length of an AVI in whole pictures.
      assert.ok(totalSeconds >= 1 && totalSeconds <= 2, `${file}: ${totalSeconds}`);
    });
  });

  test('WAV, MP3 and Opus files are not taken for changed ones, and the reply counts their tracks', needsFfmpeg, async (t) => {
    const { put, copy, start, file } = await setUp(t);
    await put('call.wav', wavBytes({ rate: 16000, seconds: 1 }));
    await copy(fixturePath({ file: 'tone-mp3.mkv' }), 'call.mp3', '-vn');
    await copy(fixturePath({ file: 'tone-opus.mkv' }), 'call.opus', '-vn');
    await each(['call.wav', 'call.mp3', 'call.opus'], async (name) => {
      // A time that has been read since, and one between two whole seconds, are no change.
      await fs.utimes(file(name), new Date(), new Date(1600000000123));
      const { reply, saved } = await start(name);
      assert.equal(reply.audioTracks, 1, JSON.stringify(reply));
      assertSound(saved, {}, name);
    });
  });

  test('stereo stays stereo', needsFfmpeg, async (t) => {
    const { put, copy, start, file } = await setUp(t);
    const mono = wavBytes({ rate: 16000, seconds: 1 });
    const stereo = Buffer.from(mono);
    stereo.writeUInt16LE(2, 22);
    stereo.writeUInt32LE(8000, 24);
    stereo.writeUInt16LE(4, 32);
    await put('stereo.wav', stereo);
    await copy(file('stereo.wav'), 'stereo.mov');
    assert.match((await start('stereo.mov')).saved.about, /Audio: opus, 48000 Hz, stereo/);
  });

  /** A Matroska file whose length is made into empty space, as a recorder leaves it that did not close its file. */
  function withoutLength(bytes) {
    const changed = Buffer.from(bytes);
    Buffer.from('ec89', 'hex').copy(changed, changed.indexOf(Buffer.from('448988', 'hex')));
    return changed;
  }

  test('files without a stated size or index import to their end', needsFfmpeg, async (t) => {
    const { copy, start, startBytes, put } = await setUp(t);
    await copy(fixturePath({ file: 'tone-aac.mp4' }), 'front.mp4', '-movflags', '+faststart');
    await copy(fixturePath({ file: 'tone-aac.mp4' }), 'pieces.mp4', '-movflags', '+frag_keyframe+empty_moov');
    const { stdout } = await run(ffmpegPath, [...FACTS, '-v', 'error', '-i', fixturePath({ file: 'tone-aac.mkv' }), '-map', '0', '-c', 'copy', '-f', 'matroska', 'pipe:1'], { encoding: 'buffer' });
    await put('live.mkv', withoutLength(stdout));
    const crashed = await bytesOf('tone-pcm-s16le.avi');
    crashed.writeUInt32LE(0, 4);
    await put('crashed.avi', crashed.subarray(0, crashed.lastIndexOf('idx1')));
    await each(['front.mp4', 'pieces.mp4', 'live.mkv', 'crashed.avi'], async (name) => assertSound((await start(name)).saved, {}, name));
    const { events } = await start('live.mkv');
    assert.equal(Object.hasOwn(events[1], 'totalSeconds'), false, 'a length that is not stated is not guessed');
    // A mistake of some writers, which is no missing sound.
    const counted = await bytesOf('tone-pcm-s16le.avi');
    counted.writeUInt32LE(counted.length, 4);
    assertSound((await startBytes('counted.avi', counted)).saved, {}, 'counted.avi');
  });

  // --- tracks -----------------------------------------------------------------------------------------

  test('a file without an audio track is refused as such', needsFfmpeg, async (t) => {
    const { put, start } = await setUp(t);
    await each(SPECIAL_FIXTURES.filter(({ tracks }) => !tracks), async ({ file }) => {
      await put(file, await bytesOf(file));
      const { reply, events } = await start(file);
      assert.deepEqual(reply, NO_AUDIO, file);
      assert.deepEqual(events, [{ phase: 'preparing' }]);
    });
  });

  test('a file that cannot be opened as its type is not called one without an audio track', needsFfmpeg, async (t) => {
    const { startBytes } = await setUp(t);
    const [mkv, mp4, avi] = await Promise.all(['tone-aac.mkv', 'tone-aac.mp4', 'tone-mp3.avi'].map(bytesOf));
    const files = {
      'text.mp4': Buffer.from('only text'), 'text.mkv': Buffer.from('only text'), 'text.avi': Buffer.from('only text'), 'empty.mov': Buffer.alloc(0),
      // Cut off before the tracks, between them, and after them.
      ...Object.fromEntries([50, 150, 250, 350, 450, 550, 650, 750].map((at) => [`${at}.mkv`, mkv.subarray(0, at)])),
      'box.mp4': mp4.subarray(0, 20), 'header.avi': avi.subarray(0, 150), 'pictures.avi': avi.subarray(0, 260),
      // Another type than the ending says.
      'mkv.mp4': mkv, 'mp4.mkv': mp4, 'avi.mov': avi, 'mp4.avi': mp4, 'wav.mp4': wavBytes({ rate: 8000, seconds: 1 }), 'mkv.wav': mkv, 'mp4.opus': mp4,
    };
    await each(Object.entries(files), async ([name, bytes]) => {
      const { reply } = await startBytes(name, bytes);
      assert.deepEqual({ ...reply, audioTracks: undefined }, { ...INVALID, audioTracks: undefined }, name);
    });
  });

  test('of several audio tracks the first is imported, and the reply says how many there are', needsFfmpeg, async (t) => {
    const { put, start } = await setUp(t);
    await each(['two-tracks.mp4', 'two-tracks.avi', 'three-tracks.mkv'].map(special), async ({ file, tracks, tones }) => {
      await put(file, await bytesOf(file));
      const { reply, saved, events } = await start(file);
      assert.equal(reply.audioTracks, tracks, file);
      assert.equal(events[1].audioTracks, tracks, file);
      assertSound(saved, { pitch: tones[0] }, file);
    });
  });

  test('a first track with nothing in it is refused with the number of tracks, and one with a few samples imports as that', needsFfmpeg, async (t) => {
    const { startBytes } = await setUp(t);
    assert.deepEqual((await startBytes('empty.mkv', await bytesOf('empty-first.mkv'))).reply, { ...INVALID, audioTracks: 2 });
    const { reply, saved } = await startBytes('short.mov', await bytesOf('short-first.mov'));
    assert.deepEqual([reply.success, reply.audioTracks], [true, 2]);
    assert.ok(saved.duration > 0 && saved.duration < 0.1, `${saved.duration}`);
  });

  test('a track of an unknown format is counted, and one that cannot be decoded is refused', needsFfmpeg, async (t) => {
    const { startBytes } = await setUp(t);
    const unknown = await bytesOf('two-tracks.mp4');
    // The second track, then the first.
    unknown.write('zzzz', unknown.lastIndexOf('mp4a'));
    const { reply, saved } = await startBytes('second.mp4', unknown);
    assert.equal(reply.audioTracks, 2);
    assertSound(saved, {}, 'second.mp4');
    const first = await bytesOf('three-tracks.mkv');
    first.write('A_XYZ', first.indexOf('A_AAC'));
    assert.deepEqual((await startBytes('first.mkv', first)).reply, { ...INVALID, audioTracks: 3 });
  });

  test('a picture that FFmpeg cannot describe hides neither the number of tracks nor a refused sample rate', needsFfmpeg, async (t) => {
    const { copy, put, file, startBytes } = await setUp(t);
    /** The same Matroska file with a picture of an unknown format and no size. */
    const spoil = (bytes) => {
      const changed = Buffer.from(bytes);
      const codec = bytes.indexOf('V_');
      changed.write('V_X', codec);
      const at = [...bytes.keys()].find((index) => bytes[index] === 0xb0 && (bytes[index + 1] & 0xf0) === 0x80 && bytes[index + 2 + (bytes[index + 1] & 15)] === 0xba);
      const width = bytes[at + 1] & 15;
      changed.fill(0, at + 2, at + 2 + width);
      const height = at + 2 + width;
      changed.fill(0, height + 2, height + 2 + (bytes[height + 1] & 15));
      return changed;
    };
    const { reply, saved } = await startBytes('three.mkv', spoil(await bytesOf('three-tracks.mkv')));
    assert.equal(reply.audioTracks, 3);
    assertSound(saved, {}, 'three.mkv');
    await put('low.wav', wavBytes({ rate: 999, seconds: 1, pitch: 100 }));
    await run(ffmpegPath, [...FACTS, '-v', 'error', '-i', fixturePath({ file: 'tone-aac.mkv' }), '-i', file('low.wav'), '-map', '0:v', '-map', '1:a', '-c', 'copy', file('low.mkv')]);
    assert.equal((await startBytes('low-spoiled.mkv', spoil(await fs.readFile(file('low.mkv'))))).reply.code, 'IMPORT_SAMPLE_RATE');
  });

  test('a file whose audio tracks cannot be listed is refused, never imported without their number', async (t) => {
    const { put, begin } = await setUp(t);
    await put('odd.mkv', Buffer.alloc(4000, 1));
    const decoder = fakeDecoder();
    const { result } = await begin('odd.mkv', decoder.options);
    const facts = await decoder.child(1);
    await facts.says('stderr', "Input #0, matroska,webm, from 'x':\n  Duration: 00:00:01.00, start: 0.000000, bitrate: 30 kb/s\n  Stream #0:0: Audio: aac, 16000 Hz, mono\n  Stream #0:1: Audio: none\n");
    await facts.end(1);
    assert.deepEqual((await result).reply, INVALID);
    assert.equal(decoder.children.length, 1, 'nothing was converted');
  });

  test('sound that starts late or has a hole keeps its place in time, and the stated length is that of the stored audio', needsFfmpeg, async (t) => {
    const { copy, start } = await setUp(t);
    const holes = { late: ['TS+30/TB', 31], hole: ['TS+if(gt(TS*TB,0.5),30/TB,0)', 31] };
    const files = Object.entries(holes).flatMap(([name, [ts, seconds]]) => [['tone-aac.mp4', '.mp4'], ['tone-aac.mov', '.mov'], ['tone-opus.webm', '.webm'], ['tone-opus.webm', '.mkv']]
      .map(([from, ext]) => ({ from, name: `${name}${ext}`, ts, seconds })));
    // Silence is made in memory, so one hole is never filled with more than ten minutes of it.
    files.push({ from: 'tone-opus.webm', name: 'endless.mkv', ts: 'TS+if(gt(TS*TB,0.5),7200/TB,0)', seconds: 601 });
    await each(files, async ({ from, name, ts, seconds }) => {
      await copy(fixturePath({ file: from }), name, '-bsf:a', `setts=ts='${ts}'`);
      const { reply, saved } = await start(name);
      assert.equal(reply.success, true, name);
      assert.ok(Math.abs(saved.seconds - seconds) < 0.3, `${name}: ${saved.seconds} seconds stored instead of ${seconds}`);
      assert.ok(Math.abs(saved.duration - saved.seconds) < 0.1, `${name}: ${saved.duration} seconds stated, ${saved.seconds} stored`);
    });
  });

  test('sound whose time stamps go back is kept whole, and many small holes do not add up', needsFfmpeg, async (t) => {
    const { copy, put, file, start, startBytes } = await setUp(t);
    await put('long.wav', wavBytes({ rate: 4000, seconds: 4 }));
    await copy(file('long.wav'), 'back.mkv', '-cluster_time_limit', '500', '-write_crc32', '0');
    const bytes = await fs.readFile(file('back.mkv'));
    let moved = 0;
    for (const at of positions(bytes, Buffer.from('1f43b675', 'hex'))) {
      const time = bytes.indexOf(0xe7, at + 4);
      if (bytes[time + 1] !== 0x82 || bytes.readUInt16BE(time + 2) < 2000) continue;
      bytes.writeUInt16BE(bytes.readUInt16BE(time + 2) - 1000, time + 2);
      moved += 1;
    }
    assert.ok(moved > 1, `${moved} pieces were moved`);
    const back = await startBytes('jump.mkv', bytes);
    assertSound(back.saved, { seconds: 4 }, 'jump.mkv');
    // 80 ms after every fourth packet, each less than what is filled at once.
    await copy(file('long.wav'), 'holes.mkv', '-bsf:a', "setts=ts='TS+floor(N/4)*0.08/TB'");
    const { stdout } = await run(ffmpegPath, [...FACTS, '-v', 'error', '-i', file('holes.mkv'), '-map', '0:a', '-c', 'copy', '-f', 'framecrc', '-']);
    const packets = stdout.trim().split(/\r?\n/).filter((line) => !line.startsWith('#')).length;
    const { saved } = await start('holes.mkv');
    const seconds = 4 + Math.floor((packets - 1) / 4) * 0.08;
    assert.ok(seconds > 4.4, `${packets} packets`);
    assert.ok(Math.abs(saved.seconds - seconds) < 0.13, `${saved.seconds} seconds stored instead of ${seconds}`);
  });

  test('no sample of the sound is lost, whatever its time stamps say, and each stays near its place', needsFfmpeg, async (t) => {
    const { put, copy, file } = await setUp(t);
    const bytes = wavBytes({ rate: 48000, seconds: 2 });
    // Noise without a zero, so that every sample can be told from silence.
    const sound = Array.from({ length: 96000 }, (_, index) => ((Math.imul(index + 1, 0x9e3779b1) >>> 17) % 16000) + 1);
    sound.forEach((value, index) => bytes.writeInt16LE(value, 44 + index * 2));
    await put('noise.wav', bytes);
    const seconds = (part) => part * 48000;
    // The new time stamps, and where the first sample and the one after a second should be.
    const cases = {
      asTheyAre: ['PTS', 0, 1],
      sameAtFirst: ['if(lt(N,7680),0.08/TB,PTS)', 0.08, 1.08],
      beforeZero: ['PTS-0.045/TB', 0, 1],
      farBeforeZero: ['PTS-3/TB', 0, 1],
      littleLate: ['PTS+0.03/TB', 0.03, 1.03],
      late: ['PTS+1.5/TB', 1.5, 2.5],
      hole: ['PTS+if(gte(N,48000),1/TB,0)', 0, 2],
      back: ['PTS-if(gte(N,48000),0.7/TB,0)', 0, 1],
      backAtFirst: ['PTS-if(gte(N,960),0.5/TB,0)', 0, 1],
      jitter: ['PTS+(random(1)-0.5)*0.03/TB', 0, 1],
      // Each time stamp is 1 ms less than the sound before it is long.
      overlaps: ['PTS-N/960*0.001/TB', 0, 1],
    };
    await each(Object.entries(cases), async ([name, [stamps, first, second]]) => {
      await copy(file('noise.wav'), `${name}.mkv`);
      const { seconds: stated, samples } = await storedSamples(file(`${name}.mkv`), stamps);
      const kept = samples.filter((value) => value !== 0);
      assert.equal(kept.length, sound.length, `${name}: samples kept`);
      assert.ok(kept.every((value, index) => value === sound[index]), `${name}: the same sound in the same order`);
      let left = 48001;
      const at = [samples.findIndex((value) => value !== 0), samples.findIndex((value) => value !== 0 && (left -= 1) === 0)];
      [first, second].forEach((place, index) => assert.ok(Math.abs(at[index] - seconds(place)) <= seconds(0.1), `${name}: sample at ${at[index] / 48000} instead of ${place}`));
      assert.ok(Math.abs(stated - samples.length / 48000) < 0.01, `${name}: ${stated} stated, ${samples.length / 48000} stored`);
    });
  });

  test('AAC with the delay of its encoder is stored exactly as FFmpeg reads it', needsFfmpeg, async (t) => {
    const { copy, file } = await setUp(t);
    await each(['mp4', 'mov', 'm4v', 'm4a'], async (ext) => {
      const source = file(`phone.${ext}`);
      await copy(fixturePath({ file: `tone-aac.${ext}` }), `phone.${ext}`);
      const { stdout } = await run(ffmpegPath, [...FACTS, '-v', 'error', '-i', source, '-map', '0:a:0', '-f', 's16le', 'pipe:1'], { encoding: 'buffer' });
      const { samples } = await storedSamples(source);
      const plain = Array.from({ length: stdout.length / 2 }, (_, index) => stdout.readInt16LE(index * 2));
      assert.ok(plain.length > 15000, ext);
      assert.deepEqual(samples, plain, ext);
    });
  });

  test('tags that pose as tracks are not counted, and no tag, chapter or picture of a new type is stored', needsFfmpeg, async (t) => {
    const { put, start, file } = await setUp(t);
    await each(SPECIAL_FIXTURES.filter(({ tags }) => tags), async (fixture) => {
      await put(fixture.file, await bytesOf(fixture.file));
      // The made-up tags really are in the source, where FFmpeg finds them.
      const { stderr } = await run(ffmpegPath, [...FACTS, '-i', file(fixture.file), '-map', '0:a', '-f', 'null', '-']);
      const own = /Examplephone|12\.3456|Made-up|Chapter|location|make|model|Video|SoundHandler|isom/i;
      assert.ok(['Examplephone', '12.3456', 'Made-up title', 'Made-up chapter'].every((text) => stderr.includes(text)), stderr);
      if (fixture.file.startsWith('fake')) assert.match(stderr, /^ {2}Stream #0:7: Audio: aac, 8000 Hz/m);
      const { reply, saved } = await start(fixture.file);
      assert.equal(reply.audioTracks, 1, fixture.file);
      assertSound(saved, {}, fixture.file);
      assert.doesNotMatch(saved.about, own);
      assert.deepEqual([...saved.about.matchAll(/^ +(\w+) +: /gm)].map(([, key]) => key), ['encoder'], saved.about);
    });
  });

  test('the tags of WAV, MP3 and Opus files are stored as before', needsFfmpeg, async (t) => {
    const { put, copy, start, file } = await setUp(t);
    await put('plain.wav', wavBytes({ rate: 16000, seconds: 1 }));
    const tags = ['-metadata', 'title=Made-up title', '-metadata', 'artist=Made-up artist'];
    await copy(file('plain.wav'), 'call.wav', ...tags);
    await copy(fixturePath({ file: 'tone-mp3.mkv' }), 'call.mp3', '-vn', ...tags);
    await copy(fixturePath({ file: 'tone-opus.mkv' }), 'call.opus', '-vn', ...tags);
    await each(['call.wav', 'call.mp3', 'call.opus'], async (name) => {
      const { about } = (await start(name)).saved;
      assert.match(about, /title +: Made-up title/, name);
      assert.match(about, /artist +: Made-up artist/i, name);
    });
  });

  // --- a file that is cut off -------------------------------------------------------------------------

  /** Where the pieces of sound and picture begin, as the index of an MP4 or MOV file says. */
  function chunkStarts(bytes) {
    const starts = [];
    for (let at = bytes.indexOf('stco'); at > 0; at = bytes.indexOf('stco', at + 1)) {
      for (let index = 0; index < bytes.readUInt32BE(at + 8); index += 1) starts.push(bytes.readUInt32BE(at + 12 + index * 4));
    }
    return starts;
  }
  function positions(bytes, mark) {
    const found = [];
    for (let at = bytes.indexOf(mark); at > 0; at = bytes.indexOf(mark, at + 1)) found.push(at);
    return found;
  }

  test('a file that is cut off is refused, never imported in part', needsFfmpeg, async (t) => {
    const { copy, startBytes, file, put } = await setUp(t);
    // Long enough for several pieces, and with the index in front, or the MP4 could not be read at all.
    await put('long.wav', wavBytes({ rate: 4000, seconds: 3 }));
    await copy(file('long.wav'), 'front.mov', '-movflags', '+faststart');
    await copy(file('long.wav'), 'long.mkv', '-cluster_time_limit', '500');
    await copy(file('long.wav'), 'long.avi');
    await copy(fixturePath({ file: 'tone-aac.mp4' }), 'front.mp4', '-movflags', '+faststart');
    await copy(fixturePath({ file: 'tone-aac.mp4' }), 'pieces.mp4', '-movflags', '+frag_every_frame+empty_moov');
    const sources = {
      mov: await fs.readFile(file('front.mov')), mkv: await fs.readFile(file('long.mkv')), avi: await fs.readFile(file('long.avi')),
      mp4: await fs.readFile(file('front.mp4')), 'pieces.mp4': await fs.readFile(file('pieces.mp4')), 'end.mp4': await bytesOf('tone-aac.mp4'),
      webm: await bytesOf('tone-opus.webm'), m4a: await bytesOf('tone-alac.m4a'),
    };
    const cuts = Object.entries(sources).flatMap(([name, bytes]) => {
      const between = [...chunkStarts(bytes), ...positions(bytes, '00wb'), ...positions(bytes, '01wb'), ...positions(bytes, Buffer.from('1f43b675', 'hex'))];
      // Some of the places between two pieces, where a reader notices least, and some within.
      const some = between.filter((_, index) => index % Math.ceil(between.length / 5) === 0);
      return [...some, ...[0.3, 0.6, 0.8, 0.95].map((part) => Math.floor(bytes.length * part))]
        .filter((at) => at > 0 && at < bytes.length).map((at) => ({ name: `${at}.${name}`, bytes: bytes.subarray(0, at), long: name.length === 3 && name !== 'mp4' && name !== 'm4a' }));
    });
    assert.ok(cuts.length > 40, `${cuts.length}`);
    let whole = 0;
    await each(cuts, async ({ name, bytes, long }) => {
      const { reply, saved } = await startBytes(name, bytes);
      if (!saved) assert.equal(reply.code, 'IMPORT_INVALID_AUDIO', name);
      else {
        // Only a list at the very end is missing, and all of the sound is there.
        whole += 1;
        assertSound(saved, { seconds: long ? 3 : 1 }, name);
      }
    });
    assert.ok(whole <= 1, `${whole} of ${cuts.length} were imported`);
  });

  test('a file in pieces whose list names more of them than there are is refused, and a whole one is not', needsFfmpeg, async (t) => {
    const { put, copy, file, start, startBytes } = await setUp(t);
    await put('long.wav', wavBytes({ rate: 4000, seconds: 3 }));
    await copy(file('long.wav'), 'listed.mov', '-frag_duration', '700000', '-movflags', '+empty_moov+default_base_moof+dash+global_sidx');
    const bytes = await fs.readFile(file('listed.mov'));
    assert.ok(bytes.indexOf('sidx') > 0);
    assertSound((await start('listed.mov')).saved, { seconds: 3 }, 'listed.mov');
    const pieces = positions(bytes, 'moof').map((at) => at - 4);
    assert.ok(pieces.length > 2, `${pieces.length} pieces`);
    for (const at of pieces.slice(1)) assert.deepEqual((await startBytes('cut.mov', bytes.subarray(0, at))).reply, { ...INVALID, audioTracks: 1 }, `cut at ${at}`);
  });

  // --- a file that says something wrong about itself ----------------------------------------------------

  /** The same file with another length: that of the picture in an MP4 or MOV, or the one number of a Matroska file. */
  function claim(bytes, seconds) {
    const changed = Buffer.from(bytes);
    const length = bytes.indexOf(Buffer.from('448988', 'hex'));
    if (length > 0) {
      changed.writeDoubleBE(1000 * seconds, length + 3);
      return changed;
    }
    const head = bytes.indexOf('mdhd');
    const units = bytes.readUInt32BE(head + 16) * seconds;
    changed.writeUInt32BE(units, head + 20);
    changed.writeUInt32BE(units, bytes.indexOf('stts') + 16);
    changed.write('free', bytes.indexOf('edts'));
    return changed;
  }

  test('a length in the header counts only when the file is large enough to hold it', needsFfmpeg, async (t) => {
    // An hour would be too long, and more than the disk has room for.
    const { startBytes } = await setUp(t, { limits: { maxSeconds: 1800 }, statfs: async () => ({ bsize: 1, blocks: 1e12, bavail: 1.5e6 }) });
    await each([['tone-pcm-s16le.mov', 100], ['tone-aac.mkv', 1000]], async ([name, believed]) => {
      const bytes = await bytesOf(name);
      const { reply, events, saved } = await startBytes(`hour-${name}`, claim(bytes, 3600));
      assert.equal(reply.success, true, JSON.stringify(reply));
      assert.equal(Object.hasOwn(events[1], 'totalSeconds'), false, name);
      assertSound(saved, {}, name);
      const small = await startBytes(`small-${name}`, claim(bytes, believed));
      assert.equal(Math.round(small.events[1].totalSeconds), believed, 'the claim does reach the check');
    });
  });

  test('the length of a file with little but silence is believed', needsFfmpeg, async (t) => {
    const { start, file } = await setUp(t);
    const silence = ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=600', '-ar', '8000'];
    const opus = ['-c:a', 'libopus', '-b:a', '500', '-frame_duration', '120'];
    await each([['lean.mp4', ...opus], ['lean.webm', ...opus], ['lean.mkv', '-c:a', 'flac', '-frame_size', '65535', '-strict', '-2']], async ([name, ...encoder]) => {
      await run(ffmpegPath, [...FACTS, '-v', 'error', ...silence, ...encoder, file(name)]);
      const { events } = await start(name);
      assert.equal(Math.round(events[1].totalSeconds), 600, `${name}: ${(await fs.stat(file(name))).size / 600} bytes a second`);
    });
  });

  // --- the limits ---------------------------------------------------------------------------------------

  test('every limit holds for a video as well', needsFfmpeg, async (t) => {
    const { put, copy, start, file } = await setUp(t);
    await put('slow.wav', wavBytes({ rate: 999, seconds: 2, pitch: 100 }));
    await put('fast.wav', wavBytes({ rate: 384001, seconds: 0.1 }));
    await put('long.wav', wavBytes({ rate: 8000, seconds: 20 }));
    const rate = { success: false, code: 'IMPORT_SAMPLE_RATE', error: 'This file’s sample rate must be 1,000 to 384,000 Hz. Choose another file.', audioTracks: 1 };
    const disk = (free) => ({ statfs: async () => ({ bsize: 1, blocks: 1e12, bavail: free }) });
    await each(['slow', 'fast', 'long'].flatMap((name) => ['mov', 'mkv', 'avi'].map((ending) => [name, ending])),
      ([name, ending]) => copy(file(`${name}.wav`), `${name}.${ending}`));
    await each(['mov', 'mkv', 'avi'], async (ending) => {
      assert.deepEqual((await start(`slow.${ending}`)).reply, rate, ending);
      assert.deepEqual((await start(`fast.${ending}`)).reply, rate, ending);
      const long = await start(`long.${ending}`, { limits: { maxSeconds: 10 } });
      assert.deepEqual([long.reply, long.events.length], [{ ...TOO_LONG, audioTracks: 1 }, 1], `${ending}: before the conversion`);
      assert.deepEqual((await start(`long.${ending}`, disk(1.05e6))).reply, {
        success: false, code: 'IMPORT_NO_SPACE', error: 'This import needs about 2 MB free. Free up disk space, then try again.', audioTracks: 1,
      }, ending);
      assert.deepEqual((await start(`long.${ending}`, { limits: { maxOutputBytes: 20000 } })).reply, {
        success: false, code: 'IMPORT_TOO_LARGE', error: 'Can’t import this file. It would take more than 50 GB when converted. Choose another file.', audioTracks: 1,
      }, ending);
    });
    // Without a length in its header the limit shows only while the file is converted.
    const { stdout } = await run(ffmpegPath, [...FACTS, '-v', 'error', '-i', file('long.wav'), '-c', 'copy', '-f', 'matroska', 'pipe:1'], { encoding: 'buffer' });
    await put('live.mkv', stdout);
    assert.deepEqual((await start('live.mkv', { limits: { maxSeconds: 10 } })).reply, { ...TOO_LONG, audioTracks: 1 });
  });

  // --- another file ---------------------------------------------------------------------------------------

  /** The box with this name, below the box at `from`: where it is and how long it is. */
  function findBox(bytes, from, to, name) {
    for (let at = from; at + 8 <= to; at += bytes.readUInt32BE(at)) {
      if (bytes.toString('latin1', at + 4, at + 8) === name) return { at, end: at + bytes.readUInt32BE(at) };
    }
    return assert.fail(name);
  }

  /** The same MOV file, but its last track, the sound, is said to be in the file `target` next to it. */
  function referenceTo(bytes, target) {
    const parents = [findBox(bytes, 0, bytes.length, 'moov')];
    const pictureEnd = findBox(bytes, parents[0].at + 8, parents[0].end, 'trak').end;
    parents.push(findBox(bytes, pictureEnd, parents[0].end, 'trak'));
    for (const name of ['mdia', 'minf', 'dinf', 'dref']) parents.push(findBox(bytes, parents.at(-1).at + 8, parents.at(-1).end, name));
    const dref = parents.at(-1);
    const place = Buffer.from(`disk:${target}`);
    // An alias as QuickTime writes it: the volume, the file, one folder up and one down, and the path as part 2.
    const alias = Buffer.concat([
      Buffer.from('\0\0\0\0alis\0\0\0\0', 'latin1'), Buffer.alloc(10),
      Buffer.from([4]), Buffer.from('disk'.padEnd(27, '\0')), Buffer.alloc(12),
      Buffer.from([target.length]), Buffer.from(target.padEnd(63, '\0')), Buffer.alloc(16),
      Buffer.from([0, 1, 0, 1]), Buffer.alloc(16),
      Buffer.from([0, 2, 0, place.length]), place, Buffer.alloc(place.length % 2), Buffer.from([255, 255, 0, 0]),
    ]);
    alias.writeUInt32BE(alias.length, 0);
    const changed = Buffer.concat([bytes.subarray(0, dref.at + 16), alias, bytes.subarray(dref.end)]);
    for (const { at, end } of parents) changed.writeUInt32BE(end - at + changed.length - bytes.length, at);
    return changed;
  }

  test('sound that a QuickTime file says is in another file is never read', needsFfmpeg, async (t) => {
    const { put, start, root } = await setUp(t);
    const own = await bytesOf('tone-pcm-s16le.mov');
    // The other file has a higher tone at the place where the first one has its own.
    const target = Buffer.from(own);
    const higher = wavBytes({ rate: 4000, seconds: 1, pitch: 880 }).subarray(44);
    const starts = chunkStarts(own).slice(1);
    const chunk = higher.length / starts.length;
    assert.equal(chunk % 2, 0);
    starts.forEach((at, index) => higher.copy(target, at, index * chunk, (index + 1) * chunk));
    await put('reference.mov', referenceTo(own, 'target.mov'));
    await put('target.mov', target);
    // The same file, when FFmpeg may follow it: the reference is a real one.
    const control = await run(ffmpegPath, [...FACTS, '-enable_drefs', '1', '-f', 'mov', '-i', 'reference.mov', '-map', '0:a:0', '-c:a', 'pcm_s16le', 'control.wav'], { cwd: root });
    assert.match(control.stderr, /Opening 'target\.mov' for reading/);
    assert.ok(Math.abs((await listen(path.join(root, 'control.wav'))).pitch - 880) < 40);
    const { reply, saved } = await start('reference.mov');
    assert.deepEqual([reply, saved], [{ ...INVALID, audioTracks: 1 }, null]);
  });

  test('a playlist or a list of files with the ending of a video is refused, and what it names is not opened', needsFfmpeg, async (t) => {
    const { put, startBytes, root } = await setUp(t);
    await put('target.mp4', await bytesOf('tone-aac.mp4'));
    const lists = { m3u: '#EXTM3U\n#EXTINF:1,\ntarget.mp4\n#EXT-X-ENDLIST\n', concat: "ffconcat version 1.0\nfile 'target.mp4'\n" };
    // The list works when FFmpeg reads it as one.
    await put('list.txt', lists.concat);
    const control = await run(ffmpegPath, [...FACTS, '-f', 'concat', '-i', 'list.txt', '-f', 'null', '-'], { cwd: root });
    assert.match(control.stderr, /Opening 'target\.mp4' for reading|Input #0, concat/);
    await each(Object.entries(lists).flatMap(([kind, text]) => ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4a'].map((ending) => [`${kind}.${ending}`, text])), async ([name, text]) => {
      const { reply } = await startBytes(name, text);
      assert.deepEqual(reply, INVALID, name);
    });
  });

  test('a Matroska file that names another one as its next part imports only itself', needsFfmpeg, async (t) => {
    const { put, start, root } = await setUp(t);
    const own = await bytesOf('tone-aac.mkv');
    const next = await bytesOf('two-tracks.avi');
    // The empty space that the writer leaves takes a second head with the id and the name of the next part.
    const space = own.indexOf(Buffer.from('ec01000000000000', 'hex'));
    assert.ok(space > 0, 'there is empty space');
    const room = 9 + own[space + 8];
    const name = Buffer.from('next.mkv');
    const inside = Buffer.concat([Buffer.from('3eb92390', 'hex'), Buffer.alloc(16, 7), Buffer.from('3e83bb88', 'hex'), name]);
    const head = Buffer.concat([Buffer.from('1549a966', 'hex'), Buffer.from([0x80 | inside.length]), inside]);
    const left = room - head.length;
    assert.ok(left >= 2 && left < 129, `${room} bytes`);
    const linked = Buffer.from(own);
    Buffer.concat([head, Buffer.from([0xec, 0x80 | (left - 2)]), Buffer.alloc(left - 2)]).copy(linked, space);
    await put('linked.mkv', linked);
    await put('next.mkv', next);
    const { stderr } = await run(ffmpegPath, [...FACTS, '-v', 'verbose', '-f', 'matroska', '-i', 'linked.mkv', '-f', 'null', '-'], { cwd: root });
    assert.doesNotMatch(stderr, /next\.mkv/);
    const { reply, saved } = await start('linked.mkv');
    assert.equal(reply.audioTracks, 1);
    assertSound(saved, {}, 'linked.mkv');
  });

  // --- a conversion under way -------------------------------------------------------------------------------

  const HEAD = '#tb 0: 1/16000\n#media_type 0: audio\n#codec_id 0: aac\n#sample_rate 0: 16000\n#channel_layout_name 0: mono\n#media_type 1: audio\n';
  const TEXT = 'Input #0, mov,mp4,m4a,3gp,3g2,mj2, from \'x\':\n  Duration: 00:01:00.00, start: 0.000000, bitrate: 6 kb/s\n';

  /** A video whose facts FFmpeg, played by the test, has told; now it converts. */
  async function converting(t, options = {}) {
    const { put, begin, file } = await setUp(t);
    await put('call.mkv', Buffer.alloc(4000, 1));
    await fs.utimes(file('call.mkv'), new Date(), 1600000000);
    const decoder = fakeDecoder();
    const clock = { time: 0 };
    const started = await begin('call.mkv', { ...decoder.options, now: () => clock.time, ...options });
    const facts = await decoder.child(1);
    await facts.says('stderr', TEXT);
    await facts.says('stdout', HEAD);
    await facts.end(0);
    return { ...started, decoder, clock, source: file('call.mkv'), child: await decoder.child(2) };
  }

  test('how far it is is told at most once a second and never goes back, and stops with a cancel', async (t) => {
    const { service, result, events, clock, child } = await converting(t);
    const told = (doneSeconds) => ({ phase: 'preparing', audioTracks: 2, doneSeconds, totalSeconds: 60 });
    const at = async (time, line) => { clock.time = time; await child.says('stdout', `total_size=${time}\n${line}\nprogress=continue\n`); };
    assert.deepEqual(events, [{ phase: 'preparing' }, told(0)]);
    await at(500, 'out_time_us=5000000');
    await at(999, 'out_time_us=9000000');
    assert.equal(events.length, 2);
    await at(1000, 'out_time_us=10000000');
    await at(2100, 'out_time_us=4000000');
    await at(3000, 'out_time_us=11000000');
    await at(3100, 'out_time_us=12000000');
    await at(3200, 'out_time_us=N/A');
    assert.deepEqual(events.slice(2), [told(10), told(10), told(12)]);
    child.kill = () => { void at(9000, 'out_time_us=50000000').then(() => child.end(null)); };
    await service.cancel();
    assert.deepEqual((await result).reply, { success: false, code: 'IMPORT_CANCELLED', error: 'Import cancelled.', audioTracks: 2 });
    assert.equal(events.length, 5);
  });

  test('a reader that is quiet for less than the limit is not stopped: neither while it looks for the index, nor on its way to the sound', async (t) => {
    const { put, begin } = await setUp(t);
    await put('large.mp4', Buffer.alloc(4000));
    const decoder = fakeDecoder();
    const { result } = await begin('large.mp4', decoder.options);
    const facts = await decoder.child(1);
    decoder.tick(2);
    await facts.says('stderr', TEXT);
    decoder.tick(2);
    await facts.says('stdout', HEAD);
    await facts.end(0);
    const child = await decoder.child(2);
    decoder.tick(2);
    await child.says('stdout', 'out_time_us=1000\nprogress=continue\n');
    decoder.tick(2);
    assert.deepEqual([facts.killed, child.killed], [[], []]);
    decoder.tick(1);
    assert.deepEqual(child.killed, ['SIGKILL']);
    assert.deepEqual((await result).reply, { success: false, code: 'IMPORT_STALLED', error: 'Import stopped after 5 minutes with no progress. Try again.', audioTracks: 2 });
  });

  test('a file that grows, is replaced or is gone during the conversion is refused, also when it was read without an error', async (t) => {
    const ways = {
      // Some file systems and tools keep the time.
      grows: async (source) => { await fs.appendFile(source, 'more'); await fs.utimes(source, new Date(), 1600000000); },
      'is written again': async (source) => fs.utimes(source, new Date(), new Date(1500000000000)),
      'is replaced': async (source) => { await fs.writeFile(`${source}.new`, Buffer.alloc(4001)); await fs.rename(`${source}.new`, source); },
      'is gone': async (source) => fs.unlink(source),
    };
    for (const [way, change] of Object.entries(ways)) {
      for (const code of [0, 1]) {
        const { source, child, result } = await converting(t, { changes: true, gone: way === 'is gone' });
        await change(source);
        await child.says('stdout', 'out_time_us=1000000\nprogress=end\n');
        await child.end(code);
        assert.deepEqual((await result).reply, { ...CHANGED, audioTracks: 2 }, `${way}, ${code}`);
      }
    }
  });

  test('a file that is gone or grows during the facts pass is refused as changed', async (t) => {
    const { put, begin, file } = await setUp(t);
    await put('vanish.mp4', Buffer.alloc(4000, 1));
    const decoder1 = fakeDecoder();
    const s1 = await begin('vanish.mp4', { ...decoder1.options, gone: true });
    const f1 = await decoder1.child(1);
    await f1.says('stderr', TEXT);
    await f1.says('stdout', HEAD);
    await fs.unlink(file('vanish.mp4'));
    await f1.end(0);
    assert.deepEqual((await s1.result).reply, { ...CHANGED, audioTracks: 2 }, 'deleted mp4 before isCutOff');

    await put('grow.mkv', Buffer.alloc(4000, 1));
    const decoder2 = fakeDecoder();
    const s2 = await begin('grow.mkv', { ...decoder2.options, changes: true });
    const f2 = await decoder2.child(1);
    await f2.says('stderr', 'Input #0, matroska,webm, from \'x\':\n  Duration: 00:00:01.00, start: 0.000000, bitrate: 30 kb/s\n');
    await fs.appendFile(file('grow.mkv'), 'more');
    await f2.end(0);
    assert.deepEqual((await s2.result).reply, CHANGED, 'growing mkv before noAudio');
  });

  test('stream metadata lines cannot spoof duration, cut-off or sample rate in facts', () => {
    const reader = createFactsReader('.mkv');
    for (const line of [
      "Input #0, matroska,webm, from 'x':",
      '  Duration: 00:00:12.00, start: 0.000000, bitrate: 1400 kb/s',
      '  Stream #0:0(en',
      '  Duration: 170:00:00.00, start: 0.000000, bitrate: 1 kb/s',
      '[matroska,webm @ 0x1] File ended prematurely',
      '[matroska,webm @ 0x1] Invalid sample rate',
      '): Audio: pcm_s16le, 16000 Hz, mono',
    ]) reader.text(line);
    for (const line of [
      '#media_type 0: audio',
      '#codec_id 0: pcm_s16le',
      '#sample_rate 0: 16000',
      '#channel_layout_name 0: mono',
    ]) reader.list(line);
    const out = reader.result(2200000);
    assert.equal(out.seconds, 12);
    assert.equal(out.cutOff, false);
    assert.equal(out.sampleRate, 16000);
    assert.equal(out.audioTracks, 1);
  });

  test('isCutOff handles 64-bit MP4/MOV boxes', async (t) => {
    const { put, file } = await setUp(t);
    const make64 = (stated, actual) => {
      const buf = Buffer.alloc(actual);
      buf.writeUInt32BE(1, 0);
      buf.write('mdat', 4, 'latin1');
      buf.writeBigUInt64BE(BigInt(stated), 8);
      return buf;
    };
    await put('whole64.mp4', make64(64, 64));
    await put('short64.mp4', make64(128, 64));
    // Its length ends within its own head, so nothing after it can be read.
    await put('odd64.mp4', Buffer.concat([make64(12, 16), Buffer.from('mdat')]));
    assert.equal(await isCutOff(file('odd64.mp4'), '.mp4', 20, { cancelled: false }), false);
    assert.equal(await isCutOff(file('whole64.mp4'), '.mp4', 64, { cancelled: false }), false);
    assert.equal(await isCutOff(file('short64.mp4'), '.mp4', 64, { cancelled: false }), true);
  });

  test('isCutOff looks at a file of very many small parts with few reads, finds what is missing, and can be cancelled', async (t) => {
    const { put, file } = await setUp(t);
    let reads = 0;
    const { open } = require('node:fs').promises;
    t.mock.method(require('node:fs').promises, 'open', async (...args) => {
      const handle = await open(...args);
      const { read } = handle;
      handle.read = (...values) => { reads += 1; return read.apply(handle, values); };
      return handle;
    });
    const box = (type, length = 8, body = Buffer.alloc(0)) => {
      const bytes = Buffer.alloc(length);
      bytes.writeUInt32BE(length, 0);
      bytes.write(type, 4, 'latin1');
      body.copy(bytes, 8);
      return bytes;
    };
    const many = (part, count) => Buffer.concat(Array(count).fill(part));
    const riff = Buffer.from('RIFF\x02\0\0\0ab', 'latin1');
    const riffBeyond = Buffer.from('RIFF\xff\0\0\0ab', 'latin1');
    for (const [name, parts, cut] of [
      ['many.mp4', [box('moov'), many(box('free'), 60000)], false],
      ['many.mp4', [box('moov'), many(box('free'), 60000), box('mdat').fill(0xff, 2, 4)], true],
      ['many.mp4', [box('moov'), many(box('sidx', 32), 15000)], false],
      ['many.avi', [many(riff, 48000)], false],
      ['many.avi', [many(riff, 48000), riffBeyond], true],
    ]) {
      const bytes = Buffer.concat(parts);
      await put(name, bytes);
      reads = 0;
      assert.equal(await isCutOff(file(name), path.extname(name), bytes.length, { cancelled: false }), cut);
      assert.ok(reads < 1000, `${reads} reads`);
    }
    const bytes = Buffer.concat([box('moov'), many(box('free'), 60000)]);
    await put('many.mp4', bytes);
    reads = 0;
    const operation = { get cancelled() { return reads >= 3; } };
    await isCutOff(file('many.mp4'), '.mp4', bytes.length, operation);
    assert.equal(reads, 3);
  });

  test('isCutOff knows a piece whose sound is missing', async (t) => {
    const { put, file } = await setUp(t);
    const box = (type, length = 16) => { const bytes = Buffer.alloc(length); bytes.writeUInt32BE(length, 0); bytes.write(type, 4, 'latin1'); return bytes; };
    const openEnd = box('mdat');
    openEnd.writeUInt32BE(0, 0);
    // A length of 16 bytes, of which the last ones are missing.
    const longHead = box('mdat');
    longHead.writeUInt32BE(1, 0);
    const piece = box('moof', 32);
    piece.write('trun', 12, 'latin1');
    piece.writeUInt32BE(1, 20);
    const whole = [box('moov'), piece, box('mdat')];
    const cases = [[whole, false], [[...whole, piece], true], [[...whole, piece, Buffer.alloc(7)], true],
      [[...whole, piece, openEnd], false], [[...whole, box('mfra')], false], [[...whole, piece, longHead.subarray(0, 12)], true], [[...whole, Buffer.alloc(7)], false]];
    for (const [index, [parts, cut]] of cases.entries()) {
      const bytes = Buffer.concat(parts);
      await put('pieces.mp4', bytes);
      assert.equal(await isCutOff(file('pieces.mp4'), '.mp4', bytes.length, { cancelled: false }), cut, `case ${index}`);
    }
  });

  test('isCutOff reads the list of pieces within its bounds, and asks the last piece whether it has sound', async (t) => {
    const { put, file } = await setUp(t);
    const box = (type, ...parts) => {
      const body = Buffer.concat(parts);
      const head = Buffer.alloc(8);
      head.writeUInt32BE(8 + body.length, 0);
      head.write(type, 4, 'latin1');
      return Buffer.concat([head, body]);
    };
    const words = (...values) => { const bytes = Buffer.alloc(values.length * 4); values.forEach((value, index) => bytes.writeUInt32BE(value, index * 4)); return bytes; };
    const list = (sizes, { offset = 0, count = sizes.length } = {}) => box('sidx', words(0, 1, 1000, 0, offset, count, ...sizes.flatMap((size) => [size, 1000, 0])));
    const longList = (high, sizes) => box('sidx', words(0x01000000, 1, 1000, 0, 0, high, 0, sizes.length, ...sizes.flatMap((size) => [size, 1000, 0])));
    const piece = (samples) => box('moof', box('traf', box('trun', words(0, samples))));
    const sound = box('mdat', Buffer.alloc(8));
    const one = piece(1).length + sound.length;
    const cases = {
      'all there': [[list([one, one]), piece(1), sound, piece(1), sound], false],
      'the last piece is missing': [[list([one, one]), piece(1), sound], true],
      'a list with an offset': [[list([one], { offset: 8 }), box('free'), piece(1), sound], false],
      'an offset beyond the end': [[list([one], { offset: 9 }), box('free'), piece(1), sound], true],
      'a long offset': [[longList(0, [one]), piece(1), sound], false],
      'a long offset beyond the end': [[longList(1, [one]), piece(1), sound], true],
      'a list of lists': [[list([0x80000000 + one]), piece(1), sound], false],
      'a list that is shorter than it says': [[list([one], { count: 65535 }), piece(1), sound], false],
      'a list with nothing in it': [[box('sidx'), piece(1), sound], false],
      'a last piece without samples': [[piece(1), sound, piece(0)], false],
      'a last piece without a run': [[piece(1), sound, box('moof', box('traf'))], false],
      'a last piece with samples': [[piece(1), sound, piece(1)], true],
      'a last piece with samples and nothing in its sound': [[piece(1), sound, piece(1), box('mdat')], true],
      'a last piece without samples and nothing in its sound': [[piece(1), sound, piece(0), box('mdat')], false],
    };
    for (const [name, [parts, cut]] of Object.entries(cases)) {
      const bytes = Buffer.concat([box('moov'), ...parts]);
      await put('list.mp4', bytes);
      assert.equal(await isCutOff(file('list.mp4'), '.mp4', bytes.length, { cancelled: false }), cut, name);
    }
  });

  test('a file that another program keeps to itself is not called damaged', { skip: process.platform !== 'win32' && process.getuid() === 0 ? 'root may read every file' : false }, async (t) => {
    const { put, file } = await setUp(t);
    const source = file('locked.mkv');
    await put('locked.mkv', await bytesOf('tone-aac.mkv'));
    // UV_FS_O_EXLOCK of libuv, which Node does not name: nobody else may open the file.
    const ALONE = 0x10000000;
    const held = process.platform === 'win32' ? await fs.open(source, constants.O_RDONLY | ALONE) : null;
    if (!held) await fs.chmod(source, 0);
    try {
      const converter = createAudioConverter({ ffmpegPath: 'no converter', spawn: () => assert.fail('FFmpeg was asked') });
      await assert.rejects(converter.convert(source, file('audio.opus'), {}), (error) => ['EBUSY', 'EACCES', 'EPERM'].includes(error.code));
    } finally {
      if (held) await held.close();
      else await fs.chmod(source, 0o600);
    }
  });

  test('a file that was only read is not a changed one', async (t) => {
    const { source, child, result, recordings } = await converting(t);
    await fs.utimes(source, new Date(), 1600000000);
    const [staging] = await fs.readdir(recordings);
    await fs.writeFile(path.join(recordings, staging, 'audio.opus'), '');
    await child.says('stdout', 'out_time_us=1000000\nprogress=end\n');
    await child.end(0);
    assert.equal((await result).reply.code, 'IMPORT_INVALID_AUDIO', 'only the empty output is refused');
  });

  test('a real import of a video that is cancelled in the middle leaves nothing behind', needsFfmpeg, async (t) => {
    const { put, copy, begin, file } = await setUp(t);
    await put('long.wav', wavBytes({ rate: 1000, seconds: 10000, pitch: 100 }));
    await copy(file('long.wav'), 'long.mkv');
    const { service, result, recordings } = await begin('long.mkv');
    const written = async () => {
      const [staging] = await fs.readdir(recordings).catch(() => []);
      return staging && fs.stat(path.join(recordings, staging, 'audio.opus')).then(({ size }) => size > 0, () => false);
    };
    while (service.hasActive() && !await written()) await new Promise((resolve) => { setImmediate(resolve); });
    assert.ok(service.hasActive(), 'the conversion is still running');
    await service.cancel();
    assert.deepEqual((await result).reply, { success: false, code: 'IMPORT_CANCELLED', error: 'Import cancelled.', audioTracks: 1 });
  });
});
