'use strict';

const crypto = require('crypto');
const path = require('path');
const catalog = require('./windows-cuda.lock.json');
const { hashFileSha256 } = require('../main/parakeet-runtime');
const { writeFileAtomicSync } = require('../ai-addon/manifest-store');
const { SUPPORTED_PYTHON_ABI_TAG, extractPythonExtensionAbiTag, buildPythonAbiMismatchMessage } = require('./python-abi-helpers');

const generationPattern = /^windows-cuda12-cp\d+-v\d+-[\da-f-]{36}$/;

/**
 * Merge `overrides` onto `baseEnv` case-insensitively so mixed-case Windows
 * aliases (such as `Path` or `PythonHome`) cannot leak past uppercase overrides.
 */
function mergeCaseInsensitiveEnv(baseEnv = {}, overrides = {}) {
  const merged = {};
  const overrideKeys = new Set(Object.keys(overrides || {}).map((key) => key.toLowerCase()));
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || overrideKeys.has(key.toLowerCase())) continue;
    merged[key] = value;
  }
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value === undefined) continue;
    merged[key] = value;
  }
  return merged;
}

function lstatIfPresent(fs, filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

function createWindowsCudaRuntime({ fs, getUserData, runtimeCatalog = catalog }) {
  const dllPins = runtimeCatalog.wheels.flatMap((wheel) => wheel.dlls);
  const dllNames = new Set(dllPins.map((pin) => path.basename(pin.path)));
  const memo = new Map();

  function getRoot(create = false) {
    let root = getUserData();
    for (const name of ['ai-addons', 'cuda', 'windows']) {
      root = path.join(root, name);
      let stats = lstatIfPresent(fs, root);
      if (!stats && create) {
        fs.mkdirSync(root);
        stats = fs.lstatSync(root);
      }
      if (!stats) return null;
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw new Error('The managed CUDA directory is invalid. Restore its location in AvaNevis user data.');
      }
    }
    return root;
  }

  function getActive() {
    const root = getRoot();
    if (!root) return null;
    const pointer = path.join(root, 'active');
    const stats = lstatIfPresent(fs, pointer);
    if (!stats) return null;
    if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1 || stats.size > 128) {
      throw new Error('The managed CUDA installation marker is invalid. Repair CUDA in Settings.');
    }
    const generation = fs.readFileSync(pointer, 'utf8').trim();
    if (!generationPattern.test(generation) || !generation.startsWith(`${runtimeCatalog.id}-`)) {
      throw new Error('The managed CUDA installation is incompatible with this version of AvaNevis. Repair CUDA in Settings.');
    }
    return path.join(root, generation);
  }

  function isPresent() {
    try {
      return Boolean(getActive());
    } catch (_error) {
      return true;
    }
  }

  async function verify(active, { full = false, cancelSignal = null } = {}) {
    const stats = lstatIfPresent(fs, active);
    if (!stats?.isDirectory() || stats.isSymbolicLink()) {
      throw new Error('The managed CUDA directory is missing or invalid. Repair CUDA in Settings.');
    }
    for (const name of fs.readdirSync(active)) {
      if (dllNames.has(name)) continue;
      const abi = extractPythonExtensionAbiTag(name);
      if (abi && abi !== SUPPORTED_PYTHON_ABI_TAG) {
        throw new Error(buildPythonAbiMismatchMessage({
          addonName: 'Managed CUDA', foundAbis: [abi], repairGuidance: 'Repair CUDA in Settings.',
        }));
      }
      throw new Error('The managed CUDA directory contains an unexpected file. Repair CUDA in Settings.');
    }

    const verified = [];
    for (const pin of dllPins) {
      const filePath = path.join(active, path.basename(pin.path));
      const file = lstatIfPresent(fs, filePath);
      if (!file?.isFile() || file.isSymbolicLink() || file.nlink !== 1 || file.size !== pin.sizeBytes) {
        throw new Error('A managed CUDA library is missing or has changed. Repair CUDA in Settings.');
      }
      const fingerprint = [file.dev, file.ino, file.size, file.mtimeMs, file.ctimeMs].join(':');
      if (full || memo.get(filePath) !== fingerprint) {
        if (await hashFileSha256(filePath, fs, cancelSignal) !== pin.sha256) {
          throw new Error('A managed CUDA library failed verification. Repair CUDA in Settings.');
        }
      }
      verified.push([filePath, fingerprint]);
    }
    memo.clear();
    verified.forEach(([filePath, fingerprint]) => memo.set(filePath, fingerprint));
  }

  function removeOrphans(root, keep = '') {
    for (const name of fs.readdirSync(root)) {
      if (name !== keep && (generationPattern.test(name) || /^downloads-[\da-f-]{36}$/.test(name))) {
        try {
          fs.rmSync(path.join(root, name), { recursive: true, force: true });
        } catch (_error) {
          // Retry on the next explicit setup or uninstall.
        }
      }
    }
  }

  async function install({ download, extract, probe, checkCancelled, signal }) {
    checkCancelled();
    const root = getRoot(true);
    const generation = `${runtimeCatalog.id}-${crypto.randomUUID()}`;
    const target = path.join(root, generation);
    const downloads = path.join(root, 'downloads-' + crypto.randomUUID());
    let activated = false;

    try {
      fs.mkdirSync(downloads);
      fs.mkdirSync(target);
      const wheelPaths = [];
      for (const wheel of runtimeCatalog.wheels) {
        checkCancelled();
        const filePath = path.join(downloads, wheel.fileName);
        await download(wheel, filePath);
        checkCancelled();
        if (fs.statSync(filePath).size !== wheel.sizeBytes
            || await hashFileSha256(filePath, fs, signal) !== wheel.sha256) {
          throw new Error('The CUDA download did not match its pinned SHA-256.');
        }
        wheelPaths.push({ filePath, members: wheel.dlls.map((pin) => pin.path) });
      }
      checkCancelled();
      await extract(target, wheelPaths);
      checkCancelled();
      await verify(target, { full: true, cancelSignal: signal });
      checkCancelled();
      const status = await probe(target);
      if (!status.installed) {
        throw new Error(status.error || 'Could not load the staged CUDA runtime. Check the NVIDIA driver and try Repair.');
      }
      checkCancelled();
      writeFileAtomicSync(fs, path.join(root, 'active'), `${generation}\n`);
      activated = true;
      removeOrphans(root, generation);
    } finally {
      try {
        fs.rmSync(downloads, { recursive: true, force: true });
      } finally {
        if (!activated) fs.rmSync(target, { recursive: true, force: true });
      }
    }
  }

  function uninstall() {
    const root = getRoot();
    if (!root) return;
    fs.rmSync(path.join(root, 'active'), { force: true });
    memo.clear();
    removeOrphans(root);
  }

  return { getActive, isPresent, verify, install, uninstall };
}

module.exports = { createWindowsCudaRuntime, catalog, mergeCaseInsensitiveEnv };
