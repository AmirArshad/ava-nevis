#!/usr/bin/env node
'use strict';

/**
 * Verify the bundled direct-build Parakeet base runtime at
 * `<resourcesRoot>/runtimes/parakeet-base/<adapterId>/<lockDigest>` against its
 * pinned lockfile (H-1 / H-8).
 *
 * Used by:
 *   - scripts/verify-macos-packaged-app.sh  (--platform darwin --arch arm64)
 *   - scripts/verify-windows-installer.ps1  (--platform win32 --arch x64)
 *
 * Checks:
 *   1. runtimes/parakeet-base/<adapterId>/<lockDigest> exists with no symlinks.
 *   2. Exactly one adapter directory and one digest directory matching the lock.
 *   3. Exact file tree matches the lock without its test suites (no missing/extra files or dirs, no symlinks).
 *   4. Every regular file matches pinned sizeBytes and SHA-256 (on signed macOS
 *      bundles, Mach-O binaries rewritten by codesign are verified as non-empty
 *      regular non-symlink files with a valid signature while all non-Mach-O files are
 *      full-hashed). The signature covers the bytes, so a cut-off library fails.
 */

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { lockOfBundledRuntime } = require('../build/parakeet-base-trim');
const catalog = require('../build/shared/transcription-engine-catalog');
const {
  BUNDLED_BASE_RUNTIME_SEGMENTS,
  expectedRuntimeFiles,
} = require('../build/shared/parakeet-runtime-files');

const MACHO_32_MAGICS = new Set([0xfeedface, 0xcefaedfe]);
const MACHO_64_MAGICS = new Set([0xfeedfacf, 0xcffaedfe]);
const MACHO_FAT_BE_MAGIC = 0xcafebabe;
const MACHO_FAT_LE_MAGIC = 0xbebafeca;
const MACHO_EXEMPT_PATH_RE = /\.(?:so|dylib)(?:\.\d+)*$/i;

function isMachOExemptPath(relativePath) {
  return MACHO_EXEMPT_PATH_RE.test(String(relativePath || ''));
}

function fail(message) {
  const error = new Error(message);
  error.code = 'PARAKEET_BASE_VERIFY_FAILED';
  throw error;
}

function isRealDirectory(targetPath, fsModule = fs) {
  try {
    const stat = fsModule.lstatSync(targetPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function sha256FileSync(filePath, fsModule = fs) {
  const hash = crypto.createHash('sha256');
  hash.update(fsModule.readFileSync(filePath));
  return hash.digest('hex');
}

function isMachOFile(filePath, fsModule = fs) {
  let fd;
  try {
    const stat = fsModule.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    fd = fsModule.openSync(filePath, 'r');
    const header = Buffer.alloc(32);
    const bytesRead = fsModule.readSync(fd, header, 0, 32, 0);
    if (bytesRead < 8) return false;
    const magicBE = header.readUInt32BE(0);
    const magicLE = header.readUInt32LE(0);
    if (MACHO_64_MAGICS.has(magicBE) || MACHO_64_MAGICS.has(magicLE)) {
      return bytesRead >= 32 && stat.size >= 32;
    }
    if (MACHO_32_MAGICS.has(magicBE) || MACHO_32_MAGICS.has(magicLE)) {
      return bytesRead >= 28 && stat.size >= 28;
    }
    if (magicBE === MACHO_FAT_BE_MAGIC) {
      const nfatArch = header.readUInt32BE(4);
      return nfatArch >= 1 && nfatArch <= 16 && stat.size >= 8 + (nfatArch * 20);
    }
    if (magicBE === MACHO_FAT_LE_MAGIC) {
      const nfatArch = header.readUInt32LE(4);
      return nfatArch >= 1 && nfatArch <= 16 && stat.size >= 8 + (nfatArch * 20);
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fsModule.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** Null when macOS accepts the signature of the file, otherwise what codesign says. */
function codesignProblem(filePath) {
  const result = spawnSync('/usr/bin/codesign', ['--verify', '--strict', filePath], { encoding: 'utf8' });
  return result.status === 0 ? null : String(result.stderr || result.error || 'codesign failed').trim();
}

function allowedRuntimeDirectories(relativePaths) {
  const dirs = new Set(['']);
  for (const relativePath of relativePaths) {
    const parts = String(relativePath || '').split('/');
    parts.pop();
    let current = '';
    for (const part of parts) {
      if (!part) continue;
      current = current ? `${current}/${part}` : part;
      dirs.add(current);
    }
  }
  return dirs;
}

function walkEntries(root, fsModule = fs) {
  const entries = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fsModule.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      const stat = fsModule.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        entries.push({ fullPath, kind: 'symlink', stat });
        continue;
      }
      if (stat.isDirectory()) {
        entries.push({ fullPath, kind: 'directory', stat });
        stack.push(fullPath);
        continue;
      }
      entries.push({ fullPath, kind: stat.isFile() ? 'file' : 'other', stat });
    }
  }
  return entries;
}

function assertParakeetBaseRuntime(resourcesRoot, {
  platform = process.platform,
  arch = process.arch,
  adapterId = null,
  lock = null,
  allowSignedMachO = platform === 'darwin',
  fsModule = fs,
  // Only macOS can check a signature; elsewhere the header is all there is to look at.
  signatureProblem = process.platform === 'darwin' ? codesignProblem : () => null,
} = {}) {
  if (!resourcesRoot || !isRealDirectory(resourcesRoot, fsModule)) {
    fail(`Resources root is missing or a symlink: ${resourcesRoot}`);
  }
  const resolvedAdapterId = adapterId || catalog.getBaseAdapterId({ platform, arch });
  if (!resolvedAdapterId) {
    fail(`No Parakeet base adapter is defined for ${platform}/${arch}.`);
  }
  const resolvedLock = lock || catalog.loadLock(resolvedAdapterId);
  if (!resolvedLock || !/^[a-f0-9]{64}$/.test(String(resolvedLock.lockDigest || ''))) {
    fail(`Parakeet base lock for ${resolvedAdapterId} has no valid lockDigest.`);
  }

  let root = resourcesRoot;
  for (const segment of BUNDLED_BASE_RUNTIME_SEGMENTS) {
    root = path.join(root, segment);
    if (!isRealDirectory(root, fsModule)) {
      fail(`Package is missing the bundled Parakeet base runtime (or it is a symlink): ${root}`);
    }
  }

  const adapters = fsModule.readdirSync(root);
  if (adapters.length !== 1 || adapters[0] !== resolvedAdapterId) {
    fail(`Package must bundle only the ${resolvedAdapterId} Parakeet base runtime; found: ${adapters.join(', ') || '(none)'}`);
  }
  const adapterDir = path.join(root, resolvedAdapterId);
  if (!isRealDirectory(adapterDir, fsModule)) {
    fail(`Bundled Parakeet base adapter directory is missing or a symlink: ${adapterDir}`);
  }

  const digests = fsModule.readdirSync(adapterDir);
  if (digests.length !== 1 || digests[0] !== resolvedLock.lockDigest) {
    fail(`Bundled Parakeet base runtime must be exactly ${resolvedAdapterId}/${resolvedLock.lockDigest}; found: ${digests.join(', ') || '(none)'}`);
  }
  const runtimeDir = path.join(adapterDir, resolvedLock.lockDigest);
  if (!isRealDirectory(runtimeDir, fsModule)) {
    fail(`Bundled Parakeet base runtime directory is missing or a symlink: ${runtimeDir}`);
  }

  const expected = expectedRuntimeFiles(lockOfBundledRuntime({ ...resolvedLock, wheels: resolvedLock.wheels || [] }));
  if (!Array.isArray(expected) || expected.length === 0) {
    fail(`Parakeet base lock for ${resolvedAdapterId} pins no files.`);
  }
  const expectedByPath = new Map(expected.map((item) => [item.relativePath, item]));
  const allowedDirs = allowedRuntimeDirectories(expected.map((item) => item.relativePath));
  const seen = new Set();
  let signedMachOCount = 0;
  let hashedFileCount = 0;

  for (const entry of walkEntries(runtimeDir, fsModule)) {
    const relativePath = path.relative(runtimeDir, entry.fullPath).split(path.sep).join('/');
    if (entry.kind === 'symlink' || entry.kind === 'other') {
      fail(`Bundled Parakeet base runtime contains an unexpected link or special file: ${relativePath}`);
    }
    if (entry.kind === 'directory') {
      if (!allowedDirs.has(relativePath)) {
        fail(`Bundled Parakeet base runtime contains an unexpected directory: ${relativePath}`);
      }
      continue;
    }
    if (!expectedByPath.has(relativePath)) {
      fail(`Bundled Parakeet base runtime contains an unexpected file: ${relativePath}`);
    }
    const record = expectedByPath.get(relativePath);
    const machOSignedExempt = Boolean(
      allowSignedMachO
      && isMachOExemptPath(record.relativePath)
      && isMachOFile(entry.fullPath, fsModule),
    );
    if (machOSignedExempt) {
      if (!Number.isFinite(entry.stat.size) || entry.stat.size <= 0) {
        fail(`Bundled Parakeet base Mach-O file is empty: ${relativePath}`);
      }
      const problem = signatureProblem(entry.fullPath);
      if (problem) {
        fail(`Bundled Parakeet base library has no valid signature: ${relativePath}: ${problem}`);
      }
      signedMachOCount += 1;
    } else {
      if (Number.isFinite(record.sizeBytes) && entry.stat.size !== record.sizeBytes) {
        fail(`Bundled Parakeet base runtime file size does not match lock: ${relativePath} (expected ${record.sizeBytes}, got ${entry.stat.size})`);
      }
      const actualHash = sha256FileSync(entry.fullPath, fsModule);
      if (actualHash !== record.sha256) {
        fail(`Bundled Parakeet base runtime file SHA-256 does not match lock: ${relativePath}`);
      }
      hashedFileCount += 1;
    }
    seen.add(relativePath);
  }

  for (const record of expected) {
    if (!seen.has(record.relativePath)) {
      fail(`Bundled Parakeet base runtime is missing a pinned file: ${record.relativePath}`);
    }
  }

  return {
    adapterId: resolvedAdapterId,
    lockDigest: resolvedLock.lockDigest,
    runtimeDir,
    fileCount: expected.length,
    hashedFileCount,
    signedMachOCount,
  };
}

function parseCliArgs(argv) {
  const args = { platform: process.platform, arch: process.arch, resources: '', strictMachO: false };
  const readValue = (flag, index) => {
    const next = argv[index + 1];
    if (typeof next !== 'string' || !next || next.startsWith('--')) {
      fail(`Missing value for CLI option: ${flag}`);
    }
    return next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--platform') {
      args.platform = readValue(token, i);
      i += 1;
    } else if (token === '--arch') {
      args.arch = readValue(token, i);
      i += 1;
    } else if (token === '--resources') {
      args.resources = readValue(token, i);
      i += 1;
    } else if (token === '--strict-macho') {
      args.strictMachO = true;
    } else {
      fail(`Unknown CLI argument: ${token}`);
    }
  }
  return args;
}

if (require.main === module) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    if (!cli.resources) {
      fail('Usage: node scripts/verify-parakeet-base-runtime.js --platform <win32|darwin|linux> --arch <x64|arm64> --resources <resourcesDir>');
    }
    const result = assertParakeetBaseRuntime(path.resolve(cli.resources), {
      platform: cli.platform,
      arch: cli.arch,
      allowSignedMachO: cli.platform === 'darwin' && !cli.strictMachO,
    });
    console.log(
      `Bundled Parakeet base runtime verified: ${result.adapterId}/${result.lockDigest} `
      + `(${result.fileCount} files, ${result.hashedFileCount} full-hashed`
      + `${result.signedMachOCount > 0 ? `, ${result.signedMachOCount} signed Mach-O` : ''})`,
    );
  } catch (error) {
    console.error(`ERROR: ${error && error.message ? error.message : error}`);
    process.exit(1);
  }
}

module.exports = {
  assertParakeetBaseRuntime,
  isMachOExemptPath,
  isMachOFile,
  parseCliArgs,
};
