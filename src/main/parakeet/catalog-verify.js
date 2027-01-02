'use strict';

// The status check before a job: it hashes the pinned files and remembers what it verified.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { STORE_BUNDLED_RUNTIME_MISSING } = require('../distribution-mode');
const { hashFileSha256, verifyRuntimeTree } = require('../parakeet-runtime');
const {
  SUPPORTED_PYTHON_VERSION,
  buildPythonAbiMismatchMessage,
  findForeignPythonAbiExtensions,
  pythonVersionToAbiTag,
} = require('../../main-process/python-abi-helpers');
const {
  fail,
  modelDir,
  runtimeDir,
  vadDir,
  resolveBundledRuntime,
  verifyBundledRuntime,
} = require('./target');
const { resolveTarget, publicStatus, getStatus } = require('./status');

// Successful catalog hashes belong to this process, never install.json.
const computeHashEvidence = new Map();

function isComputeHashCancellationError(error) {
  if (!error) return false;
  return error.code === 'AI_ADDON_SETUP_CANCELLED'
    || error.code === 'ABORT_ERR'
    || error.name === 'AbortError';
}

/** `isReadAnew` hashes every file, also one that this process has matched before. */
async function verifyCatalogGroupsWithMemo(groups, fsModule, cancelSignal = null, isReadAnew = false) {
  const throwIfAborted = () => {
    if (cancelSignal && cancelSignal.aborted) {
      throw cancelSignal.reason instanceof Error
        ? cancelSignal.reason
        : fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet verification was cancelled.');
    }
  };
  throwIfAborted();

  const pending = [];
  for (const [root, files, code] of groups) {
    for (const file of files) {
      throwIfAborted();
      const filePath = path.resolve(root, ...file.path.split('/'));
      const stat = fsModule.lstatSync(filePath);
      if (!stat.isFile() || stat.size !== Number(file.sizeBytes)) {
        throw fail(code, 'Parakeet pinned file is invalid.');
      }
      const fingerprint = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${file.sha256}`;
      if (!isReadAnew && computeHashEvidence.get(filePath) === fingerprint) continue;
      computeHashEvidence.delete(filePath);
      pending.push({ filePath, file, stat, fingerprint, code });
    }
  }

  if (pending.length === 0) return;

  const verifyOne = async ({ filePath, file, stat, fingerprint, code }, signal) => {
    const actual = await hashFileSha256(filePath, fsModule, signal);
    if (signal && signal.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet verification was cancelled.');
    }
    const after = fsModule.lstatSync(filePath);
    if (actual !== file.sha256 || !after.isFile() || after.size !== stat.size
        || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      throw fail(code, 'Parakeet file content does not match the pinned lock.');
    }
    computeHashEvidence.set(filePath, fingerprint);
  };

  if (fsModule !== fs || pending.length === 1) {
    for (const entry of pending) {
      throwIfAborted();
      await verifyOne(entry, cancelSignal);
    }
    return;
  }

  const concurrency = Math.max(
    4,
    Math.min(16, typeof os.availableParallelism === 'function' ? os.availableParallelism() : 4),
  );
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(cancelSignal.reason);
  if (cancelSignal && typeof cancelSignal.addEventListener === 'function') {
    cancelSignal.addEventListener('abort', onExternalAbort, { once: true });
    if (cancelSignal.aborted) {
      controller.abort(cancelSignal.reason);
    }
  }
  let nextIndex = 0;
  let firstError = null;
  const recordError = (error) => {
    if (!firstError) {
      firstError = error;
      controller.abort(error);
    }
  };
  try {
    const workers = Array.from({ length: Math.min(concurrency, pending.length) }, async () => {
      while (!firstError && !controller.signal.aborted) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= pending.length) return;
        try {
          await verifyOne(pending[index], controller.signal);
        } catch (error) {
          recordError(error);
          return;
        }
      }
    });
    await Promise.all(workers);
    if (firstError) throw firstError;
    throwIfAborted();
  } finally {
    if (cancelSignal && typeof cancelSignal.removeEventListener === 'function') {
      cancelSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function getComputeStatus(options = {}) {
  const fsModule = options.fsModule || fs;
  const cancelSignal = options.cancelSignal || null;
  if (cancelSignal && cancelSignal.aborted) {
    throw cancelSignal.reason instanceof Error
      ? cancelSignal.reason
      : fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet verification was cancelled.');
  }
  const status = getStatus({ ...options, includeStorage: false, _skipRuntimeTreeCheck: true });
  if (status.status !== 'ready') return status;
  const target = resolveTarget(options);
  const expectedPythonAbi = pythonVersionToAbiTag(
    options.expectedPythonVersion || (target.lock && target.lock.python) || SUPPORTED_PYTHON_VERSION,
  );
  const bundled = resolveBundledRuntime({
    distributionMode: options.distributionMode,
    adapterId: target.adapterId,
    lockDigest: target.lock.lockDigest,
    resourcesPath: options.resourcesPath === undefined ? process.resourcesPath : options.resourcesPath,
    packaged: Boolean(options.packaged),
    fsModule,
  });
  if (bundled) {
    try {
      verifyBundledRuntime(bundled, { expectedPythonAbi, fsModule });
    } catch (error) {
      return publicStatus('repair-required', {
        adapterId: target.adapterId,
        installed: true,
        bundledRuntime: true,
        code: error.code || STORE_BUNDLED_RUNTIME_MISSING,
        ...(error.abiMismatch ? {
          abiMismatch: true,
          expectedPythonAbi,
          foundPythonAbis: error.foundPythonAbis,
        } : {}),
        message: error.message,
      });
    }
    try {
      await verifyCatalogGroupsWithMemo([
        [modelDir(options.userDataDir, target.artifactRevision, target.executionPrecision), target.lock.model.files, 'PARAKEET_ARTIFACT_INVALID'],
        [target.lock.vad && vadDir(options.userDataDir, target.lock.vad.revision),
          target.lock.vad && target.lock.vad.files || [], 'PARAKEET_ARTIFACT_INVALID'],
      ], fsModule, cancelSignal, options.isReadAnew === true);
      return status;
    } catch (error) {
      if ((cancelSignal && cancelSignal.aborted) || isComputeHashCancellationError(error)) {
        throw error;
      }
      return publicStatus('repair-required', {
        adapterId: target.adapterId,
        installed: true,
        bundledRuntime: true,
        code: error.code && error.code.startsWith('PARAKEET_') ? error.code : 'PARAKEET_ARTIFACT_INVALID',
      });
    }
  }
  const runtimePath = runtimeDir(options.userDataDir, target.adapterId, target.lock.lockDigest);
  const abiScan = findForeignPythonAbiExtensions(runtimePath, { expectedAbiTag: expectedPythonAbi, fsModule });
  if (abiScan.hasMismatch) {
    return publicStatus('repair-required', {
      adapterId: target.adapterId,
      code: 'PARAKEET_ARTIFACT_INVALID',
      installed: true,
      abiMismatch: true,
      expectedPythonAbi,
      foundPythonAbis: abiScan.foundAbis,
      message: buildPythonAbiMismatchMessage({
        addonName: 'Parakeet transcription runtime',
        foundAbis: abiScan.foundAbis,
        expectedAbiTag: expectedPythonAbi,
        repairGuidance: 'Use Repair in Settings to reinstall Parakeet for Python 3.14.',
      }),
    });
  }
  try {
    const runtimeFiles = verifyRuntimeTree(runtimePath, target.lock, fsModule);
    await verifyCatalogGroupsWithMemo([
      [runtimePath, runtimeFiles.map((file) => ({ ...file, path: file.relativePath })), 'PARAKEET_RUNTIME_INVALID'],
      [modelDir(options.userDataDir, target.artifactRevision, target.executionPrecision), target.lock.model.files, 'PARAKEET_ARTIFACT_INVALID'],
      [target.lock.vad && vadDir(options.userDataDir, target.lock.vad.revision),
        target.lock.vad && target.lock.vad.files || [], 'PARAKEET_ARTIFACT_INVALID'],
    ], fsModule, cancelSignal, options.isReadAnew === true);
    return status;
  } catch (error) {
    if ((cancelSignal && cancelSignal.aborted) || isComputeHashCancellationError(error)) {
      throw error;
    }
    return publicStatus('repair-required', {
      adapterId: target.adapterId, installed: true,
      code: error.code && error.code.startsWith('PARAKEET_') ? error.code : 'PARAKEET_ARTIFACT_INVALID',
    });
  }
}

module.exports = {
  getComputeStatus,
};
