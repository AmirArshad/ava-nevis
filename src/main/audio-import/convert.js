'use strict';

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { performance } = require('perf_hooks');
const { isCutOff, secondsInOpenWav } = require('./cut-off');
const { createFactsReader, factsArgs, saysCutOff } = require('./facts');
const { IMPORT_TYPES, inputArgs } = require('./formats');
const { IMPORT_LIMITS, refusals } = require('./limits');

// The encoder writes about 230 bytes for a second of silence, and never less.
const LEAST_OUTPUT_BYTES_PER_SECOND = 200;
const MAX_LINE = 65536;
const INVALID_AUDIO_TEXT = 'Couldn’t read the audio in this file. It may be damaged or incomplete. Choose another file.';
const PROGRESS_MS = 1000;

/**
 * Sound that starts late or has a hole keeps its place in time, as silence. Without this the stored
 * audio is shorter than it says. FFmpeg makes all of the silence of one hole in memory, at the rate it
 * has there, so the rate comes down to one of Opus first.
 * `aresample` also throws sound away, at the start for a millisecond already, when a time stamp is before the
 * end of the sound so far. So it only ever sees two kinds: exactly that end, or a hole of more than 0.1 seconds.
 * After a step back the rest is moved on, to where the sound before it ends.
 * shortcut: a hole of more than 10 minutes becomes one of 10 minutes; fill it in pieces when somebody misses the rest.
 */
const FILL_HOLES = ['-af', ['aformat=sample_rates=48000|24000|16000|12000|8000',
  // 0: how far the time stamps are moved. 1: where the sound so far ends. 2: the hole before this frame. 3: where it goes.
  `asetpts='${[
    'st(2,if(isnan(PTS),0,PTS+ld(0)-ld(1)))',
    'st(0,ld(0)+if(gt(ld(2),600/TB),600/TB-ld(2),if(lt(ld(2),-0.05/TB),-ld(2),0)))',
    'st(3,if(gt(ld(2),0.1/TB),PTS+ld(0),ld(1)))',
    'st(1,ld(3)+NB_SAMPLES/SR/TB)',
    'ld(3)',
  ].join(';')}'`,
  'aresample=async=1:min_hard_comp=0.1:first_pts=0'].join(',')];

const failure = (code, message) => Object.assign(new Error(message), { code });
const invalidAudio = () => failure('IMPORT_INVALID_AUDIO', INVALID_AUDIO_TEXT);
const cancelled = () => failure('IMPORT_CANCELLED', 'Import cancelled.');

/** Calls back for each whole line. What is beyond MAX_LINE in one line is dropped. */
function eachLine(stream, onLine) {
  let rest = '';
  stream.setEncoding('utf8');
  stream.on('data', (text) => {
    const lines = (rest + text).split(/\r?\n/);
    rest = lines.pop().slice(0, MAX_LINE);
    lines.forEach(onLine);
  });
  stream.on('end', () => { if (rest) onLine(rest); });
}

function createAudioConverter({ ffmpegPath, spawn = childProcess.spawn, statfs = (dir) => fs.promises.statfs(dir),
  setInterval: every = setInterval, clearInterval: stopEvery = clearInterval, now = () => performance.now(), limits: changed } = {}) {
  const limits = { ...IMPORT_LIMITS, ...changed };

  /**
   * Runs FFmpeg until it ends, and ends it when nothing moves. `watch(child, moved)` reads its output.
   * Resolves with the exit code only after the process is gone, so its files can be removed.
   */
  function run(args, operation, watch) {
    if (operation.cancelled) return Promise.reject(cancelled());
    return new Promise((resolve, reject) => {
      const child = spawn(ffmpegPath, ['-nostdin', '-hide_banner', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let quietTicks = 0;
      let stalled = false;
      operation.child = child;
      watch(child, () => { quietTicks = 0; });
      const timer = every(() => {
        quietTicks += 1;
        if (quietTicks < limits.stallTicks || stalled) return;
        stalled = true;
        // A process that waits for a disk does not answer a polite request.
        child.kill('SIGKILL');
      }, limits.stallTickMs);
      const settle = (finish) => { stopEvery(timer); operation.child = null; finish(); };
      child.once('error', () => settle(() => reject(failure('IMPORT_DECODER_UNAVAILABLE', 'The audio decoder could not start.'))));
      child.once('close', (code) => settle(() => {
        if (operation.cancelled) reject(cancelled());
        else if (stalled) reject(refusals.stalled());
        else resolve(code);
      }));
    });
  }

  async function readFacts(source, ext, sourceBytes, operation) {
    const facts = createFactsReader(ext);
    await run(factsArgs(source, ext), operation, (child, moved) => {
      eachLine(child.stdout, (line) => { moved(); facts.list(line); });
      eachLine(child.stderr, (line) => { moved(); facts.text(line); });
    });
    return facts.result(sourceBytes);
  }

  /** The bytes that an import may fill, or null when the disk does not say. */
  async function readFreeBytes(dir) {
    try {
      const { bavail, bsize, blocks } = await statfs(dir);
      const free = Number(bavail) * Number(bsize);
      return Number.isFinite(free) && free >= 0 && Number(blocks) !== 0 ? free : null;
    } catch (error) {
      return null;
    }
  }

  /** Refuses what is certain to break a limit. The rest is held by the limits of the conversion. */
  function checkFacts(facts, free) {
    if (facts.sampleRate !== null && (facts.sampleRate < limits.minSampleRate || facts.sampleRate > limits.maxSampleRate)) throw refusals.sampleRate();
    if (facts.seconds > limits.maxSeconds) throw refusals.tooLong();
    if (free === null) return;
    const least = (facts.seconds || 0) * LEAST_OUTPUT_BYTES_PER_SECOND;
    if (free - limits.keepFreeBytes <= least) {
      throw refusals.noSpace({ needed: (facts.seconds || 0) * facts.usualBytesPerSecond + limits.keepFreeBytes, free });
    }
  }

  /** Passes on how far a conversion is, at most once a second. */
  function createProgress(facts, operation, onProgress) {
    let done = 0;
    let sentAt = -Infinity;
    return (seconds) => {
      done = Math.max(done, seconds);
      if (!facts.audioTracks || operation.cancelled || now() - sentAt < PROGRESS_MS) return;
      sentAt = now();
      onProgress({ audioTracks: facts.audioTracks, doneSeconds: done, ...(facts.seconds === null ? {} : { totalSeconds: facts.seconds }) });
    };
  }

  /** The conversion itself. Resolves with what FFmpeg said about it, whether it went well or not. */
  async function writeAudio(source, ext, output, { facts, maxBytes, operation, onProgress }) {
    const progress = { out_time_us: '', total_size: '' };
    const said = { code: null, seconds: 0, cutOff: false, diskFull: false };
    const report = createProgress(facts, operation, onProgress);
    report(0);
    said.code = await run([
      '-loglevel', 'error', '-xerror',
      // The last packet of such a file is a short one, which -xerror takes for damage.
      ...(facts.openEnded ? ['-fflags', '+discardcorrupt', '-max_size', '1024'] : []),
      ...inputArgs(source, ext),
      '-map', '0:a:0', '-vn', ...(IMPORT_TYPES[ext].keepsTags ? [] : ['-map_metadata', '-1', '-map_chapters', '-1', ...FILL_HOLES]),
      '-c:a', 'libopus', '-f', 'opus',
      // FFmpeg ends without an error at both limits, so they are looked at again below.
      '-t', String(limits.maxSeconds + 1), '-fs', String(maxBytes),
      '-y', '-progress', 'pipe:1', output,
    ], operation, (child, moved) => {
      // FFmpeg reports twice a second also when it waits, so only a new value counts.
      eachLine(child.stdout, (line) => {
        const [key, value] = line.split('=');
        if (!Object.hasOwn(progress, key) || !/^\d+$/.test(value) || progress[key] === value) return;
        progress[key] = value;
        moved();
        if (key === 'out_time_us') report(Number(value) / 1000000);
      });
      eachLine(child.stderr, (line) => {
        if (saysCutOff(line, ext)) said.cutOff = true;
        if (/no space left on device|disk full/i.test(line)) said.diskFull = true;
      });
    });
    said.seconds = Number(progress.out_time_us) / 1000000;
    return said;
  }

  /** Whether the file is not the one that was looked at first. Its access time does not count. */
  async function hasChanged(source, before) {
    try {
      const after = await fs.promises.stat(source);
      return after.size !== before.size || after.mtimeMs !== before.mtimeMs;
    } catch (error) {
      return true;
    }
  }

  /**
   * Writes `output` and returns its length in seconds, or throws. The caller removes the output.
   * `operation.audioTracks` is set as soon as the number is known, `onProgress` hears how far it is.
   */
  async function convert(source, output, operation, onProgress = () => {}) {
    const ext = path.extname(source).toLowerCase();
    const stat = await fs.promises.stat(source);
    if (!stat.isFile() || !stat.size) throw invalidAudio();
    // FFmpeg does not say why it cannot open a file. One that another program holds is not damaged.
    await (await fs.promises.open(source, 'r')).close();
    const facts = await readFacts(source, ext, stat.size, operation);
    if (facts.audioTracks) operation.audioTracks = facts.audioTracks;
    if (await hasChanged(source, stat)) throw refusals.sourceChanged();
    if (facts.cutOff || await isCutOff(source, ext, stat.size, operation)) {
      throw await hasChanged(source, stat) ? refusals.sourceChanged() : invalidAudio();
    }
    if (facts.noAudio) throw refusals.noAudioTrack();
    if (facts.unlisted) throw invalidAudio();
    if (ext === '.wav' && !facts.openEnded && facts.codec.startsWith('pcm_')) {
      const seconds = await secondsInOpenWav(source, stat.size, operation);
      if (seconds !== null) Object.assign(facts, { openEnded: true, seconds });
    }
    const free = await readFreeBytes(path.dirname(output));
    checkFacts(facts, free);
    const room = free === null ? Infinity : free - limits.keepFreeBytes;
    const maxBytes = Math.floor(Math.min(room, limits.maxOutputBytes));

    const { code, seconds, cutOff, diskFull } = await writeAudio(source, ext, output, { facts, maxBytes, operation, onProgress });
    if (code !== 0 && diskFull) throw failure('ENOSPC', 'Not enough disk space to import audio.');
    if (await hasChanged(source, stat)) throw refusals.sourceChanged();
    if (code !== 0 || cutOff || !seconds) throw invalidAudio();
    const size = (await fs.promises.stat(output)).size;
    if (!size) throw invalidAudio();
    if (seconds > limits.maxSeconds + 0.5) throw refusals.tooLong();
    if (size >= maxBytes) {
      if (maxBytes < room) throw refusals.tooLarge();
      const bytesPerSecond = Math.max(facts.usualBytesPerSecond, size / seconds);
      throw refusals.noSpace({ needed: (facts.seconds || 0) * bytesPerSecond + limits.keepFreeBytes, free });
    }
    return seconds;
  }

  return { convert };
}

module.exports = { INVALID_AUDIO_TEXT, createAudioConverter };
