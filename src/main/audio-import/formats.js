'use strict';

/**
 * Every type of file that can be imported, by its ending. Nothing guesses a type from the content.
 *
 * - `reader`: the one FFmpeg reader that opens it. `.m4v` is an MP4 file; the reader called `m4v` is for raw video.
 * - `kind`: `audio` or `video`.
 * - `leastBytesPerSecond`: the least that a second takes in such a file. A length that needs more than
 *   the file has is not believed. For the types with a picture, and M4A, this is about half of the leanest
 *   silence at 8,000 Hz that FFmpeg could write, its index included.
 * - `decoders`: what the audio inside usually needs. A type is offered only when the bundled FFmpeg of
 *   every platform has all of them, which `tests/js/audio-import-formats.test.js` asks it.
 * - `keepsTags`: the tags of the file go into the stored audio. A video can carry a place, a device
 *   and a date, so none of the newer types does this.
 */
const IMPORT_TYPES = Object.freeze({
  '.mp3': { reader: 'mp3', kind: 'audio', leastBytesPerSecond: 500, keepsTags: true, decoders: ['mp3float'] },
  '.wav': {
    reader: 'wav', kind: 'audio', leastBytesPerSecond: 500, keepsTags: true,
    decoders: ['pcm_u8', 'pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'pcm_alaw', 'pcm_mulaw'],
  },
  '.opus': { reader: 'ogg', kind: 'audio', leastBytesPerSecond: 15, keepsTags: true, decoders: ['opus'] },
  '.m4a': { reader: 'mov', kind: 'audio', leastBytesPerSecond: 20, decoders: ['aac', 'alac'] },
  '.mp4': { reader: 'mov', kind: 'video', leastBytesPerSecond: 8, decoders: ['aac', 'mp3float', 'ac3'] },
  '.mov': { reader: 'mov', kind: 'video', leastBytesPerSecond: 20, decoders: ['aac', 'pcm_s16le', 'pcm_s24le'] },
  '.m4v': { reader: 'mov', kind: 'video', leastBytesPerSecond: 20, decoders: ['aac', 'ac3'] },
  '.mkv': {
    reader: 'matroska', kind: 'video', leastBytesPerSecond: 3,
    decoders: ['aac', 'opus', 'ac3', 'eac3', 'flac', 'mp3float', 'vorbis'],
  },
  '.webm': { reader: 'matroska', kind: 'video', leastBytesPerSecond: 35, decoders: ['opus', 'vorbis'] },
  '.avi': { reader: 'avi', kind: 'video', leastBytesPerSecond: 100, decoders: ['mp3float', 'pcm_s16le', 'ac3'] },
});

/** The arguments that open a file as its type. No reader may open anything but this one file. */
function inputArgs(source, ext) {
  const { reader } = IMPORT_TYPES[ext];
  return ['-protocol_whitelist', 'file,pipe', '-f', reader,
    // A QuickTime file can name another file as the place of a track. That one is never opened.
    ...(reader === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
    ...(ext === '.opus' ? ['-c:a', 'opus'] : []), '-i', source];
}

module.exports = { IMPORT_TYPES, inputArgs };
