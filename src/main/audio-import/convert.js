'use strict';

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { IMPORT_LIMITS, refusals } = require('./limits');

const FORMATS = { '.wav': 'wav', '.mp3': 'mp3', '.opus': 'ogg' };

// The least a second of sound takes in a file. A header that claims more time than that is wrong.
const LEAST_SOURCE_BYTES_PER_SECOND = { '.wav': 500, '.mp3': 500, '.opus': 15 };
// The encoder writes about 230 bytes for a second of silence, and never less.
const LEAST_OUTPUT_BYTES_PER_SECOND = 200;
const MAX_LINE = 65536;

const failure = (code, message) => Object.assign(new Error(message), { code });
const invalidAudio = () => failure('IMPORT_INVALID_AUDIO', 'Could not decode the selected audio.');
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

/** What the encoder writes for a second of ordinary sound, by its own default bit rate. */
function usualOutputBytesPerSecond(layout) {
  if (layout === 'mono') return 8000;
  const channels = (String(layout).match(/\d+/g) || []).reduce((sum, count) => sum + Number(count), 0);
  return 6000 * Math.max(2, channels);
}

/** The rate, layout and length that FFmpeg prints for a source. Lines of the file's own tags are indented deeper. */
function createFactsReader() {
  const seen = { sampleRate: null, layout: '', codec: '', seconds: null, estimated: false };
  return {
    line(text) {
      if (/^\[[^\]]*\] Invalid sample rate/.test(text)) seen.sampleRate = 0;
      if (/^\[[^\]]*\] Estimating duration from bitrate/.test(text)) seen.estimated = true;
      const length = /^ {2}Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(text);
      if (length) seen.seconds = Number(length[1]) * 3600 + Number(length[2]) * 60 + Number(length[3]);
      const stream = /^ {2}Stream #0:\d+.*?: Audio: (\w+).*?, (\d+) Hz(?:, ([^,]+))?/.exec(text);
      if (stream && !seen.codec) {
        seen.codec = stream[1];
        seen.sampleRate = Number(stream[2]);
        seen.layout = stream[3] || '';
      }
    },
    /** `seconds` is null when the file does not say, or says what its bytes cannot hold. */
    result(ext, sourceBytes) {
      const guessed = seen.estimated && !seen.codec.startsWith('pcm_');
      const possible = seen.seconds > 0 && seen.seconds * LEAST_SOURCE_BYTES_PER_SECOND[ext] <= sourceBytes;
      return {
        sampleRate: seen.sampleRate,
        seconds: possible && !guessed ? seen.seconds : null,
        usualBytesPerSecond: usualOutputBytesPerSecond(seen.layout),
        // The header has no length, or one beyond the end of the file.
        openEnded: ext === '.wav' && seen.estimated,
      };
    },
  };
}

function createAudioConverter({ ffmpegPath, spawn = childProcess.spawn, statfs = (dir) => fs.promises.statfs(dir),
  setInterval: every = setInterval, clearInterval: stopEvery = clearInterval, limits: changed } = {}) {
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

  const inputArgs = (source, ext) => ['-protocol_whitelist', 'file,pipe', '-f', FORMATS[ext],
    ...(ext === '.opus' ? ['-c:a', 'opus'] : []), '-i', source];

  /** Without an output file FFmpeg only prints what it found, and ends with an error code. */
  async function readFacts(source, ext, sourceBytes, operation) {
    const facts = createFactsReader();
    await run(inputArgs(source, ext), operation, (child, moved) => {
      child.stdout.resume();
      eachLine(child.stderr, (line) => { moved(); facts.line(line); });
    });
    return facts.result(ext, sourceBytes);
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

  /** Writes `output` and returns its length in seconds, or throws. The caller removes the output. */
  async function convert(source, output, operation) {
    const ext = path.extname(source).toLowerCase();
    const stat = await fs.promises.stat(source);
    if (!stat.isFile() || !stat.size) throw invalidAudio();
    const facts = await readFacts(source, ext, stat.size, operation);
    const free = await readFreeBytes(path.dirname(output));
    checkFacts(facts, free);
    const room = free === null ? Infinity : free - limits.keepFreeBytes;
    const maxBytes = Math.floor(Math.min(room, limits.maxOutputBytes));

    const progress = { out_time_us: '', total_size: '' };
    let diagnostic = '';
    const code = await run([
      '-loglevel', 'error', '-xerror',
      // The last packet of such a file is a short one, which -xerror takes for damage.
      ...(facts.openEnded ? ['-fflags', '+discardcorrupt', '-max_size', '1024'] : []),
      ...inputArgs(source, ext),
      '-map', '0:a:0', '-vn', '-c:a', 'libopus', '-f', 'opus',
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
      });
      child.stderr.on('data', (data) => { diagnostic = (diagnostic + data.toString()).slice(-4096); });
    });
    const seconds = Number(progress.out_time_us) / 1000000;
    if (code !== 0 || !seconds) {
      throw /no space left on device|disk full/i.test(diagnostic) ? failure('ENOSPC', 'Not enough disk space to import audio.') : invalidAudio();
    }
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

module.exports = { FORMATS, createAudioConverter };
