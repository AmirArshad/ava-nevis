'use strict';

// H-1: direct installers ship the base Parakeet adapter's runtime (CPU ONNX on
// Windows/Linux, MLX on macOS) so a first run downloads only model and VAD
// weights. The tree is built from the same hash-pinned lock that explicit
// in-app setup uses, at runtimes/parakeet-base/<adapterId>/<lockDigest>.
// Store (MSIX) builds bundle their own runtime under runtimes/parakeet instead.

const fs = require('fs');
const os = require('os');
const path = require('path');
const AdmZip = require('adm-zip');

const catalog = require('./shared/transcription-engine-catalog');
const {
  BUNDLED_BASE_RUNTIME_SEGMENTS,
  getBundledBaseParakeetRuntimeDir,
  verifyRuntimeHashes,
  verifyRuntimeTree,
} = require('./shared/parakeet-runtime-files');
const { validateZipEntries } = require('./shared/ai-addon-archive-helpers');
const { lockOfBundledRuntime, trimParakeetBaseRuntime } = require('./parakeet-base-trim');

const NATIVE_LIB_RE = /\.(?:dylib|so)(?:\.\d+)*$/i;

function parakeetBaseRuntimeRoot(buildDir) {
  return path.join(buildDir, ...BUNDLED_BASE_RUNTIME_SEGMENTS);
}

function resolveBuildBaseAdapter({ platform = process.platform, arch = process.arch } = {}) {
  const adapterId = catalog.getBaseAdapterId({ platform, arch });
  if (!adapterId) {
    throw new Error(`No base Parakeet adapter is defined for ${platform} ${arch}.`);
  }
  return adapterId;
}

function isRealDirectory(targetPath) {
  try {
    const stat = fs.lstatSync(targetPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch (_error) {
    return false;
  }
}

function hasSafePosixPermissions(rootDir) {
  if (process.platform === 'win32') {
    return true;
  }
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      return false;
    }
    if ((stat.mode & 0o022) !== 0) {
      return false;
    }
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(current)) {
        stack.push(path.join(current, entry));
      }
    } else if (stat.isFile() && NATIVE_LIB_RE.test(path.basename(current)) && (stat.mode & 0o100) === 0) {
      return false;
    }
  }
  return true;
}

function normalizePosixTreePermissions(rootDir, executableRelPaths) {
  if (process.platform === 'win32') {
    return;
  }
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink in staged Parakeet base runtime: ${current}`);
    }
    if (stat.isDirectory()) {
      fs.chmodSync(current, 0o755);
      for (const entry of fs.readdirSync(current)) {
        stack.push(path.join(current, entry));
      }
    } else if (stat.isFile()) {
      const rel = path.relative(rootDir, current).split(path.sep).join('/');
      const shouldExec = executableRelPaths.has(rel) || NATIVE_LIB_RE.test(path.basename(current));
      fs.chmodSync(current, shouldExec ? 0o755 : 0o644);
    }
  }
}

async function treeMatchesLock(dir, lock) {
  if (!isRealDirectory(dir)) {
    return false;
  }
  try {
    await verifyRuntimeHashes(dir, lock, fs);
    if (!hasSafePosixPermissions(dir)) {
      return false;
    }
    return true;
  } catch (_error) {
    return false;
  }
}

function extractWheel(wheelPath, destination, executableRelPaths) {
  const zip = new AdmZip(wheelPath);
  // Same refusals as the in-app extractor: no symlinks, absolute paths or
  // parent segments. The lock check below then rejects any extra file.
  validateZipEntries(zip, destination);
  if (executableRelPaths) {
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) {
        continue;
      }
      const unixMode = (entry.header && typeof entry.header.attr === 'number')
        ? ((entry.header.attr >>> 16) & 0o7777)
        : 0;
      if ((unixMode & 0o100) !== 0) {
        const normalized = String(entry.entryName || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (normalized) {
          executableRelPaths.add(normalized);
        }
      }
    }
  }
  zip.extractAllTo(destination, true);
}

/**
 * Stage (or confirm) the base adapter runtime for this build host. Idempotent:
 * an existing tree that matches every shipped path, size, SHA-256 and safe
 * POSIX mode is kept; anything else under runtimes/parakeet-base is replaced
 * atomically only after the new tree is verified. Wheel downloads use the
 * caller's hash-verifying downloader.
 */
async function stageParakeetBaseRuntime({
  buildDir,
  platform = process.platform,
  arch = process.arch,
  downloadFile,
  lock = null,
  adapterId = null,
  log = console.log,
} = {}) {
  if (!buildDir) {
    throw new Error('stageParakeetBaseRuntime requires buildDir.');
  }
  if (typeof downloadFile !== 'function') {
    throw new Error('stageParakeetBaseRuntime requires a hash-verifying downloadFile.');
  }
  const resolvedAdapterId = adapterId || resolveBuildBaseAdapter({ platform, arch });
  const resolvedLock = lock || catalog.loadLock(resolvedAdapterId);
  const wheels = Array.isArray(resolvedLock && resolvedLock.wheels) ? resolvedLock.wheels : [];
  const bundledLock = lockOfBundledRuntime({ ...resolvedLock, wheels });
  const expectedFiles = bundledLock.wheels.reduce((count, wheel) => count + wheel.extractedFiles.length, 0);
  if (wheels.length === 0 || expectedFiles === 0) {
    throw new Error(`Parakeet base runtime lock for ${resolvedAdapterId} has no pinned wheel files.`);
  }
  const root = parakeetBaseRuntimeRoot(buildDir);
  const target = getBundledBaseParakeetRuntimeDir(buildDir, resolvedAdapterId, resolvedLock.lockDigest);
  if (!target) {
    throw new Error(`Invalid Parakeet base runtime adapterId or lockDigest: ${resolvedAdapterId}`);
  }

  const adapterDir = path.join(root, resolvedAdapterId);
  const onlyTarget = isRealDirectory(root)
    && fs.readdirSync(root).length === 1
    && isRealDirectory(adapterDir)
    && fs.readdirSync(adapterDir).length === 1
    && isRealDirectory(target);
  if (onlyTarget && await treeMatchesLock(target, bundledLock)) {
    log(`✓ Parakeet base runtime already prepared (${resolvedAdapterId}, ${expectedFiles} files)`);
    return { adapterId: resolvedAdapterId, lockDigest: resolvedLock.lockDigest, dir: target, reused: true, fileCount: expectedFiles };
  }

  log(`Preparing Parakeet base runtime (${resolvedAdapterId}, ${wheels.length} pinned wheels)...`);
  fs.mkdirSync(buildDir, { recursive: true });
  const staging = fs.mkdtempSync(path.join(buildDir, '.parakeet-base-staging-'));
  const wheelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-parakeet-wheels-'));
  try {
    const runtimeStage = path.join(staging, 'runtime');
    fs.mkdirSync(runtimeStage, { mode: 0o755 });
    const executableRelPaths = new Set();
    for (const wheel of wheels) {
      const wheelPath = path.join(wheelDir, path.basename(wheel.fileName));
      await downloadFile({
        url: wheel.url,
        sha256: wheel.sha256,
        sizeBytes: wheel.sizeBytes,
        label: `Parakeet wheel ${wheel.fileName}`,
        archiveFileName: wheel.fileName,
      }, wheelPath);
      extractWheel(wheelPath, runtimeStage, executableRelPaths);
      fs.rmSync(wheelPath, { force: true });
    }
    normalizePosixTreePermissions(runtimeStage, executableRelPaths);
    await verifyRuntimeHashes(runtimeStage, resolvedLock, fs);
    trimParakeetBaseRuntime(runtimeStage);
    verifyRuntimeTree(runtimeStage, bundledLock, fs);
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
    fs.renameSync(runtimeStage, target);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    fs.rmSync(wheelDir, { recursive: true, force: true });
  }
  log(`✓ Parakeet base runtime prepared (${expectedFiles} files verified against the lock)`);
  return { adapterId: resolvedAdapterId, lockDigest: resolvedLock.lockDigest, dir: target, reused: false, fileCount: expectedFiles };
}

module.exports = {
  parakeetBaseRuntimeRoot,
  resolveBuildBaseAdapter,
  stageParakeetBaseRuntime,
};
