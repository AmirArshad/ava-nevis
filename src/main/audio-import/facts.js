'use strict';

const { IMPORT_TYPES, inputArgs } = require('./formats');

/**
 * Asks FFmpeg what is in a file. It prints the length as text for people, where tags of the file can
 * pose as lines of FFmpeg. The tracks come from the head of a list of packet hashes, which has no tags.
 * The list stops at the first packet, and nothing is decoded. It has only the sound: one picture that
 * FFmpeg cannot describe would leave it empty.
 */
const factsArgs = (source, ext) => [...inputArgs(source, ext),
  '-map', '0:a?', '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
  '-c', 'copy', '-fs', '1', '-f', 'framehash', 'pipe:1'];

/** What the encoder writes for a second of ordinary sound, by its own default bit rate. */
function usualOutputBytesPerSecond(layout) {
  if (layout === 'mono') return 8000;
  const channels = (String(layout).match(/\d+/g) || []).reduce((sum, count) => sum + Number(count), 0);
  return 6000 * Math.max(2, channels);
}

/**
 * True for the line with which a reader says that the file ended too soon. FFmpeg still ends without
 * an error then. AVI has no such line; see `isCutOff`.
 */
function saysCutOff(line, ext) {
  const { reader } = IMPORT_TYPES[ext];
  return (reader === 'matroska' && /^\[[^\]]*\] File ended prematurely/.test(line))
    || (reader === 'mov' && /^\[[^\]]*\] stream \d+, offset 0x[0-9a-f]+: partial file/.test(line));
}

/** Collects the facts of one file from both outputs of FFmpeg. */
function createFactsReader(ext) {
  const seen = { opened: false, inStreams: false, audioLine: false, listed: false, tracks: 0,
    listedSampleRate: null, stderrSampleRate: null, layout: '', codec: '',
    seconds: null, estimated: false, cutOff: false };
  return {
    text(line) {
      if (!seen.opened) {
        if (/^Input #0, /.test(line)) { seen.opened = true; return; }
        if (/^\[[^\]]*\] Invalid sample rate/.test(line)) seen.stderrSampleRate = 0;
        if (/^\[[^\]]*\] Estimating duration from bitrate/.test(line)) seen.estimated = true;
        if (saysCutOff(line, ext)) seen.cutOff = true;
        return;
      }
      if (/^ {2}Stream #0:\d+/.test(line) || /^Stream mapping:/.test(line) || /^Output #0, /.test(line)) {
        seen.inStreams = true;
      }
      if (/^ {2}Stream #0:\d+.*?: Audio: /.test(line)) seen.audioLine = true;
      if (!seen.inStreams) {
        const length = /^ {2}Duration: (\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(line);
        if (length) seen.seconds = Number(length[1]) * 3600 + Number(length[2]) * 60 + Number(length[3]);
      }
    },
    /** Number 0 is the track that is imported. */
    list(line) {
      const [, key, track, value] = /^#(\w+) (\d+): (.*)$/.exec(line) || [];
      if (key === 'media_type') {
        seen.listed = true;
        if (value === 'audio') seen.tracks += 1;
      }
      if (track !== '0' || !seen.tracks) return;
      if (key === 'codec_id') seen.codec = value;
      if (key === 'sample_rate') seen.listedSampleRate = Number(value);
      if (key === 'channel_layout_name') seen.layout = value;
    },
    /** `seconds` is null when the file does not say, or says what its bytes cannot hold. It is that of the longest track. */
    result(sourceBytes) {
      const guessed = seen.estimated && !seen.codec.startsWith('pcm_');
      const possible = seen.seconds > 0 && seen.seconds * IMPORT_TYPES[ext].leastBytesPerSecond <= sourceBytes;
      return {
        audioTracks: seen.tracks || null,
        // Without sound FFmpeg makes no list, and the text has to do.
        noAudio: seen.opened && !seen.tracks && (seen.listed || !seen.audioLine),
        // One track that FFmpeg cannot describe leaves the list empty. Then nobody knows the number or the sample rate.
        unlisted: !IMPORT_TYPES[ext].keepsTags && seen.audioLine && !seen.tracks,
        cutOff: seen.cutOff,
        codec: seen.codec,
        sampleRate: seen.listedSampleRate !== null ? seen.listedSampleRate : seen.stderrSampleRate,
        seconds: possible && !guessed ? seen.seconds : null,
        usualBytesPerSecond: usualOutputBytesPerSecond(seen.layout),
        // The header has no length, or one beyond the end of the file.
        openEnded: ext === '.wav' && seen.estimated,
      };
    },
  };
}

module.exports = { createFactsReader, factsArgs, saysCutOff };
