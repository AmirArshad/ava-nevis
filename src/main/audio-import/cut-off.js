'use strict';

const fs = require('fs');
const { IMPORT_TYPES } = require('./formats');

// The longest list of pieces takes 0.8 MB.
const MAX_PART_BYTES = 1e6;
// Small parts that stand together come with one read. A file can be made of millions of them.
const READ_BYTES = 4096;

/** The next part at the top of an MP4 or MOV file, or null when its length is unknown. */
function nextBox(head) {
  let length = head.readUInt32BE(0);
  const headBytes = length === 1 ? 16 : 8;
  // The long form of the length. When the file ends within it, the part goes on beyond the end.
  if (length === 1) length = head.length === 16 ? Number(head.readBigUInt64BE(8)) : Infinity;
  const type = head.toString('latin1', 4, 8);
  // The sound itself, the index of the file and that of one piece. Anything else at the end can be missing.
  return length < headBytes ? null : { length, type, empty: length <= headBytes, needed: ['mdat', 'moov', 'moof'].includes(type), slack: 0 };
}

/** Gives `length` bytes from a place in the file, or fewer at its end. It keeps what it read last. */
function createReader(file) {
  let start = 0;
  let held = Buffer.alloc(0);
  return async (at, length) => {
    if (at < start || at + length > start + held.length) {
      const bytes = Buffer.alloc(Math.max(length, READ_BYTES));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, at);
      start = at;
      held = bytes.subarray(0, bytesRead);
    }
    return held.subarray(at - start, at - start + length);
  };
}

/** Reads one part of a file, or null when it is larger than such a part ever is. */
const readPart = async (read, at, length) => (length > MAX_PART_BYTES ? null : read(at, length));

/** Where the last piece ends that a list of pieces (`sidx`) names, or 0 when the list cannot be read. */
function endOfPieces(part, end) {
  const long = part?.length > 8 && part[8] === 1;
  const counted = long ? 38 : 30;
  if (!part || part.length < counted + 2) return 0;
  const count = part.readUInt16BE(counted);
  if (part.length < counted + 2 + count * 12) return 0;
  let last = end + (long ? Number(part.readBigUInt64BE(28)) : part.readUInt32BE(24));
  // The first bit says what kind of piece it is.
  for (let index = 0; index < count; index += 1) last += part.readUInt32BE(counted + 2 + index * 12) & 0x7fffffff;
  return last;
}

/** Whether the index of a piece (`moof`) names any samples. The last piece of a whole file can be without. */
function namesSamples(part) {
  if (!part) return true;
  for (let at = part.indexOf('trun'); at >= 0 && at + 12 <= part.length; at = part.indexOf('trun', at + 4)) {
    if (part.readUInt32BE(at + 8)) return true;
  }
  return false;
}

/** The same for an AVI file. A recorder that stopped without closing its file leaves a length of 0. */
function nextRiff(head) {
  const length = head.readUInt32LE(4);
  if (head.toString('latin1', 0, 4) !== 'RIFF' || !length || length === 0xffffffff) return null;
  // Some writers count these 8 bytes twice.
  return { length: 8 + length + (length % 2), needed: true, slack: 8 };
}

const NEXT_PART = { mov: nextBox, avi: nextRiff };

/**
 * True when a part that the sound needs says that it goes on beyond the end of the file.
 * FFmpeg reads such an AVI up to its end without a word, and an MP4 that ends between two pieces too.
 * shortcut: a file that never states its size and ends between two pieces is taken as whole; there is nothing in it to compare with.
 */
async function isCutOff(source, ext, sourceBytes, operation) {
  const nextPart = NEXT_PART[IMPORT_TYPES[ext].reader];
  if (!nextPart) return false;
  let file;
  try {
    file = await fs.promises.open(source, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
  try {
    const read = createReader(file);
    // The index of a piece that has no sound yet.
    let waiting = null;
    for (let at = 0; at + 8 <= sourceBytes && !operation.cancelled;) {
      const head = await read(at, 16);
      const part = head.length < 8 ? null : nextPart(head);
      if (!part) return false;
      const start = at;
      at += part.length;
      if (at > sourceBytes + part.slack) return part.needed;
      if (part.type === 'sidx' && endOfPieces(await readPart(read, start, part.length), at) > sourceBytes) return true;
      if (part.type === 'moof') waiting = { start, length: part.length };
      else if (part.type !== 'mdat' || !part.empty) waiting = null;
    }
    return Boolean(waiting) && namesSamples(await readPart(read, waiting.start, waiting.length));
  } finally {
    await file.close();
  }
}

/**
 * How many seconds of sound a WAV really has when its header names more than there is, or no length. Else null.
 * FFmpeg does not say so when a `fact` part states a length, as most writers of float and A-law add. Only for
 * sound that is not compressed, where the bytes of a second are fixed.
 */
async function secondsInOpenWav(source, sourceBytes, operation) {
  let file;
  try {
    file = await fs.promises.open(source, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return null; // The conversion says that the file has changed.
    throw error;
  }
  try {
    const read = createReader(file);
    // RF64 keeps its length elsewhere.
    if ((await read(0, 4)).toString('latin1') !== 'RIFF') return null;
    let bytesPerSecond = 0;
    for (let at = 12; at + 8 <= sourceBytes && !operation.cancelled;) {
      const head = await read(at, 20);
      if (head.length < 8) return null;
      const type = head.toString('latin1', 0, 4);
      const length = head.readUInt32LE(4);
      if (type === 'fmt ' && head.length === 20) bytesPerSecond = head.readUInt32LE(16);
      if (type === 'data') {
        const there = sourceBytes - at - 8;
        return bytesPerSecond && there > 0 && (!length || length > there) ? there / bytesPerSecond : null;
      }
      at += 8 + length + (length % 2);
    }
    return null;
  } finally {
    await file.close();
  }
}

module.exports = { isCutOff, secondsInOpenWav };
