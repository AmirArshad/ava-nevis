'use strict';

// The pinned model files of TinyASR come as gzip. A damaged model can still load and then writes wrong text,
// so each file is checked as it was downloaded, unpacked, and checked again.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { createGunzip } = require('node:zlib');

const LOCK = require('../../build/tinyasr/tinyasr-models.lock.json');

/** The model that has the language, by the codes the model files use, or null. */
function findModel(language) {
  return LOCK.models.find((model) => model.languages.includes(language)) || null;
}

function damaged(what) {
  return Object.assign(new Error(`The TinyASR model file is damaged: ${what}`), { code: 'TINYASR_MODEL_DAMAGED' });
}

/** Lets the bytes through while they can still be the pinned ones, and fails at the end when they are not. */
function checkBytes({ sizeBytes, sha256 }, name) {
  return async function* check(source) {
    const hash = crypto.createHash('sha256');
    let size = 0;
    for await (const chunk of source) {
      size += chunk.length;
      if (size > sizeBytes) throw damaged(`${name} has more than ${sizeBytes} bytes`);
      hash.update(chunk);
      yield chunk;
    }
    if (size !== sizeBytes) throw damaged(`${name} has ${size} bytes instead of ${sizeBytes}`);
    if (hash.digest('hex') !== sha256) throw damaged(`the SHA-256 of ${name} is not the pinned one`);
  };
}

/** Throws unless the file has exactly the pinned bytes. */
async function verifyFile(filePath, pin, { signal } = {}) {
  await pipeline(fs.createReadStream(filePath), checkBytes(pin, path.basename(filePath)), async (source) => {
    for await (const _chunk of source); // Only the check counts.
  }, { signal });
}

/**
 * Unpacks a downloaded file to `destination`, which appears only when it has the pinned bytes.
 * `file` is an entry of the lock: `{ path, sizeBytes, sha256, packed: { sizeBytes, sha256 } }`.
 */
async function unpackModelFile(packedPath, destination, file, { signal } = {}) {
  await verifyFile(packedPath, file.packed, { signal });
  const partial = `${destination}.${crypto.randomUUID()}.partial`;
  const output = fs.createWriteStream(partial, { flags: 'wx', flush: true });
  try {
    await pipeline(
      fs.createReadStream(packedPath),
      createGunzip(),
      checkBytes(file, file.path),
      output,
      { signal },
    );
    await fs.promises.rename(partial, destination);
  } catch (error) {
    // The archive can fail while the file is still being opened, and it would appear after the removal.
    if (!output.closed) await new Promise((resolve) => { output.once('close', resolve); output.destroy(); });
    await fs.promises.rm(partial, { force: true });
    if (/^Z_/.test(error.code)) throw damaged(error.message);
    throw error;
  }
}

module.exports = { LOCK, findModel, unpackModelFile, verifyFile };
