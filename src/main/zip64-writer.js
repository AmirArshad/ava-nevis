'use strict';

/**
 * Zero-dependency streaming ZIP64 writer for AvaNevis.
 *
 * Streams files directly from disk in bounded chunks (64 KiB) without buffering
 * entire files in RAM, computing both IEEE CRC-32 and SHA-256 in a single pass.
 * Produces standard ZIP64 archives with UTF-8 filenames, data descriptors,
 * ZIP64 extra fields, ZIP64 EOCD record, and ZIP64 EOCD locator.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const STREAM_HIGH_WATER_MARK = 64 * 1024;
const ZIP_VERSION_MADE_BY = (3 << 8) | 45; // Unix + ZIP 4.5 (ZIP64)
const ZIP_VERSION_NEEDED_ZIP64 = 45;
const GPBF_DATA_DESCRIPTOR = 0x0008;
const GPBF_UTF8 = 0x0800;
const GPBF_STREAMING_UTF8 = GPBF_DATA_DESCRIPTOR | GPBF_UTF8;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_DATA_DESCRIPTOR = 0x08074b50;
const SIG_CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_EOCD_LOCATOR = 0x07064b50;
const SIG_EOCD = 0x06054b50;
const EXTRA_HEADER_ZIP64 = 0x0001;

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const UINT32_MAX_BIG = 0xffffffffn;

const STORE_EXTENSIONS = new Set([
  '.opus',
  '.mp3',
  '.m4a',
  '.ogg',
  '.aac',
  '.flac',
  '.zip',
  '.gz',
  '.bz2',
  '.xz',
  '.7z',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.mp4',
  '.webm',
  '.mkv',
]);

// Precompute standard IEEE 802.3 CRC-32 lookup table (polynomial 0xEDB88320).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc, buffer) {
  let c = crc >>> 0;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

function crc32(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  return (crc32Update(0xffffffff, buf) ^ 0xffffffff) >>> 0;
}

function createAbortError(message = 'ZIP export aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

const SOURCE_UNREADABLE = 'ZIP_SOURCE_UNREADABLE';
// These say something about this process or computer, not about the one file.
const PROCESS_LIMIT_CODES = new Set(['EMFILE', 'ENFILE', 'ENOMEM']);

function createSourceError(reason, cause) {
  const err = new Error(`A file could not be read (${reason}).`, { cause });
  err.code = SOURCE_UNREADABLE;
  return err;
}

/** A system error from reading one source file, marked so that an export can go on without that file. */
function toSourceReadError(error) {
  const code = String(error?.code || '');
  return /^(?:E(?!RR_)|UNKNOWN$)/.test(code) && !PROCESS_LIMIT_CODES.has(code) ? createSourceError(code, error) : error;
}

function checkAborted(signal) {
  if (signal && signal.aborted) {
    throw createAbortError(
      signal.reason instanceof Error ? signal.reason.message : 'ZIP export aborted',
    );
  }
}

/**
 * Normalize a ZIP archive entry path to forward slashes and reject Zip Slip,
 * absolute paths, Windows drive letters, NUL bytes, and traversal segments.
 */
function normalizeZipEntryName(rawName) {
  if (typeof rawName !== 'string' || !rawName) {
    throw new Error('ZIP entry name must be a non-empty string.');
  }
  if (/[\x00-\x1f\x7f]/.test(rawName)) {
    throw new Error(`Invalid ZIP entry name (contains control character): ${rawName}`);
  }
  if (/^[A-Za-z]:/.test(rawName)) {
    throw new Error(`Invalid ZIP entry name (Windows drive letter): ${rawName}`);
  }
  if (rawName.startsWith('/') || rawName.startsWith('\\')) {
    throw new Error(`Invalid ZIP entry name (leading slash): ${rawName}`);
  }

  const normalized = rawName.replace(/\\/g, '/');
  if (normalized.endsWith('/')) {
    throw new Error(`Invalid ZIP entry name (trailing slash): ${rawName}`);
  }

  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Invalid ZIP entry name (unsafe path segment): ${rawName}`);
    }
  }

  const joined = segments.join('/');
  if (Buffer.byteLength(joined, 'utf8') > UINT16_MAX) {
    throw new Error(`Invalid ZIP entry name (exceeds ${UINT16_MAX} UTF-8 bytes).`);
  }

  return joined;
}

/**
 * Decide whether an entry should be compressed with DEFLATE (true) or stored
 * uncompressed with STORE (false).
 */
function shouldCompressEntry(entryName, explicitCompress) {
  if (typeof explicitCompress === 'boolean') {
    return explicitCompress;
  }
  const ext = path.posix.extname(String(entryName || '')).toLowerCase();
  return !STORE_EXTENSIONS.has(ext);
}

/**
 * Encode a JS Date as DOS time (uint16) and DOS date (uint16).
 */
function toDosDateTime(dateInput) {
  const d = dateInput instanceof Date && Number.isFinite(dateInput.getTime())
    ? dateInput
    : new Date();
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = Math.floor(d.getSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Build a Local File Header with streaming data-descriptor bit and a 20-byte
 * ZIP64 extra field (header ID 0x0001, data size 16, sizes set to 0 as
 * required when GPBF bit 3 is set).
 */
function buildLocalFileHeader({ nameBuf, method, dosTime, dosDate }) {
  const extra = Buffer.alloc(20);
  extra.writeUInt16LE(EXTRA_HEADER_ZIP64, 0);
  extra.writeUInt16LE(16, 2);
  extra.writeBigUInt64LE(0n, 4);
  extra.writeBigUInt64LE(0n, 12);

  const header = Buffer.alloc(30 + nameBuf.length + extra.length);
  header.writeUInt32LE(SIG_LOCAL_FILE_HEADER, 0);
  header.writeUInt16LE(ZIP_VERSION_NEEDED_ZIP64, 4);
  header.writeUInt16LE(GPBF_STREAMING_UTF8, 6);
  header.writeUInt16LE(method, 8);
  header.writeUInt16LE(dosTime, 10);
  header.writeUInt16LE(dosDate, 12);
  header.writeUInt32LE(0, 14); // CRC-32 in data descriptor
  header.writeUInt32LE(0, 18); // Compressed size in data descriptor
  header.writeUInt32LE(0, 22); // Uncompressed size in data descriptor
  header.writeUInt16LE(nameBuf.length, 26);
  header.writeUInt16LE(extra.length, 28);
  nameBuf.copy(header, 30);
  extra.copy(header, 30 + nameBuf.length);
  return header;
}

/**
 * Build a 24-byte ZIP64 Data Descriptor (signature + CRC-32 + 64-bit
 * compressed size + 64-bit uncompressed size).
 */
function buildZip64DataDescriptor({ crc32Value, compressedSize, uncompressedSize }) {
  const desc = Buffer.alloc(24);
  desc.writeUInt32LE(SIG_DATA_DESCRIPTOR, 0);
  desc.writeUInt32LE(crc32Value >>> 0, 4);
  desc.writeBigUInt64LE(BigInt(compressedSize), 8);
  desc.writeBigUInt64LE(BigInt(uncompressedSize), 16);
  return desc;
}

/**
 * Build a Central Directory File Header, emitting ZIP64 extra fields in strict
 * APPNOTE 4.5.3 order whenever a 32-bit field overflows or `forceZip64` is set.
 */
function buildCentralDirectoryHeader(entry, { forceZip64 = false } = {}) {
  const uncompBig = BigInt(entry.uncompressedSize);
  const compBig = BigInt(entry.compressedSize);
  const offsetBig = BigInt(entry.localHeaderOffset);

  const needUncomp64 = forceZip64 || uncompBig >= UINT32_MAX_BIG;
  const needComp64 = forceZip64 || compBig >= UINT32_MAX_BIG;
  const needOffset64 = forceZip64 || offsetBig >= UINT32_MAX_BIG;

  const extraFields = [];
  if (needUncomp64) extraFields.push(uncompBig);
  if (needComp64) extraFields.push(compBig);
  if (needOffset64) extraFields.push(offsetBig);

  let extra = Buffer.alloc(0);
  if (extraFields.length > 0) {
    extra = Buffer.alloc(4 + extraFields.length * 8);
    extra.writeUInt16LE(EXTRA_HEADER_ZIP64, 0);
    extra.writeUInt16LE(extraFields.length * 8, 2);
    for (let i = 0; i < extraFields.length; i += 1) {
      extra.writeBigUInt64LE(extraFields[i], 4 + i * 8);
    }
  }

  const nameBuf = entry.nameBuf;
  const header = Buffer.alloc(46 + nameBuf.length + extra.length);
  header.writeUInt32LE(SIG_CENTRAL_DIRECTORY_HEADER, 0);
  header.writeUInt16LE(ZIP_VERSION_MADE_BY, 4);
  header.writeUInt16LE(ZIP_VERSION_NEEDED_ZIP64, 6);
  header.writeUInt16LE(GPBF_STREAMING_UTF8, 8);
  header.writeUInt16LE(entry.method, 10);
  header.writeUInt16LE(entry.dosTime, 12);
  header.writeUInt16LE(entry.dosDate, 14);
  header.writeUInt32LE(entry.crc32 >>> 0, 16);
  header.writeUInt32LE(needComp64 ? UINT32_MAX : Number(compBig), 20);
  header.writeUInt32LE(needUncomp64 ? UINT32_MAX : Number(uncompBig), 24);
  header.writeUInt16LE(nameBuf.length, 28);
  header.writeUInt16LE(extra.length, 30);
  header.writeUInt16LE(0, 32); // File comment length
  header.writeUInt16LE(0, 34); // Disk number start
  header.writeUInt16LE(0, 36); // Internal file attributes
  header.writeUInt32LE((0o100644 << 16) >>> 0, 38); // External file attributes (regular file)
  header.writeUInt32LE(needOffset64 ? UINT32_MAX : Number(offsetBig), 42);
  nameBuf.copy(header, 46);
  extra.copy(header, 46 + nameBuf.length);
  return header;
}

/**
 * Build ZIP64 EOCD Record (56 bytes), ZIP64 EOCD Locator (20 bytes), and
 * standard EOCD Record (22 bytes).
 */
function buildZip64EocdBuffers({
  entryCount,
  cdSize,
  cdOffset,
  zip64EocdOffset,
  forceZip64 = false,
}) {
  const countBig = BigInt(entryCount);
  const cdSizeBig = BigInt(cdSize);
  const cdOffsetBig = BigInt(cdOffset);
  const eocd64OffsetBig = BigInt(zip64EocdOffset);

  // 1. ZIP64 End of Central Directory Record (56 bytes)
  const zip64Eocd = Buffer.alloc(56);
  zip64Eocd.writeUInt32LE(SIG_ZIP64_EOCD, 0);
  zip64Eocd.writeBigUInt64LE(44n, 4); // Remaining size after this field (56 - 12)
  zip64Eocd.writeUInt16LE(ZIP_VERSION_MADE_BY, 12);
  zip64Eocd.writeUInt16LE(ZIP_VERSION_NEEDED_ZIP64, 14);
  zip64Eocd.writeUInt32LE(0, 16); // Number of this disk
  zip64Eocd.writeUInt32LE(0, 20); // Disk where central directory starts
  zip64Eocd.writeBigUInt64LE(countBig, 24); // Entries on this disk
  zip64Eocd.writeBigUInt64LE(countBig, 32); // Total entries
  zip64Eocd.writeBigUInt64LE(cdSizeBig, 40); // Size of central directory
  zip64Eocd.writeBigUInt64LE(cdOffsetBig, 48); // Offset of central directory

  // 2. ZIP64 End of Central Directory Locator (20 bytes)
  const zip64Locator = Buffer.alloc(20);
  zip64Locator.writeUInt32LE(SIG_ZIP64_EOCD_LOCATOR, 0);
  zip64Locator.writeUInt32LE(0, 4); // Disk with start of ZIP64 EOCD
  zip64Locator.writeBigUInt64LE(eocd64OffsetBig, 8);
  zip64Locator.writeUInt32LE(1, 16); // Total number of disks

  // 3. Standard End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  const sentinelCount = forceZip64 || countBig >= BigInt(UINT16_MAX);
  const sentinelCdSize = forceZip64 || cdSizeBig >= UINT32_MAX_BIG;
  const sentinelCdOffset = forceZip64 || cdOffsetBig >= UINT32_MAX_BIG;

  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4); // Number of this disk
  eocd.writeUInt16LE(0, 6); // Disk where central directory starts
  eocd.writeUInt16LE(sentinelCount ? UINT16_MAX : Number(countBig), 8);
  eocd.writeUInt16LE(sentinelCount ? UINT16_MAX : Number(countBig), 10);
  eocd.writeUInt32LE(sentinelCdSize ? UINT32_MAX : Number(cdSizeBig), 12);
  eocd.writeUInt32LE(sentinelCdOffset ? UINT32_MAX : Number(cdOffsetBig), 16);
  eocd.writeUInt16LE(0, 20); // Comment length

  return { zip64Eocd, zip64Locator, eocd };
}

/**
 * Create a streaming ZIP64 writer backed by a Node.js Writable stream.
 *
 * @param {import('stream').Writable} outputStream
 * @param {object} [options]
 * @param {boolean} [options.forceZip64=false] - Force ZIP64 sentinels in CDH/EOCD even for small archives.
 * @param {boolean} [options.endStream=true] - Call outputStream.end() during finalize().
 * @param {number} [options.highWaterMark=65536] - Chunk size for fs.createReadStream.
 * @param {(size: number) => Promise<void>} [options.truncateOutput] - Cuts the output file back to `size`
 *   bytes. The stream has to append. With it, a file that fails in the middle leaves nothing behind.
 * @param {bigint} [options.initialOffset=0n] - Bytes that are already in the output. For tests above 4 GB.
 */
function createZip64Writer(outputStream, options = {}) {
  if (!outputStream || typeof outputStream.write !== 'function') {
    throw new Error('createZip64Writer requires a writable output stream.');
  }

  const {
    forceZip64 = false,
    endStream = true,
    highWaterMark = STREAM_HIGH_WATER_MARK,
    truncateOutput = null,
    initialOffset = 0n,
  } = options;

  let bytesWritten = initialOffset;
  let totalUncompressedBytes = 0n;
  let totalCompressedBytes = 0n;
  let finalized = false;
  let busy = false;
  let streamError = null;
  let streamClosed = false;

  const entries = [];
  const seenNames = new Set();

  const onStreamError = (err) => {
    if (!streamError) {
      streamError = err || new Error('Output stream error.');
    }
  };
  const onStreamClose = () => {
    streamClosed = true;
  };
  outputStream.on('error', onStreamError);
  outputStream.on('close', onStreamClose);

  function assertWritable(signal) {
    checkAborted(signal);
    if (finalized) {
      throw new Error('ZIP writer has already been finalized.');
    }
    if (streamError) {
      throw streamError;
    }
    if (streamClosed || outputStream.destroyed) {
      throw new Error('ZIP output stream is closed.');
    }
  }

  function writeChunk(buffer, signal) {
    assertWritable(signal);
    if (!buffer || buffer.length === 0) {
      return Promise.resolve();
    }

    const canContinue = outputStream.write(buffer);
    bytesWritten += BigInt(buffer.length);
    if (canContinue) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const cleanup = () => {
        outputStream.removeListener('drain', onDrain);
        outputStream.removeListener('error', onErr);
        outputStream.removeListener('close', onClose);
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onErr = (err) => {
        cleanup();
        reject(err || new Error('ZIP output stream error during drain.'));
      };
      const onClose = () => {
        cleanup();
        reject(streamError || new Error('ZIP output stream closed before drain.'));
      };
      const onAbort = () => {
        cleanup();
        reject(createAbortError());
      };

      outputStream.once('drain', onDrain);
      outputStream.once('error', onErr);
      outputStream.once('close', onClose);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  function registerEntryName(rawEntryName) {
    const entryName = normalizeZipEntryName(rawEntryName);
    if (seenNames.has(entryName)) {
      throw new Error(`Duplicate ZIP entry name: ${entryName}`);
    }
    seenNames.add(entryName);
    return entryName;
  }

  async function addBuffer(rawEntryName, bufferOrString, opts = {}) {
    if (busy) {
      throw new Error('ZIP writer cannot add entries concurrently.');
    }
    const { compress, mtime, signal } = opts || {};
    assertWritable(signal);

    busy = true;
    try {
      const entryName = registerEntryName(rawEntryName);
      const nameBuf = Buffer.from(entryName, 'utf8');
      const dataBuf = Buffer.isBuffer(bufferOrString)
        ? bufferOrString
        : Buffer.from(String(bufferOrString ?? ''), 'utf8');
      const useDeflate = shouldCompressEntry(entryName, compress);
      const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
      const { dosTime, dosDate } = toDosDateTime(mtime);

      const localHeaderOffset = bytesWritten;
      const lfh = buildLocalFileHeader({ nameBuf, method, dosTime, dosDate });
      await writeChunk(lfh, signal);

      const crcVal = crc32(dataBuf);
      const sha256 = crypto.createHash('sha256').update(dataBuf).digest('hex');
      const payload = useDeflate ? zlib.deflateRawSync(dataBuf, { level: 6 }) : dataBuf;

      await writeChunk(payload, signal);

      const uncompressedSize = BigInt(dataBuf.length);
      const compressedSize = BigInt(payload.length);
      const desc = buildZip64DataDescriptor({
        crc32Value: crcVal,
        compressedSize,
        uncompressedSize,
      });
      await writeChunk(desc, signal);

      entries.push({
        entryName,
        nameBuf,
        method,
        dosTime,
        dosDate,
        crc32: crcVal,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
      totalUncompressedBytes += uncompressedSize;
      totalCompressedBytes += compressedSize;

      return {
        entryName,
        sizeBytes: Number(uncompressedSize),
        compressedSizeBytes: Number(compressedSize),
        crc32: crcVal,
        sha256,
      };
    } finally {
      busy = false;
    }
  }

  async function streamDeflateFile(readStream, { signal, onBytes }) {
    const deflater = zlib.createDeflateRaw({ level: 6 });
    let crc = 0xffffffff;
    const hash = crypto.createHash('sha256');
    let uncompressedSize = 0n;
    let compressedSize = 0n;

    const onAbort = () => {
      const abortErr = createAbortError();
      readStream.destroy(abortErr);
      deflater.destroy(abortErr);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        throw createAbortError();
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    // Consume compressed chunks concurrently so backpressure flows from
    // outputStream -> deflater -> readStream without buffering the file.
    let consumerError = null;
    const consumerPromise = (async () => {
      try {
        for await (const compressedChunk of deflater) {
          checkAborted(signal);
          compressedSize += BigInt(compressedChunk.length);
          try {
            await writeChunk(compressedChunk, signal);
          } catch (writeErr) {
            consumerError = writeErr;
            throw writeErr;
          }
        }
      } catch (err) {
        const rootErr = consumerError || err;
        consumerError = rootErr;
        readStream.destroy(rootErr);
        deflater.destroy(rootErr);
        throw rootErr;
      }
    })();
    // Prevent unhandledRejection if producer throws before consumer is awaited.
    consumerPromise.catch(() => {});

    try {
      for await (const chunk of readStream) {
        checkAborted(signal);
        crc = crc32Update(crc, chunk);
        hash.update(chunk);
        uncompressedSize += BigInt(chunk.length);
        if (typeof onBytes === 'function') {
          onBytes(chunk.length);
        }

        if (!deflater.write(chunk)) {
          await new Promise((resolve, reject) => {
            if (deflater.destroyed) {
              reject(consumerError || streamError || new Error('Deflater destroyed unexpectedly.'));
              return;
            }
            const cleanup = () => {
              deflater.removeListener('drain', onDrain);
              deflater.removeListener('error', onErr);
              deflater.removeListener('close', onClose);
            };
            const onDrain = () => { cleanup(); resolve(); };
            const onErr = (err) => { cleanup(); reject(err); };
            const onClose = () => { cleanup(); reject(consumerError || streamError || new Error('Deflater closed unexpectedly.')); };
            deflater.once('drain', onDrain);
            deflater.once('error', onErr);
            deflater.once('close', onClose);
          });
        }
      }
      deflater.end();
      await consumerPromise;
    } catch (err) {
      readStream.destroy();
      deflater.destroy();
      await consumerPromise.catch(() => {});
      // After a failed read, the consumer only sees that the deflater was closed.
      throw err?.syscall === 'read' ? err : (consumerError || streamError || err);
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    }

    return {
      crc32Value: (crc ^ 0xffffffff) >>> 0,
      sha256: hash.digest('hex'),
      uncompressedSize,
      compressedSize,
    };
  }

  async function streamStoreFile(readStream, { signal, onBytes }) {
    let crc = 0xffffffff;
    const hash = crypto.createHash('sha256');
    let uncompressedSize = 0n;

    const onAbort = () => {
      readStream.destroy(createAbortError());
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        throw createAbortError();
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      for await (const chunk of readStream) {
        checkAborted(signal);
        crc = crc32Update(crc, chunk);
        hash.update(chunk);
        uncompressedSize += BigInt(chunk.length);
        await writeChunk(chunk, signal);
        if (typeof onBytes === 'function') {
          onBytes(chunk.length);
        }
      }
    } catch (err) {
      readStream.destroy();
      throw err;
    } finally {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    }

    return {
      crc32Value: (crc ^ 0xffffffff) >>> 0,
      sha256: hash.digest('hex'),
      uncompressedSize,
      compressedSize: uncompressedSize,
    };
  }

  /** Takes the entry that began at `offset` out of the output again. */
  async function removeUnfinishedEntry(offset) {
    // Its last bytes may still be on their way to the file.
    await new Promise((resolve, reject) => {
      outputStream.write(Buffer.alloc(0), (err) => (err ? reject(err) : resolve()));
    });
    await truncateOutput(Number(offset));
    bytesWritten = offset;
  }

  /**
   * Returns null, with nothing written, when the file is gone. Once open it is read to its end, even if it is
   * deleted. A file that cannot be opened or read rejects with SOURCE_UNREADABLE. The archive is then as it was
   * before, and more entries can follow. Every other error, also one of the output, ends the archive.
   */
  async function addFile(rawEntryName, filePath, opts = {}) {
    if (busy) {
      throw new Error('ZIP writer cannot add entries concurrently.');
    }
    const { compress, onBytes, signal, mtime } = opts || {};
    assertWritable(signal);

    busy = true;
    let handle = null;
    try {
      const entryName = registerEntryName(rawEntryName);
      let stats;
      try {
        stats = await fs.promises.lstat(filePath);
        if (stats.isSymbolicLink() || !stats.isFile()) {
          throw createSourceError('not a regular file');
        }
        handle = await fs.promises.open(filePath, 'r');
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          seenNames.delete(entryName);
          return null;
        }
        seenNames.delete(entryName);
        throw toSourceReadError(error);
      }

      const nameBuf = Buffer.from(entryName, 'utf8');
      const useDeflate = shouldCompressEntry(entryName, compress);
      const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
      const { dosTime, dosDate } = toDosDateTime(mtime || stats.mtime);

      const localHeaderOffset = bytesWritten;
      const lfh = buildLocalFileHeader({ nameBuf, method, dosTime, dosDate });
      await writeChunk(lfh, signal);

      const readStream = handle.createReadStream({ highWaterMark });
      let result;
      try {
        result = useDeflate
          ? await streamDeflateFile(readStream, { signal, onBytes })
          : await streamStoreFile(readStream, { signal, onBytes });
      } catch (error) {
        if (error?.syscall !== 'read' || !truncateOutput) throw error;
        assertWritable(signal);
        await removeUnfinishedEntry(localHeaderOffset);
        seenNames.delete(entryName);
        throw toSourceReadError(error);
      }

      const desc = buildZip64DataDescriptor({
        crc32Value: result.crc32Value,
        compressedSize: result.compressedSize,
        uncompressedSize: result.uncompressedSize,
      });
      await writeChunk(desc, signal);

      entries.push({
        entryName,
        nameBuf,
        method,
        dosTime,
        dosDate,
        crc32: result.crc32Value,
        compressedSize: result.compressedSize,
        uncompressedSize: result.uncompressedSize,
        localHeaderOffset,
      });
      totalUncompressedBytes += result.uncompressedSize;
      totalCompressedBytes += result.compressedSize;

      return {
        entryName,
        sizeBytes: Number(result.uncompressedSize),
        compressedSizeBytes: Number(result.compressedSize),
        crc32: result.crc32Value,
        sha256: result.sha256,
      };
    } finally {
      await handle?.close().catch(() => {});
      busy = false;
    }
  }

  async function finalize(opts = {}) {
    if (busy) {
      throw new Error('ZIP writer cannot finalize while an entry is in progress.');
    }
    const { signal } = opts || {};
    assertWritable(signal);

    busy = true;
    try {
      const cdOffset = bytesWritten;
      for (const entry of entries) {
        const cdh = buildCentralDirectoryHeader(entry, { forceZip64 });
        await writeChunk(cdh, signal);
      }
      const cdSize = bytesWritten - cdOffset;
      const zip64EocdOffset = bytesWritten;

      const { zip64Eocd, zip64Locator, eocd } = buildZip64EocdBuffers({
        entryCount: entries.length,
        cdSize,
        cdOffset,
        zip64EocdOffset,
        forceZip64,
      });

      await writeChunk(zip64Eocd, signal);
      await writeChunk(zip64Locator, signal);
      await writeChunk(eocd, signal);

      finalized = true;

      if (endStream) {
        await new Promise((resolve, reject) => {
          let finished = false;
          const cleanup = () => {
            outputStream.removeListener('finish', onFinish);
            outputStream.removeListener('error', onErr);
            outputStream.removeListener('close', onClose);
            if (signal) {
              signal.removeEventListener('abort', onAbort);
            }
          };
          const onFinish = () => {
            finished = true;
            cleanup();
            resolve();
          };
          const onErr = (err) => {
            cleanup();
            reject(err || new Error('ZIP output stream failed to finish.'));
          };
          const onClose = () => {
            cleanup();
            if (!finished) {
              reject(streamError || new Error('ZIP output stream closed before finish.'));
            }
          };
          const onAbort = () => {
            cleanup();
            reject(createAbortError(
              signal && signal.reason instanceof Error ? signal.reason.message : 'ZIP export aborted',
            ));
          };
          if (signal && signal.aborted) {
            onAbort();
            return;
          }
          if (streamError) {
            onErr(streamError);
            return;
          }
          if (streamClosed || outputStream.destroyed) {
            onClose();
            return;
          }
          outputStream.once('finish', onFinish);
          outputStream.once('error', onErr);
          outputStream.once('close', onClose);
          if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
          }
          outputStream.end();
        });
      }

      return {
        entryCount: entries.length,
        totalUncompressedBytes: Number(totalUncompressedBytes),
        totalCompressedBytes: Number(totalCompressedBytes),
        archiveBytes: Number(bytesWritten),
      };
    } finally {
      busy = false;
      outputStream.removeListener('error', onStreamError);
      outputStream.removeListener('close', onStreamClose);
    }
  }

  return {
    addFile,
    addBuffer,
    finalize,
  };
}

module.exports = {
  SOURCE_UNREADABLE,
  toSourceReadError,
  createZip64Writer,
  crc32,
  crc32Update,
  normalizeZipEntryName,
  shouldCompressEntry,
  toDosDateTime,
  buildLocalFileHeader,
  buildZip64DataDescriptor,
  buildCentralDirectoryHeader,
  buildZip64EocdBuffers,
  METHOD_STORE,
  METHOD_DEFLATE,
  STORE_EXTENSIONS,
};
