'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { createAudioImportService } = require('../../src/main/audio-import-service');
const { fakeDecoder } = require('../fixtures/audio-import/stand-in-decoder');

const run = promisify(execFile);
const ffmpegPath = process.env.AVANEVIS_TEST_FFMPEG
  ? path.resolve(process.env.AVANEVIS_TEST_FFMPEG) : 'ffmpeg';

/** A WAV made from bytes, 16 bits a sample. Its header can say what it likes. */
function wavBytes({ rate, channels = 1, data = Buffer.alloc(4000), dataSize = data.length }) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE((rate * channels * 2) % 2 ** 32, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, data]);
}

/** The same noise every time. */
function noise(bytes) {
  const data = Buffer.alloc(bytes);
  for (let index = 0, state = 1; index < bytes; index += 1) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    data[index] = state >>> 16;
  }
  return data;
}
const noiseWav = (seconds, rate = 16000) => wavBytes({ rate, data: noise(seconds * rate * 2) });

/** Imports files with a service of its own for each, as each has one import at a time. */
async function setUp(t, { free, ...conversion } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'avanevis-import-limits-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let count = 0;
  const begin = async (name, options = {}) => {
    const recordings = path.join(root, `recordings-${count += 1}`);
    const saved = [];
    const service = createAudioImportService({
      dialog: { showOpenDialog: async () => ({ filePaths: [path.join(root, name)] }) }, getMainWindow: () => null,
      getRecordingsDir: () => recordings, ffmpegPath,
      isQuitCommitted: () => false, validateImportSelection: async () => {}, sendToRenderer: () => {},
      finalizeRecordingTranscription: async ({ duration }) => { saved.push(duration); return { success: true }; },
      conversion: {
        ...(free === undefined ? {} : { statfs: async () => ({ bsize: 1, blocks: 1e12, bavail: free }) }), ...conversion, ...options,
      },
    });
    const hash = async () => createHash('sha256').update(await fs.readFile(path.join(root, name))).digest('hex');
    const before = await hash();
    await service.select();
    const result = service.start({}).then(async (answer) => {
      assert.equal(await hash(), before, `${name}: the source is as it was`);
      assert.deepEqual(await fs.readdir(recordings), [], `${name}: nothing is left in the recordings folder`);
      return answer.success ? { seconds: saved[0] } : { ...answer, saved: saved.length };
    });
    return { service, result, recordings };
  };
  return {
    root,
    make: (name, ...args) => run(ffmpegPath, ['-nostdin', '-v', 'error', ...args, '-y', path.join(root, name)]),
    write: (name, bytes) => fs.writeFile(path.join(root, name), bytes),
    read: (name) => fs.readFile(path.join(root, name)),
    begin,
    start: async (name, options) => (await begin(name, options)).result,
  };
}

/** `audioTracks` is there when the facts of the file were read. */
const refused = (code, error, audioTracks) => ({ success: false, code, error, saved: 0, ...(audioTracks ? { audioTracks } : {}) });
const tone = (seconds) => ['-f', 'lavfi', '-i', `sine=duration=${seconds}`];

function assertSeconds(result, seconds, name) {
  assert.ok(Math.abs(result.seconds - seconds) < 0.15, `${name}: ${JSON.stringify(result)}`);
}

test('a WAV that was cut off is imported as far as it goes, also when a `fact` part still states its whole length', async (t) => {
  const { make, read, write, start } = await setUp(t);
  const cut = async (codec) => {
    await make(`${codec}.wav`, ...tone(6), '-ar', '16000', '-c:a', codec);
    const whole = await read(`${codec}.wav`);
    const sound = whole.indexOf('data', 0, 'latin1') + 8;
    // Not at the end of a sample.
    await write(`${codec}-cut.wav`, whole.subarray(0, sound + Math.floor((whole.length - sound) / 3) + 1));
    const noLength = Buffer.from(whole);
    noLength.writeUInt32LE(0, sound - 4);
    await write(`${codec}-zero.wav`, noLength);
    return whole.includes('fact');
  };
  const codecs = ['pcm_f32le', 'pcm_f64le', 'pcm_alaw', 'pcm_mulaw', 'pcm_s16le'];
  assert.deepEqual(await Promise.all(codecs.map(cut)), [true, true, true, true, false]);
  await Promise.all(codecs.map(async (codec) => {
    assertSeconds(await start(`${codec}.wav`), 6, codec);
    assertSeconds(await start(`${codec}-cut.wav`), 2, `${codec}, cut off`);
    assertSeconds(await start(`${codec}-zero.wav`), 6, `${codec}, no length`);
  }));
  // Compressed sound is still refused, because its bytes say nothing about its length.
  await make('adpcm.wav', ...tone(6), '-ar', '16000', '-c:a', 'adpcm_ms');
  const whole = await read('adpcm.wav');
  await write('adpcm-cut.wav', whole.subarray(0, Math.floor(whole.length / 3)));
  assert.equal((await start('adpcm-cut.wav')).code, 'IMPORT_INVALID_AUDIO');
});

test('a sample rate outside 1,000 to 384,000 Hz is refused', async (t) => {
  const { write, start } = await setUp(t);
  const text = 'This file’s sample rate must be 1,000 to 384,000 Hz. Choose another file.';
  const rates = [1, 999, 384001, 4000000000, 1000, 384000];
  const results = await Promise.all(rates.map(async (rate) => {
    await write(`${rate}.wav`, wavBytes({ rate, data: noise(4000) }));
    return start(`${rate}.wav`);
  }));
  assert.deepEqual(results.slice(0, 4), [1, 1, 1, undefined].map((tracks) => refused('IMPORT_SAMPLE_RATE', text, tracks)));
  assertSeconds(results[4], 2, '1000 Hz');
  assert.ok(results[5].seconds > 0, '384000 Hz');
});

test('ordinary and odd WAV files still import', async (t) => {
  const { make, write, start } = await setUp(t);
  const files = {
    'phone 8 kHz': () => write('phone.wav', noiseWav(2, 8000)),
    'studio 96 kHz, 24 bits': () => make('96.wav', ...tone(2), '-ar', '96000', '-c:a', 'pcm_s24le'),
    'studio 192 kHz': () => write('192.wav', noiseWav(2, 192000)),
    '5.1': () => write('surround.wav', wavBytes({ rate: 48000, channels: 6, data: noise(48000 * 12 * 2) })),
    'no length in the header': () => write('open.wav', wavBytes({ rate: 16000, data: noise(64000), dataSize: 0xffffffff })),
    'a length of zero': () => write('zero.wav', wavBytes({ rate: 16000, data: noise(64000), dataSize: 0 })),
    'a length beyond the end': () => write('beyond.wav', wavBytes({ rate: 16000, data: noise(64000), dataSize: 4000000000 })),
  };
  await Promise.all(Object.entries(files).map(async ([name, create], index) => {
    await create();
    assertSeconds(await start(['phone', '96', '192', 'surround', 'open', 'zero', 'beyond'][index] + '.wav'), 2, name);
  }));
});

test('ordinary and odd MP3 and Opus files still import', async (t) => {
  const { root, make, start } = await setUp(t);
  const picture = path.join(root, 'cover.jpg');
  await make('cover.jpg', '-f', 'lavfi', '-i', 'color=red:s=64x64:d=1', '-frames:v', '1');
  const files = {
    'plain.mp3': tone(2),
    'no-length.mp3': [...tone(2), '-write_xing', '0'],
    'phone.mp3': [...tone(2), '-ar', '8000', '-b:a', '8k'],
    'cover-art.mp3': [...tone(2), '-i', picture, '-map', '0:a', '-map', '1:v', '-c:v', 'copy', '-disposition:v', 'attached_pic'],
    'tags.mp3': [...tone(2), '-metadata', 'title=Duration: 999:00:00.00', '-metadata', 'comment=a\n  Duration: 999:00:00.00\n  Stream #0:0: Audio: x, 1 Hz'],
    'plain.opus': tone(2),
    'silence.opus': ['-f', 'lavfi', '-i', 'anullsrc=d=2'],
    'two-streams.opus': [...tone(2), ...tone(2), '-map', '0:a', '-map', '1:a', '-c:a', 'libopus', '-f', 'ogg'],
  };
  await Promise.all(Object.entries(files).map(async ([name, args]) => {
    await make(name, ...args);
    assertSeconds(await start(name), 2, name);
  }));
});

test('a length in the header counts only when the file is large enough to hold it', async (t) => {
  const { make, read, write, start } = await setUp(t, { free: 50e6 });
  await make('tone.mp3', ...tone(2));
  const bytes = await read('tone.mp3');
  const frames = Math.max(bytes.indexOf('Xing'), bytes.indexOf('Info')) + 8;
  assert.ok(frames > 8);
  // More than 7 days, and more than the disk could take.
  await Promise.all([100000000, 20000000].map(async (claimed) => {
    const changed = Buffer.from(bytes);
    changed.writeUInt32BE(claimed, frames);
    await write(`${claimed}.mp3`, changed);
    assertSeconds(await start(`${claimed}.mp3`), 2, `${claimed} frames`);
  }));
});

test('a file over 7 days is refused, also when its length shows only while converting', async (t) => {
  const { make, write, start } = await setUp(t, { limits: { maxSeconds: 3 } });
  await Promise.all([
    write('long.wav', noiseWav(6)), write('exact.wav', noiseWav(3)),
    make('hidden.mp3', ...tone(6), '-write_xing', '0'), make('short.mp3', ...tone(2.9), '-write_xing', '0'),
  ]);
  const names = ['long.wav', 'hidden.mp3', 'exact.wav', 'short.mp3'];
  const [long, hidden, exact, short] = await Promise.all(names.map((name) => start(name)));
  const text = refused('IMPORT_TOO_LONG', 'This file is longer than 7 days and can’t be imported. Choose a shorter file.', 1);
  assert.deepEqual([long, hidden], [text, text]);
  assertSeconds(exact, 3, 'exact');
  assertSeconds(short, 2.9, 'short');
});

test('an import that does not fit on the disk is refused with the space it needs', async (t) => {
  const { make, write, start } = await setUp(t);
  await Promise.all([
    write('long.wav', noiseWav(60)),
    make('hidden.mp3', '-f', 'lavfi', '-i', 'anoisesrc=d=60', '-ar', '16000', '-write_xing', '0'),
  ]);
  const disk = (free) => ({ statfs: async () => ({ bsize: 1, blocks: 1e12, bavail: free }) });
  const needs = (space) => refused('IMPORT_NO_SPACE', `This import needs ${space} free. Free up disk space, then try again.`, 1);
  assert.deepEqual(await Promise.all([
    start('long.wav', disk(1005000)),  // Before the conversion.
    start('long.wav', disk(1200000)),  // Silence of this length would have fitted.
    start('hidden.mp3', disk(1200000)),
    start('hidden.mp3', disk(0)),
  ]), [needs('about 2 MB'), needs('about 2 MB'), needs('more than 2 MB'), needs('about 1 MB')]);
});

test('an import that fits is not refused, however little space is left or known', async (t) => {
  const { write, start } = await setUp(t);
  await write('quiet.wav', wavBytes({ rate: 16000, data: Buffer.alloc(60 * 32000) }));
  await Promise.all([
    async () => ({ bsize: 1, blocks: 1e12, bavail: 1020000 }),
    async () => ({ bsize: 4096, blocks: 0, bavail: 0 }),
    async () => ({}),
    async () => { throw new Error('no answer'); },
  ].map(async (statfs) => assertSeconds(await start('quiet.wav', { statfs }), 60, String(statfs))));
});

test('a conversion stops at the size limit', async (t) => {
  const { write, start } = await setUp(t, { limits: { maxOutputBytes: 100000 } });
  await write('large.wav', noiseWav(60));
  assert.deepEqual(await start('large.wav'),
    refused('IMPORT_TOO_LARGE', 'Can’t import this file. It would take more than 50 GB when converted. Choose another file.', 1));
});

// --- a conversion that does not move --------------------------------------------------------------

const STALLED = refused('IMPORT_STALLED', 'Import stopped after 5 minutes with no progress. Try again.');

test('a conversion that writes nothing more is stopped, and a slow one is not', async (t) => {
  const { write, begin } = await setUp(t);
  await write('any.wav', wavBytes({ rate: 8000 }));
  const decoder = fakeDecoder();
  const { result } = await begin('any.wav', decoder.options);
  await (await decoder.child(1)).end(1);
  const child = await decoder.child(2);
  for (let step = 1; step <= 10; step += 1) {
    decoder.tick(2);
    await child.says('stdout', `total_size=1000\nout_time_us=${step}000\nprogress=continue\n`);
  }
  assert.deepEqual(child.killed, [], 'a little every time is enough');
  for (let step = 0; step < 3; step += 1) {
    assert.deepEqual(child.killed, []);
    await child.says('stdout', 'total_size=1000\nout_time_us=10000\nprogress=continue\n');
    decoder.tick();
  }
  assert.deepEqual(child.killed, ['SIGKILL'], 'a report without news is no progress');
  assert.deepEqual(await result, STALLED);
  assert.equal(decoder.clocks.size, 0);
});

test('a source that cannot be read to its end is stopped while its facts are read', async (t) => {
  const { write, begin } = await setUp(t);
  await write('any.wav', wavBytes({ rate: 8000 }));
  const decoder = fakeDecoder();
  const { result } = await begin('any.wav', decoder.options);
  const child = await decoder.child(1);
  decoder.tick(3);
  assert.deepEqual(child.killed, ['SIGKILL']);
  assert.deepEqual(await result, STALLED);
  assert.equal(decoder.children.length, 1);
});

test('cancel and quit stop FFmpeg at either step and leave nothing behind', async (t) => {
  const { write, begin } = await setUp(t);
  await write('any.wav', wavBytes({ rate: 8000 }));
  for (const [way, step] of [['cancel', 1], ['cancel', 2], ['drain', 1], ['drain', 2]]) {
    const decoder = fakeDecoder();
    const { service, result } = await begin('any.wav', decoder.options);
    if (step === 2) await (await decoder.child(1)).end(1);
    const child = await decoder.child(step);
    await service[way]();
    assert.deepEqual(await result, refused('IMPORT_CANCELLED', 'Import cancelled.'), `${way} at ${step}`);
    assert.deepEqual([child.killed, decoder.children.length, decoder.clocks.size], [['SIGKILL'], step, 0]);
  }
});

test('a real conversion that is cancelled leaves no half file', async (t) => {
  const { write, begin } = await setUp(t);
  await write('long.wav', wavBytes({ rate: 1000, data: noise(20000000) }));
  const { service, result, recordings } = await begin('long.wav');
  const written = async () => {
    const [staging] = await fs.readdir(recordings).catch(() => []);
    return staging && fs.stat(path.join(recordings, staging, 'audio.opus')).then(({ size }) => size > 0, () => false);
  };
  while (service.hasActive() && !await written()) await new Promise((resolve) => { setImmediate(resolve); });
  assert.ok(service.hasActive(), 'the conversion is still running');
  await service.cancel();
  assert.equal((await result).code, 'IMPORT_CANCELLED');
});
