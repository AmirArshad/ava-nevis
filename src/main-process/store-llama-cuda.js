'use strict';

const fs = require('node:fs');

// Inspect x64 PE import and delay-import tables without loading native code.
// Used for Store ggml-cuda.dll linkage checks and flat-directory cuDNN 9
// (cudnn64_9.dll / cudnn_ops64_9.dll) CUDA major verification.
function matchCudaImportMajor(dllName, { includeNvrtc = false } = {}) {
  const core = /^(?:cublas(?:lt)?|cudart)64_(\d+)\.dll$/i.exec(dllName);
  if (core) return Number(core[1]);
  if (includeNvrtc) {
    // e.g. nvrtc64_120_0.dll -> 12, nvrtc64_130_0.dll -> 13, nvJitLink_120_0.dll -> 12
    const aux = /^(?:nvrtc64|nvjitlink)_(\d{2})\d*_\d+\.dll$/i.exec(dllName);
    if (aux) return Number(aux[1]);
  }
  return null;
}

function parsePeCudaImportMajors(read, { includeNvrtc = false } = {}) {
  try {
    const dos = read(0, 64);
    if (dos.toString('latin1', 0, 2) !== 'MZ') return { validPe: false, majors: [] };
    const peOffset = dos.readUInt32LE(0x3c);
    const pe = read(peOffset, 24);
    if (pe.toString('latin1', 0, 4) !== 'PE\0\0' || pe.readUInt16LE(4) !== 0x8664) {
      return { validPe: false, majors: [] };
    }
    const sectionCount = pe.readUInt16LE(6);
    const optionalSize = pe.readUInt16LE(20);
    if (sectionCount > 96 || optionalSize < 112) return { validPe: false, majors: [] };
    const optional = read(peOffset + pe.length, optionalSize);
    if (optional.readUInt16LE(0) !== 0x20b) return { validPe: false, majors: [] }; // PE32+
    const directoryCount = optional.readUInt32LE(108);
    if (directoryCount > Math.floor((optional.length - 112) / 8)) return { validPe: false, majors: [] };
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
      if (!table || size < descriptorSize || size > descriptorSize * 1024) {
        return { validPe: false, majors: [] };
      }
      const descriptors = readRva(table, size);
      if (descriptors.length !== size) return { validPe: false, majors: [] };
      let terminated = false;
      for (let offset = 0; offset + descriptorSize <= size; offset += descriptorSize) {
        const descriptor = descriptors.subarray(offset, offset + descriptorSize);
        if (descriptor.every((byte) => byte === 0)) {
          terminated = true;
          break;
        }
        const nameRva = descriptor.readUInt32LE(nameOffset);
        if (!nameRva) return { validPe: false, majors: [] };
        if (index === 13 && !(descriptor.readUInt32LE(0) & 1)) return { validPe: false, majors: [] };
        const nameBytes = readRva(nameRva, 256);
        const end = nameBytes.indexOf(0);
        if (end <= 0) return { validPe: false, majors: [] };
        const major = matchCudaImportMajor(nameBytes.toString('latin1', 0, end), { includeNvrtc });
        if (major !== null) majors.add(major);
      }
      if (!terminated) return { validPe: false, majors: [] };
    }

    return { validPe: true, majors: [...majors] };
  } catch {
    return { validPe: false, majors: [] };
  }
}

function parseStoreLlamaCudaMajor(read) {
  const { validPe, majors } = parsePeCudaImportMajors(read, { includeNvrtc: false });
  if (!validPe || majors.length !== 1) return null;
  const [major] = majors;
  return major === 12 || major === 13 ? major : null;
}

function readPeCudaImportMajors(filePath, fsModule = fs, { includeNvrtc = false } = {}) {
  let fd;
  try {
    fd = fsModule.openSync(filePath, 'r');
    return parsePeCudaImportMajors((offset, length) => {
      const bytes = Buffer.alloc(length);
      if (fsModule.readSync(fd, bytes, 0, length, offset) !== length) {
        throw new Error('Truncated PE data.');
      }
      return bytes;
    }, { includeNvrtc });
  } catch {
    return { validPe: false, majors: [] };
  } finally {
    if (fd !== undefined) fsModule.closeSync(fd);
  }
}

function readPeCudaImportMajorsBuffer(buffer, { includeNvrtc = false } = {}) {
  return parsePeCudaImportMajors((offset, length) => {
    if (offset > buffer.length || length > buffer.length - offset) throw new Error('Truncated PE data.');
    return buffer.subarray(offset, offset + length);
  }, { includeNvrtc });
}

/**
 * Inspect flat-directory cuDNN 9 DLLs (cudnn64_9.dll, cudnn_ops64_9.dll) for
 * unambiguous CUDA 12 or CUDA 13 PE imports. Fails closed on invalid PE,
 * mixed majors, unsupported majors, or missing versioned CUDA imports.
 */
function readCudnnPeCudaMajor(dllPaths, fsModule = fs) {
  const list = Array.isArray(dllPaths) ? dllPaths.filter(Boolean) : [];
  if (list.length === 0) {
    return { ok: false, cudaMajor: null, reason: 'no_dlls' };
  }
  const majors = new Set();
  for (const dllPath of list) {
    const inspected = readPeCudaImportMajors(dllPath, fsModule, { includeNvrtc: true });
    if (!inspected.validPe) {
      return { ok: false, cudaMajor: null, reason: 'invalid_pe' };
    }
    for (const major of inspected.majors) {
      majors.add(major);
    }
  }
  if (majors.size === 0) {
    return { ok: false, cudaMajor: null, reason: 'no_cuda_import_found' };
  }
  if (majors.size > 1) {
    return { ok: false, cudaMajor: null, reason: 'ambiguous_cuda_major' };
  }
  const [major] = majors;
  if (major !== 12 && major !== 13) {
    return { ok: false, cudaMajor: null, reason: 'unsupported_cuda_major' };
  }
  return { ok: true, cudaMajor: major, reason: null };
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

module.exports = {
  readCudnnPeCudaMajor,
  readPeCudaImportMajors,
  readPeCudaImportMajorsBuffer,
  readStoreLlamaCudaMajor,
  readStoreLlamaCudaMajorBuffer,
};
