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

const catalog = require('../src/main/transcription-engine-catalog');
const {
  BUNDLED_BASE_RUNTIME_SEGMENTS,
  verifyRuntimeHashes,
  verifyRuntimeTree,
} = require('../src/main/parakeet-runtime');
const { validateZipEntries } = require('../src/ai-addon-archive-helpers');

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

async function treeMatchesLock(dir, lock) {
  if (!fs.existsSync(dir)) {
    return false;
  }
  try {
    verifyRuntimeTree(dir, lock, fs);
    await verifyRuntimeHashes(dir, lock, fs);
    return true;
  } catch (_error) {
    return false;
  }
}

function extractWheel(wheelPath, destination) {
  const zip = new AdmZip(wheelPath);
  // Same refusals as the in-app extractor: no symlinks, absolute paths or
  // parent segments. The lock check below then rejects any extra file.
  validateZipEntries(zip, destination);
  zip.extractAllTo(destination, true);
}

/**
 * Stage (or confirm) the base adapter runtime for this build host. Idempotent:
 * an existing tree that matches every pinned path, size and SHA-256 is kept;
 * anything else under runtimes/parakeet-base is replaced. Wheel downloads use
 * the caller's hash-verifying downloader.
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
  const root = parakeetBaseRuntimeRoot(buildDir);
  const target = path.join(root, resolvedAdapterId, resolvedLock.lockDigest);
  const expectedFiles = (resolvedLock.wheels || []).reduce(
    (count, wheel) => count + (wheel.extractedFiles || []).length,
    0,
  );

  const onlyTarget = fs.existsSync(root)
    && fs.readdirSync(root).length === 1
    && fs.existsSync(path.join(root, resolvedAdapterId))
    && fs.readdirSync(path.join(root, resolvedAdapterId)).length === 1;
  if (onlyTarget && await treeMatchesLock(target, resolvedLock)) {
    log(`✓ Parakeet base runtime already prepared (${resolvedAdapterId}, ${expectedFiles} files)`);
    return { adapterId: resolvedAdapterId, lockDigest: resolvedLock.lockDigest, dir: target, reused: true, fileCount: expectedFiles };
  }

  log(`Preparing Parakeet base runtime (${resolvedAdapterId}, ${(resolvedLock.wheels || []).length} pinned wheels)...`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const staging = fs.mkdtempSync(path.join(path.dirname(target), '.staging-'));
  const wheelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-parakeet-wheels-'));
  try {
    const runtimeStage = path.join(staging, 'runtime');
    fs.mkdirSync(runtimeStage);
    for (const wheel of resolvedLock.wheels || []) {
      const wheelPath = path.join(wheelDir, path.basename(wheel.fileName));
      await downloadFile({
        url: wheel.url,
        sha256: wheel.sha256,
        sizeBytes: wheel.sizeBytes,
        label: `Parakeet wheel ${wheel.fileName}`,
        archiveFileName: wheel.fileName,
      }, wheelPath);
      extractWheel(wheelPath, runtimeStage);
      fs.rmSync(wheelPath, { force: true });
    }
    verifyRuntimeTree(runtimeStage, resolvedLock, fs);
    await verifyRuntimeHashes(runtimeStage, resolvedLock, fs);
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
