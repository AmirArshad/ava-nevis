'use strict';

const fs = require('node:fs');

// Inspect the x64 ggml CUDA backend without loading native code. Look at import
// names (including delay imports), since the CLI and server load ggml indirectly.
function parseStoreLlamaCudaMajor(read) {
  try {
    const dos = read(0, 64);
    if (dos.toString('latin1', 0, 2) !== 'MZ') return null;
    const peOffset = dos.readUInt32LE(0x3c);
    const pe = read(peOffset, 24);
    if (pe.toString('latin1', 0, 4) !== 'PE\0\0' || pe.readUInt16LE(4) !== 0x8664) return null;
    const sectionCount = pe.readUInt16LE(6);
    const optionalSize = pe.readUInt16LE(20);
    if (sectionCount > 96 || optionalSize < 112) return null;
    const optional = read(peOffset + pe.length, optionalSize);
    if (optional.readUInt16LE(0) !== 0x20b) return null; // PE32+
    const directoryCount = optional.readUInt32LE(108);
    if (directoryCount > Math.floor((optional.length - 112) / 8)) return null;
    const sections = read(peOffset + pe.length + optionalSize, sectionCount * 40);
    const readRva = (rva, length) => {
      for (let section = 0; section < sections.length; section += 40) {
        const virtualSize = sections.readUInt32LE(section + 8);
        const virtualAddr = sections.readUInt32LE(section + 12);
        const rawSize = sections.readUInt32LE(section + 16);
        const rawPtr = sections.readUInt32LE(section + 20);
        if (rawPtr === 0 || rawSize === 0) continue;
        const mappedSize = virtualSize > 0 ? Math.min(rawSize, virtualSize) : rawSize;
        const relative = rva - virtualAddr;
        if (relative >= 0 && relative < mappedSize) {
          return read(rawPtr + relative, Math.min(length, mappedSize - relative));
        }
      }
      throw new Error('PE import outside file sections.');
    };

    const majors = new Set();
    for (const [index, descriptorSize, nameOffset] of [[1, 20, 12], [13, 32, 4]]) {
      if (directoryCount <= index) continue;
      const directory = 112 + index * 8;
      const table = optional.readUInt32LE(directory);
      const size = optional.readUInt32LE(directory + 4);
      if (!table && !size) continue;
      if (!table || size < descriptorSize || size > descriptorSize * 1024) return null;
      const descriptors = readRva(table, size);
      if (descriptors.length !== size) return null;
      let terminated = false;
      for (let offset = 0; offset + descriptorSize <= size; offset += descriptorSize) {
        const descriptor = descriptors.subarray(offset, offset + descriptorSize);
        if (descriptor.every((byte) => byte === 0)) {
          terminated = true;
          break;
        }
        const nameRva = descriptor.readUInt32LE(nameOffset);
        if (!nameRva) return null;
        if (index === 13 && !(descriptor.readUInt32LE(0) & 1)) return null;
        const nameBytes = readRva(nameRva, 256);
        const end = nameBytes.indexOf(0);
        if (end <= 0) return null;
        const match = /^(?:cublas(?:lt)?|cudart)64_(\d+)\.dll$/i.exec(nameBytes.toString('latin1', 0, end));
        if (match) majors.add(Number(match[1]));
      }
      if (!terminated) return null;
    }

    const [major] = majors;
    return majors.size === 1 && (major === 12 || major === 13) ? major : null;
  } catch {
    return null;
  }
}

function readStoreLlamaCudaMajor(filePath, fsModule = fs) {
  let fd;
  try {
    fd = fsModule.openSync(filePath, 'r');
    return parseStoreLlamaCudaMajor((offset, length) => {
      const bytes = Buffer.alloc(length);
      if (fsModule.readSync(fd, bytes, 0, length, offset) !== length) {
        throw new Error('Truncated PE data.');
      }
      return bytes;
    });
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fsModule.closeSync(fd);
  }
}

function readStoreLlamaCudaMajorBuffer(buffer) {
  return parseStoreLlamaCudaMajor((offset, length) => {
    if (offset > buffer.length || length > buffer.length - offset) throw new Error('Truncated PE data.');
    return buffer.subarray(offset, offset + length);
  });
}

module.exports = { readStoreLlamaCudaMajor, readStoreLlamaCudaMajorBuffer };
