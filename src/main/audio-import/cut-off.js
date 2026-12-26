'use strict';

const fs = require('fs');
const { IMPORT_TYPES } = require('./formats');

/** The next part at the top of an MP4 or MOV file, or null when its length is unknown. */
function nextBox(head) {
  let length = head.readUInt32BE(0);
  // The long form of the length. When the file ends within it, the part goes on beyond the end.
  if (length === 1) length = head.length === 16 ? Number(head.readBigUInt64BE(8)) : Infinity;
  const type = head.toString('latin1', 4, 8);
  // The sound itself, the index of the file and that of one piece. Anything else at the end can be missing.
  // The index of a piece is never the last part: its sound follows.
  return length < 8 ? null : { length, needed: ['mdat', 'moov', 'moof'].includes(type), slack: 0, goesOn: type === 'moof' };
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
    const head = Buffer.alloc(16);
    let goesOn = false;
    for (let at = 0; at + 8 <= sourceBytes && !operation.cancelled;) {
      const { bytesRead } = await file.read(head, 0, 16, at);
      const part = bytesRead < 8 ? null : nextPart(head.subarray(0, bytesRead));
      if (!part) return false;
      at += part.length;
      goesOn = Boolean(part.goesOn);
      if (at > sourceBytes + part.slack) return part.needed;
    }
    return goesOn;
  } finally {
    await file.close();
  }
}

module.exports = { isCutOff };
