'use strict';

// The cache of verified Parakeet device probes and the fingerprint that guards it.

const { invalidateStatusCache: invalidateParakeetStatusCache } = require('../parakeet-setup');

function createParakeetProbeCache(context) {
  const { path, fs, getCachedCudaStatus, getSystemCudaStatus } = context;

  // Process-local cache of verified Parakeet device probes. Invalidated on
  // setup/repair/validation/removal, path or Store CUDA dir changes, runtime
  // directory stat changes, or any failed Parakeet child execution.
  const verifiedParakeetProbeCache = new Map();

  function invalidateParakeetProbeCache() {
    verifiedParakeetProbeCache.clear();
    invalidateParakeetStatusCache();
  }

  function getParakeetRuntimeDirStamp(runtimePath) {
    if (!runtimePath || typeof fs?.lstatSync !== 'function') {
      return null;
    }
    try {
      const stat = fs.lstatSync(runtimePath);
      if (!stat || (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink())) {
        return null;
      }
      return `${Math.round(Number(stat.mtimeMs) || 0)}:${Math.round(Number(stat.ctimeMs) || 0)}`;
    } catch (_error) {
      return null;
    }
  }

  async function buildCudaProbeFingerprint(expectedDevice, windowsSystemCudaDirs = []) {
    if (expectedDevice !== 'cuda') {
      return 'non-cuda';
    }
    const dirStamps = (Array.isArray(windowsSystemCudaDirs) ? windowsSystemCudaDirs : []).map((dir) => ({
      dir: String(dir || ''),
      stamp: getParakeetRuntimeDirStamp(dir),
    }));
    let cachedCudaSummary = null;
    if (typeof getCachedCudaStatus === 'function') {
      try {
        const cached = getCachedCudaStatus();
        if (cached && typeof cached === 'object') {
          cachedCudaSummary = {
            available: Boolean(cached.available),
            driverVersion: cached.driverVersion || cached.driver?.version || null,
            cudaMajor: cached.cudaMajor || null,
            runtimeValid: cached.runtimeValid ?? null,
            checkedAt: cached.checkedAt || null,
          };
        }
      } catch (_error) {
        cachedCudaSummary = 'error';
      }
    }
    let systemCudaSummary = null;
    if (typeof getSystemCudaStatus === 'function') {
      try {
        const sys = await Promise.resolve(getSystemCudaStatus());
        if (sys && typeof sys === 'object') {
          systemCudaSummary = {
            overallStatus: sys.overallStatus || null,
            driver: sys.driver?.version || null,
            cuda13: sys.cuda13?.version || null,
            cudnn9: Boolean(sys.cudnn9 && sys.cudnn9.found),
            parakeetGpuReady: Boolean(sys.backends?.parakeetGpu?.ready),
            checkedAt: sys.checkedAt || null,
          };
        }
      } catch (_error) {
        systemCudaSummary = 'error';
      }
    }
    return JSON.stringify([dirStamps, cachedCudaSummary, systemCudaSummary]);
  }

  function buildParakeetProbeCacheKey({
    runtimePath,
    expectedDevice,
    adapterId = null,
    windowsSystemCudaDirs = [],
    cudaFingerprint = 'non-cuda',
    runtimeLockId = '',
  }) {
    const normalizedDir = runtimePath ? path.resolve(runtimePath) : '';
    const normalizedCuda = Array.isArray(windowsSystemCudaDirs) ? windowsSystemCudaDirs : [];
    return JSON.stringify([
      normalizedDir,
      String(expectedDevice || ''),
      String(adapterId || ''),
      normalizedCuda,
      String(cudaFingerprint || ''),
      String(runtimeLockId || ''),
    ]);
  }

  function recordVerifiedParakeetProbe({
    runtimePath,
    expectedDevice,
    adapterId = null,
    windowsSystemCudaDirs = [],
    cudaFingerprint = 'non-cuda',
    runtimeLockId = '',
  }) {
    const stamp = getParakeetRuntimeDirStamp(runtimePath);
    if (!stamp || !runtimePath || !expectedDevice) {
      return;
    }
    const key = buildParakeetProbeCacheKey({
      runtimePath,
      expectedDevice,
      adapterId,
      windowsSystemCudaDirs,
      cudaFingerprint,
      runtimeLockId,
    });
    verifiedParakeetProbeCache.set(key, {
      device: expectedDevice,
      deviceAvailable: true,
      stamp,
    });
  }

  function resolveValidatedPreparedAudioPath(candidatePath, expectedDir) {
    if (!candidatePath || !expectedDir || typeof candidatePath !== 'string') {
      return null;
    }
    const resolvedDir = path.resolve(expectedDir);
    const resolvedFile = path.resolve(candidatePath);
    const prefix = resolvedDir.endsWith(path.sep) ? resolvedDir : `${resolvedDir}${path.sep}`;
    if (!resolvedFile.startsWith(prefix) || path.extname(resolvedFile).toLowerCase() !== '.wav') {
      return null;
    }
    if (typeof fs?.lstatSync !== 'function') {
      return null;
    }
    try {
      const stat = fs.lstatSync(resolvedFile);
      if (!stat || (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink())) {
        return null;
      }
      if (typeof stat.isFile === 'function' && !stat.isFile()) {
        return null;
      }
      return resolvedFile;
    } catch (_error) {
      return null;
    }
  }

  return {
    verifiedParakeetProbeCache, invalidateParakeetProbeCache, getParakeetRuntimeDirStamp,
    buildCudaProbeFingerprint, buildParakeetProbeCacheKey, recordVerifiedParakeetProbe,
    resolveValidatedPreparedAudioPath,
  };
}

module.exports = { createParakeetProbeCache };
