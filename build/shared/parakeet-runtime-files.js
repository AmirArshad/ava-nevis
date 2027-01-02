'use strict';

// The files of a Parakeet runtime: where a package holds them, and the check against the pinned lock.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStoreBundledRuntimeMissingError } = require('./distribution-mode');
const { extractPythonExtensionAbiTag } = require('./python-abi-helpers');

const LIBRARY_NAME = /\.(?:dll|pyd|dylib|so)(?:\.\d+)*$/i;
const RUNTIME_METADATA = new Set(['install.json', 'device.json']);

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function posixRelative(root, filePath) {
  return path.relative(root, filePath).split(path.sep).join('/');
}

function isLibraryName(fileName) {
  return LIBRARY_NAME.test(String(fileName || ''));
}

const HASH_READ_BUFFER_MAX_BYTES = 4 * 1024 * 1024;
const HASH_STREAM_CHUNK_BYTES = 1024 * 1024;

function isStrictlyInsideRoot(candidateReal, realRoot) {
  if (!candidateReal || !realRoot) {
    return false;
  }
  const normalizedCandidate = process.platform === 'win32'
    ? path.resolve(candidateReal).toLowerCase()
    : path.resolve(candidateReal);
  const normalizedRoot = process.platform === 'win32'
    ? path.resolve(realRoot).toLowerCase()
    : path.resolve(realRoot);
  if (normalizedCandidate === normalizedRoot) {
    return false;
  }
  const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`;
  return normalizedCandidate.startsWith(prefix);
}

async function hashFileSha256Native(filePath, cancelSignal = null) {
  if (cancelSignal && cancelSignal.aborted) {
    throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
  }
  const fh = await fs.promises.open(filePath, fs.constants.O_RDONLY);
  try {
    if (cancelSignal && cancelSignal.aborted) {
      throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
    }
    const stat = await fh.stat();
    if (stat.size <= HASH_READ_BUFFER_MAX_BYTES) {
      const options = cancelSignal ? { signal: cancelSignal } : undefined;
      const data = await fh.readFile(options);
      if (cancelSignal && cancelSignal.aborted) {
        throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
      }
      return crypto.createHash('sha256').update(data).digest('hex');
    }
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(HASH_READ_BUFFER_MAX_BYTES);
    while (true) {
      if (cancelSignal && cancelSignal.aborted) {
        throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
      }
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) {
        break;
      }
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    if (cancelSignal && cancelSignal.aborted) {
      throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
    }
    return hash.digest('hex');
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) {
      throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
    }
    throw error;
  } finally {
    await fh.close();
  }
}

async function hashFileSha256(filePath, fsModule = fs, cancelSignal = null) {
  if (cancelSignal && cancelSignal.aborted) {
    throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
  }
  if (fsModule === fs) {
    return hashFileSha256Native(filePath, cancelSignal);
  }
  const readStream = fsModule.createReadStream
    ? fsModule.createReadStream(filePath)
    : fs.createReadStream(filePath);
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let settled = false;
    let abortError = null;
    const cleanupAbortListener = () => {
      if (cancelSignal && typeof cancelSignal.removeEventListener === 'function') {
        cancelSignal.removeEventListener('abort', onAbort);
      }
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanupAbortListener();
      callback(value);
    };
    const onAbort = () => {
      if (settled || abortError) return;
      abortError = fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
      cleanupAbortListener();
      if (readStream.closed) {
        finish(reject, abortError);
        return;
      }
      try {
        readStream.destroy();
      } catch (_error) {
        finish(reject, abortError);
      }
    };
    readStream.on('data', (chunk) => {
      if (!settled && !abortError) hash.update(chunk);
    });
    readStream.on('error', (error) => {
      if (abortError) {
        if (readStream.closed) finish(reject, abortError);
        return;
      }
      finish(reject, error);
    });
    // Setup can rename or remove the file or its parent as soon as hashing returns.
    readStream.once('close', () => {
      if (settled) return;
      if (abortError) {
        finish(reject, abortError);
        return;
      }
      if (!readStream.readableEnded) {
        finish(reject, new Error('Parakeet artifact stream closed before hashing completed.'));
        return;
      }
      finish(resolve, hash.digest('hex'));
    });
    if (cancelSignal && typeof cancelSignal.addEventListener === 'function') {
      cancelSignal.addEventListener('abort', onAbort, { once: true });
      if (cancelSignal.aborted) onAbort();
    }
  });
}

function walkRuntimeEntries(root, fsModule = fs) {
  if (!fsModule.existsSync(root)) {
    return [];
  }
  const entries = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    const children = fsModule.readdirSync(current, { withFileTypes: true });
    for (const entry of children) {
      const fullPath = path.join(current, entry.name);
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) {
        entries.push({ fullPath, kind: 'symlink' });
        continue;
      }
      if (entry.isDirectory()) {
        entries.push({ fullPath, kind: 'directory' });
        stack.push(fullPath);
        continue;
      }
      entries.push({ fullPath, kind: entry.isFile() ? 'file' : 'other' });
    }
  }
  return entries;
}

function allowedRuntimeDirectories(relativePaths) {
  const dirs = new Set(['']);
  for (const relativePath of relativePaths) {
    const parts = String(relativePath || '').split('/');
    parts.pop();
    let current = '';
    for (const part of parts) {
      if (!part) {
        continue;
      }
      current = current ? `${current}/${part}` : part;
      dirs.add(current);
    }
  }
  return dirs;
}

function expectedRuntimeFiles(lock) {
  const files = [];
  for (const wheel of lock.wheels || []) {
    for (const extracted of wheel.extractedFiles || []) {
      files.push({
        relativePath: String(extracted.path || '').replace(/\\/g, '/'),
        sha256: extracted.sha256,
        sizeBytes: extracted.sizeBytes,
      });
    }
  }
  return files;
}

function verifyRuntimeTree(runtimeDir, lock, fsModule = fs) {
  const expected = expectedRuntimeFiles(lock);
  const expectedByPath = new Map(expected.map((file) => [file.relativePath, file]));
  const allowedDirs = allowedRuntimeDirectories(expected.map((file) => file.relativePath));
  const seen = new Set();
  for (const entry of walkRuntimeEntries(runtimeDir, fsModule)) {
    const relativePath = posixRelative(runtimeDir, entry.fullPath);
    if (entry.kind === 'symlink' || entry.kind === 'other') {
      throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime contains an unexpected link or special file.');
    }
    if (entry.kind === 'directory') {
      if (!allowedDirs.has(relativePath)) {
        throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime contains a directory that is not in the pinned lock.');
      }
      continue;
    }
    if (RUNTIME_METADATA.has(relativePath)) {
      continue;
    }
    if (!expectedByPath.has(relativePath)) {
      throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime contains a file that is not in the pinned lock.');
    }
    const stat = fsModule.lstatSync ? fsModule.lstatSync(entry.fullPath) : fsModule.statSync(entry.fullPath);
    if (stat.isSymbolicLink && stat.isSymbolicLink()) {
      throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime contains an unexpected link or special file.');
    }
    const record = expectedByPath.get(relativePath);
    if (Number(record.sizeBytes) !== stat.size) {
      throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime file size does not match the pinned lock.');
    }
    seen.add(relativePath);
  }
  for (const record of expected) {
    if (!seen.has(record.relativePath)) {
      throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime is missing a pinned file.');
    }
  }
  return expected;
}

// HASH_READ_BUFFER_MAX_BYTES and HASH_STREAM_CHUNK_BYTES are declared above.

async function hashFileFast(filePath, sizeBytes, cancelSignal = null) {
  if (cancelSignal && cancelSignal.aborted) {
    throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
  }
  const expectedSize = Number(sizeBytes);
  if (!Number.isFinite(expectedSize) || expectedSize < 0) {
    throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime file size does not match the pinned lock.');
  }
  const openFlags = fs.constants.O_RDONLY
    | (fs.constants.O_NOFOLLOW || 0)
    | (fs.constants.O_NONBLOCK || 0);
  let fh;
  try {
    fh = await fs.promises.open(filePath, openFlags);
  } catch (error) {
    if (error && (error.code === 'ELOOP' || error.code === 'EISDIR' || error.code === 'ENXIO')) {
      throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime contains an unexpected link or special file.');
    }
    throw error;
  }
  try {
    const stat = await fh.stat();
    if (!stat.isFile()) {
      throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime contains an unexpected link or special file.');
    }
    if (stat.size !== expectedSize) {
      throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime file size does not match the pinned lock.');
    }
    if (stat.size <= HASH_READ_BUFFER_MAX_BYTES) {
      const options = cancelSignal ? { signal: cancelSignal } : undefined;
      const data = await fh.readFile(options);
      if (cancelSignal && cancelSignal.aborted) {
        throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
      }
      if (data.length !== stat.size) {
        throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime file size does not match the pinned lock.');
      }
      return crypto.createHash('sha256').update(data).digest('hex');
    }
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(HASH_STREAM_CHUNK_BYTES);
    let totalBytes = 0;
    while (true) {
      if (cancelSignal && cancelSignal.aborted) {
        throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
      }
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > expectedSize) {
        throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime file size does not match the pinned lock.');
      }
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    if (cancelSignal && cancelSignal.aborted) {
      throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
    }
    if (totalBytes !== expectedSize) {
      throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime file size does not match the pinned lock.');
    }
    return hash.digest('hex');
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) {
      throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
    }
    throw error;
  } finally {
    await fh.close();
  }
}

async function verifyRuntimeHashes(runtimeDir, lock, fsModule = fs, cancelSignal = null) {
  if (cancelSignal && cancelSignal.aborted) {
    throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
  }
  const expected = verifyRuntimeTree(runtimeDir, lock, fsModule);
  if (fsModule !== fs || expected.length <= 1) {
    for (const record of expected) {
      const filePath = path.join(runtimeDir, ...record.relativePath.split('/'));
      const actual = await hashFileSha256(filePath, fsModule, cancelSignal);
      if (actual !== record.sha256) {
        throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime file hash does not match the pinned lock.');
      }
    }
    return;
  }

  const concurrency = Math.max(
    4,
    Math.min(16, typeof os.availableParallelism === 'function' ? os.availableParallelism() : 4),
  );
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (cancelSignal && typeof cancelSignal.addEventListener === 'function') {
    cancelSignal.addEventListener('abort', onExternalAbort, { once: true });
    if (cancelSignal.aborted) {
      controller.abort();
    }
  }
  let nextIndex = 0;
  let firstError = null;
  const recordError = (error) => {
    if (!firstError) {
      firstError = error;
      controller.abort();
    }
  };

  try {
    const workers = Array.from({ length: Math.min(concurrency, expected.length) }, async () => {
      while (!firstError && !controller.signal.aborted) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= expected.length) {
          return;
        }
        const record = expected[index];
        const filePath = path.join(runtimeDir, ...record.relativePath.split('/'));
        try {
          const actual = await hashFileFast(filePath, Number(record.sizeBytes), controller.signal);
          if (actual !== record.sha256) {
            recordError(fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime file hash does not match the pinned lock.'));
            return;
          }
        } catch (error) {
          recordError(error);
          return;
        }
      }
    });

    await Promise.all(workers);
  } finally {
    if (cancelSignal && typeof cancelSignal.removeEventListener === 'function') {
      cancelSignal.removeEventListener('abort', onExternalAbort);
    }
  }
  if (cancelSignal && cancelSignal.aborted) {
    throw fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
  }
  if (firstError) {
    throw firstError;
  }
}

function getBundledParakeetRuntimeDir(resourcesPath = process.resourcesPath) {
  if (typeof resourcesPath !== 'string' || !resourcesPath.trim()) {
    return null;
  }
  return path.join(resourcesPath, 'runtimes', 'parakeet');
}

// Direct builds ship the base adapter's runtime (CPU ONNX on Windows/Linux,
// MLX on macOS) at runtimes/parakeet-base/<adapterId>/<lockDigest> (H-1).
const BUNDLED_BASE_RUNTIME_SEGMENTS = Object.freeze(['runtimes', 'parakeet-base']);
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function getBundledBaseParakeetRuntimeDir(resourcesPath, adapterId, lockDigest) {
  if (typeof resourcesPath !== 'string' || !resourcesPath.trim()) {
    return null;
  }
  const adapter = String(adapterId || '');
  const digest = String(lockDigest || '');
  if (!SAFE_SEGMENT.test(adapter) || !/^[a-f0-9]{64}$/.test(digest)) {
    return null;
  }
  return path.join(resourcesPath, ...BUNDLED_BASE_RUNTIME_SEGMENTS, adapter, digest);
}

function verifyBundledParakeetRuntimeDir(bundledDir, { expectedPythonAbi = null, fsModule = fs } = {}) {
  if (typeof bundledDir !== 'string' || !bundledDir.trim()) {
    throw createStoreBundledRuntimeMissingError('Bundled Parakeet runtime directory is missing.');
  }
  const lstatSync = fsModule.lstatSync ? fsModule.lstatSync.bind(fsModule) : fs.lstatSync.bind(fs);
  const realpathSync = fsModule.realpathSync ? fsModule.realpathSync.bind(fsModule) : fs.realpathSync.bind(fs);

  let rootStat;
  try {
    rootStat = lstatSync(bundledDir);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      throw createStoreBundledRuntimeMissingError('Bundled Parakeet runtime directory is missing.');
    }
    throw fail('PARAKEET_RUNTIME_INVALID', 'Bundled Parakeet runtime directory could not be inspected.');
  }

  if (
    !rootStat
    || (typeof rootStat.isSymbolicLink === 'function' && rootStat.isSymbolicLink())
    || (typeof rootStat.isDirectory === 'function' && !rootStat.isDirectory())
  ) {
    throw createStoreBundledRuntimeMissingError('Bundled Parakeet runtime directory is missing or not a directory.');
  }

  let realRoot;
  try {
    realRoot = realpathSync(bundledDir);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      throw createStoreBundledRuntimeMissingError('Bundled Parakeet runtime directory is missing.');
    }
    throw fail('PARAKEET_RUNTIME_INVALID', 'Bundled Parakeet runtime directory could not be resolved.');
  }

  const readdirSync = fsModule.readdirSync ? fsModule.readdirSync.bind(fsModule) : fs.readdirSync.bind(fs);
  const expectedAbi = expectedPythonAbi ? String(expectedPythonAbi).toLowerCase() : null;
  const foundAbis = new Set();
  const useNativeFastPath = fsModule === fs;
  const requirePerDirRealpath = !useNativeFastPath || process.platform === 'win32' || rootStat.dev == null;
  let fileCount = 0;

  const checkAbiName = (fileName) => {
    if (!expectedAbi) return;
    const lower = fileName.toLowerCase();
    if (!lower.endsWith('.so') && !lower.endsWith('.pyd')) return;
    const abiTag = extractPythonExtensionAbiTag(fileName);
    if (abiTag && abiTag.toLowerCase() !== expectedAbi) {
      foundAbis.add(abiTag.toLowerCase());
    }
  };

  const stack = [bundledDir];
  while (stack.length > 0) {
    const currentDir = stack.pop();
    let children;
    try {
      children = readdirSync(currentDir, { withFileTypes: true });
    } catch (_error) {
      throw fail('PARAKEET_RUNTIME_INVALID', 'Bundled Parakeet runtime directory could not be inspected.');
    }
    for (const entry of children) {
      const name = String((entry && entry.name) || '');
      if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
        throw fail('PARAKEET_RUNTIME_INVALID', 'Bundled Parakeet runtime contains an unexpected entry name.');
      }
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) {
        throw fail('PARAKEET_RUNTIME_INVALID', 'Bundled Parakeet runtime contains an unexpected link or special file.');
      }
      const fullPath = path.join(currentDir, name);
      const direntIsDir = typeof entry.isDirectory === 'function' && entry.isDirectory();
      const direntIsFile = typeof entry.isFile === 'function' && entry.isFile();

      if (useNativeFastPath && direntIsFile && !direntIsDir) {
        // Every ancestor directory from bundledDir down is verified non-symlink
        // and contained within realRoot, and dirent confirms a plain file.
        fileCount += 1;
        checkAbiName(name);
        continue;
      }

      let stat;
      try {
        stat = lstatSync(fullPath);
      } catch (_error) {
        throw fail('PARAKEET_RUNTIME_INVALID', 'Bundled Parakeet runtime entry could not be inspected.');
      }
      const statIsSymlink = typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink();
      const statIsDir = typeof stat.isDirectory === 'function' && stat.isDirectory();
      const statIsFile = typeof stat.isFile === 'function' && stat.isFile();
      if (
        statIsSymlink
        || (direntIsDir && !statIsDir)
        || (direntIsFile && !statIsFile)
        || (!statIsDir && !statIsFile)
      ) {
        throw fail('PARAKEET_RUNTIME_INVALID', 'Bundled Parakeet runtime contains an unexpected link or special file.');
      }

      if (statIsDir) {
        if (requirePerDirRealpath) {
          let entryReal;
          try {
            entryReal = realpathSync(fullPath);
          } catch (_error) {
            throw fail('PARAKEET_RUNTIME_INVALID', 'Bundled Parakeet runtime entry could not be resolved.');
          }
          if (!isStrictlyInsideRoot(entryReal, realRoot)) {
            throw fail('PARAKEET_RUNTIME_INVALID', 'Bundled Parakeet runtime entry resolves outside the runtime directory.');
          }
        } else if (stat.dev !== rootStat.dev) {
          throw fail('PARAKEET_RUNTIME_INVALID', 'Bundled Parakeet runtime entry resolves outside the runtime directory.');
        }
        stack.push(fullPath);
        continue;
      }

      if (!useNativeFastPath) {
        let entryReal;
        try {
          entryReal = realpathSync(fullPath);
        } catch (_error) {
          throw fail('PARAKEET_RUNTIME_INVALID', 'Bundled Parakeet runtime entry could not be resolved.');
        }
        if (!isStrictlyInsideRoot(entryReal, realRoot)) {
          throw fail('PARAKEET_RUNTIME_INVALID', 'Bundled Parakeet runtime entry resolves outside the runtime directory.');
        }
      }
      fileCount += 1;
      checkAbiName(name);
    }
  }

  if (fileCount === 0) {
    throw createStoreBundledRuntimeMissingError('Bundled Parakeet runtime directory is empty.');
  }

  if (expectedAbi && foundAbis.size > 0) {
    const sortedAbis = [...foundAbis].sort();
    const error = fail(
      'PARAKEET_RUNTIME_INVALID',
      `Bundled Parakeet runtime contains incompatible Python ABI extensions (${sortedAbis.join(', ')} instead of ${expectedAbi}).`,
    );
    error.abiMismatch = true;
    error.expectedPythonAbi = expectedAbi;
    error.foundPythonAbis = sortedAbis;
    throw error;
  }

  return { ok: true, runtimeDir: realRoot, fileCount };
}

module.exports = {
  BUNDLED_BASE_RUNTIME_SEGMENTS,
  expectedRuntimeFiles,
  fail,
  getBundledBaseParakeetRuntimeDir,
  getBundledParakeetRuntimeDir,
  hashFileSha256,
  isLibraryName,
  verifyBundledParakeetRuntimeDir,
  verifyRuntimeHashes,
  verifyRuntimeTree,
};
