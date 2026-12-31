'use strict';

// Target selection and install status of Parakeet. The two call each other, so they share a file.

const fs = require('fs');
const path = require('path');
const catalog = require('../transcription-engine-catalog');
const { withoutSavedBytes } = require('../../ai-addon/download-facts');
const {
  STORE_BUNDLED_RUNTIME_MISSING,
  normalizeDistributionCapabilities,
} = require('../distribution-mode');
const {
  SUPPORTED_PYTHON_VERSION,
  buildPythonAbiMismatchMessage,
  findForeignPythonAbiExtensions,
  pythonVersionToAbiTag,
} = require('../../main-process/python-abi-helpers');
const {
  DEVICE_RECORD,
  modelDir,
  parakeetModelsRoot,
  runtimeDir,
  vadDir,
  measureParakeetStorageBytes,
  isStoreDistribution,
  storeDeviceRecordPath,
  resolveBundledRuntime,
  verifyBundledRuntime,
  downloadTotalBytes,
  describeParakeetDownload,
  describeParakeetRuntimeRepair,
  estimateParakeetRequiredDiskBytes,
  readJson,
  componentRecords,
  inventoryMatches,
  runtimeTreeMatches,
  hasPositiveDeviceEvidence,
  isAdapterInstalledOnDisk,
  buildAvailableAdaptersSummary,
  listObsoleteRuntimeDirs,
  directorySizeBytes,
  pathIsInside,
  isReparsePoint,
} = require('./target');

function resolveTarget(options) {
  if (options.lock && options.adapterId) {
    return {
      ok: true,
      adapterId: options.adapterId,
      lock: options.lock,
      device: options.device || options.lock.device || 'cuda',
      executionPrecision: options.lock.executionPrecision || catalog.EXECUTION_PRECISION,
      modelId: (options.lock.model && options.lock.model.id) || catalog.PARAKEET_MODEL_ID,
      artifactRevision: options.lock.model.revision,
      runtimeLockId: options.lock.lockDigest,
    };
  }
  const available = catalog.resolveAdaptersForTarget({
    platform: options.platform,
    arch: options.arch,
    osRelease: options.osRelease,
  });
  if (available.length === 0) {
    return catalog.resolveAdapterForTarget({
      platform: options.platform,
      arch: options.arch,
      osRelease: options.osRelease,
    });
  }
  let chosenAdapterId = null;
  if (options.adapterId) {
    const match = available.find((item) => item.adapterId === options.adapterId);
    if (!match) {
      return {
        ok: false,
        code: 'PARAKEET_SELECTION_UNAVAILABLE',
        message: 'Requested Parakeet adapter is not supported on this platform.',
      };
    }
    if (options.device) {
      const requestedDevice = String(options.device).trim().toLowerCase();
      if (requestedDevice && match.device && requestedDevice !== match.device) {
        return {
          ok: false,
          code: 'PARAKEET_SELECTION_UNAVAILABLE',
          message: `Requested Parakeet adapter "${match.adapterId}" does not match requested device "${requestedDevice}".`,
        };
      }
    }
    chosenAdapterId = match.adapterId;
  } else if (options.device) {
    const target = catalog.resolveAdapterForTarget({
      platform: options.platform,
      arch: options.arch,
      osRelease: options.osRelease,
      device: options.device,
    });
    if (!target.ok) {
      return target;
    }
    chosenAdapterId = target.adapterId;
  } else {
    const fsModule = options.fsModule || fs;
    if (available.length > 1 && options.userDataDir) {
      const resourcesPath = options.resourcesPath === undefined ? process.resourcesPath : options.resourcesPath;
      let firstInstalled = null;
      let firstInstalledStatus = null;
      let chosenStatus = null;
      for (const candidate of available) {
        const candidateSpec = catalog.getAdapterSpec(candidate.adapterId);
        if (!isAdapterInstalledOnDisk({
          userDataDir: options.userDataDir,
          spec: candidateSpec,
          distributionMode: options.distributionMode,
          resourcesPath,
          packaged: Boolean(options.packaged),
          fsModule,
        })) {
          continue;
        }
        // Prefer an adapter that is actually Ready over a broken sibling install
        // so default status agrees with resolveDefaultParakeetAdapterId.
        const candidateStatus = getStatus({
          userDataDir: options.userDataDir,
          platform: options.platform,
          arch: options.arch,
          osRelease: options.osRelease,
          fsModule,
          adapterId: candidate.adapterId,
          expectedPythonVersion: options.expectedPythonVersion,
          distributionMode: options.distributionMode,
          resourcesPath,
          packaged: Boolean(options.packaged),
          includeStorage: false,
          _skipMetadata: true,
          ...(options._skipRuntimeTreeCheck ? { _skipRuntimeTreeCheck: true } : {}),
          ...(options.systemCuda !== undefined ? { systemCuda: options.systemCuda } : {}),
        });
        if (!firstInstalled) {
          firstInstalled = candidate.adapterId;
          firstInstalledStatus = candidateStatus;
        }
        if (candidateStatus && candidateStatus.status === 'ready') {
          chosenAdapterId = candidate.adapterId;
          chosenStatus = candidateStatus;
          break;
        }
      }
      if (!chosenAdapterId && firstInstalled) {
        chosenAdapterId = firstInstalled;
        chosenStatus = firstInstalledStatus;
      }
      if (options._reuseCandidateStatus && chosenStatus) {
        const spec = catalog.getAdapterSpec(chosenAdapterId);
        return {
          ok: true,
          adapterId: spec.adapterId,
          lock: spec.lock,
          device: spec.device,
          executionPrecision: spec.executionPrecision,
          modelId: spec.modelId,
          artifactRevision: spec.artifactRevision,
          runtimeLockId: spec.runtimeLockId,
          _candidateStatus: chosenStatus,
        };
      }
    }
    if (!chosenAdapterId) {
      const preferredDevice = options.gpuAvailable === false || options.preferCpu === true ? 'cpu' : undefined;
      const target = catalog.resolveAdapterForTarget({
        platform: options.platform,
        arch: options.arch,
        osRelease: options.osRelease,
        device: preferredDevice,
      });
      if (!target.ok) {
        return target;
      }
      chosenAdapterId = target.adapterId;
    }
  }
  const spec = catalog.getAdapterSpec(chosenAdapterId);
  return {
    ok: true,
    adapterId: spec.adapterId,
    lock: spec.lock,
    device: spec.device,
    executionPrecision: spec.executionPrecision,
    modelId: spec.modelId,
    artifactRevision: spec.artifactRevision,
    runtimeLockId: spec.runtimeLockId,
  };
}

function publicStatus(status, extra = {}) {
  return {
    ok: true,
    engine: 'parakeet',
    status,
    downloadFacts: null,
    repairFacts: null,
    ...extra,
  };
}

/**
 * Adds what a set-up or repair would download now, or null when it would download nothing. A ready
 * install offers no download by itself: what its Repair button fetches is in `repairFacts`.
 */
function withDownloadFacts(status, { lock, bundled, vadExists, userDataDir, fsModule }) {
  // A set-up stops at a shipped runtime that is broken, before it downloads anything.
  const brokenShippedRuntime = Boolean(bundled && !status.runtimeDir);
  const downloadFacts = status.status === 'ready' || brokenShippedRuntime
    ? null
    : describeParakeetDownload(lock, {
      allowsRuntimeCodeDownload: !bundled,
      mayKeepFiles: status.status !== 'not-installed' || vadExists,
      userDataDir,
      fsModule,
    });
  const repairFacts = status.status === 'ready' && !bundled ? describeParakeetRuntimeRepair(lock, { userDataDir, fsModule }) : null;
  // Source, license and size of every file, also once they are installed.
  const modelFacts = describeParakeetDownload(lock, { allowsRuntimeCodeDownload: !bundled, mayKeepFiles: false });
  return {
    ...status,
    ...(status.requiredFreeBytes > 0 ? { requiredFreeBytes: withoutSavedBytes(status.requiredFreeBytes, downloadFacts) } : {}),
    downloadFacts,
    repairFacts,
    modelFacts,
  };
}

// NVIDIA's CUDA 12 wheels carry the major in their distribution name
// (nvidia_cublas_cu12); the CUDA 13 set has at most nvidia_cudnn_cu13.
function hasCuda12Wheels(runtimePath, fsModule = fs) {
  const readdirSync = fsModule.readdirSync || fs.readdirSync;
  try {
    return readdirSync(runtimePath).some((name) => /^nvidia_\w+_cu12-.+\.dist-info$/i.test(String(name)));
  } catch (_error) {
    return false;
  }
}

function scanRuntimeAbiMismatch(dirs, expectedPythonAbi, fsModule) {
  const foundAbis = new Set();
  for (const dir of dirs) {
    const scan = findForeignPythonAbiExtensions(dir, { expectedAbiTag: expectedPythonAbi, fsModule });
    for (const abi of scan.foundAbis) {
      foundAbis.add(abi);
    }
  }
  return [...foundAbis].sort();
}

function inspectLegacyV2Models(userDataDir, fsModule = fs) {
  if (!userDataDir) {
    return { legacyV2Installed: false, legacyV2Bytes: 0, legacyV2Dirs: [] };
  }
  const modelsRoot = parakeetModelsRoot(userDataDir);
  let legacyV2Bytes = 0;
  const legacyV2Dirs = [];
  for (const revision of catalog.LEGACY_PARAKEET_MODEL_REVISIONS) {
    const candidate = path.join(modelsRoot, revision);
    try {
      if (!fsModule.existsSync(candidate)) {
        continue;
      }
      if (isReparsePoint(candidate, fsModule)) {
        continue;
      }
      if (!pathIsInside(candidate, modelsRoot, fsModule)) {
        continue;
      }
      legacyV2Dirs.push(candidate);
      legacyV2Bytes += directorySizeBytes(candidate, fsModule);
    } catch (_error) {
      // Never throw from passive legacy v2 detection.
    }
  }
  return {
    legacyV2Installed: legacyV2Dirs.length > 0,
    legacyV2Bytes,
    legacyV2Dirs,
  };
}

/** Folder of the ONNX model this target used before its current revision, or null. */
function supersededOnnxModelDir(userDataDir, target) {
  return target.artifactRevision === catalog.ONNX_MODEL_REVISION
    ? modelDir(userDataDir, catalog.PREVIOUS_ONNX_MODEL_REVISION, target.executionPrecision)
    : null;
}

let statusCacheByFs = new WeakMap();
const MAX_STATUS_CACHE_ENTRIES_PER_FS = 32;

function invalidateStatusCache() {
  statusCacheByFs = new WeakMap();
}

function buildStatusCacheKey({
  userDataDir,
  platform,
  arch,
  osRelease,
  lock,
  adapterId,
  device,
  gpuAvailable,
  preferCpu,
  expectedPythonVersion,
  distributionMode,
  resourcesPath,
  packaged,
  includeStorage,
  systemCuda,
  _skipRuntimeTreeCheck,
}) {
  const resolvedDist = normalizeDistributionCapabilities(
    typeof distributionMode === 'function' ? distributionMode() : distributionMode,
  );
  const lockKey = lock && typeof lock === 'object'
    ? {
      lockDigest: lock.lockDigest || null,
      modelRevision: lock.model ? lock.model.revision || null : null,
      vadRevision: lock.vad ? lock.vad.revision || null : null,
      device: lock.device || null,
      executionPrecision: lock.executionPrecision || null,
      python: lock.python || null,
    }
    : null;
  let systemCudaKey = '__undefined__';
  if (systemCuda === null) {
    systemCudaKey = null;
  } else if (systemCuda !== undefined) {
    const parakeetGpu = systemCuda && systemCuda.backends ? systemCuda.backends.parakeetGpu : null;
    systemCudaKey = parakeetGpu
      ? {
        ready: parakeetGpu.ready === true,
        reason: parakeetGpu.reason || null,
        guidance: parakeetGpu.guidance || null,
      }
      : { ready: false };
  }
  return JSON.stringify({
    userDataDir: userDataDir ? String(userDataDir) : '',
    platform: String(platform || ''),
    arch: String(arch || ''),
    osRelease: String(osRelease || ''),
    lockKey,
    adapterId: adapterId || null,
    device: device || null,
    gpuAvailable: gpuAvailable === undefined ? null : Boolean(gpuAvailable),
    preferCpu: Boolean(preferCpu),
    expectedPythonVersion: expectedPythonVersion || null,
    distributionMode: resolvedDist.distributionMode,
    allowsRuntimeCodeDownload: resolvedDist.allowsRuntimeCodeDownload,
    resourcesPath: resourcesPath ? String(resourcesPath) : '',
    packaged: Boolean(packaged),
    includeStorage: includeStorage !== false,
    systemCudaKey,
    skipTree: Boolean(_skipRuntimeTreeCheck),
  });
}

/** The status of an install whose runtime ships with the app. */
function resolveBundledStatus({
  userDataDir, platform, fsModule, systemCuda, target, storeMode, targetIdentity, expectedPythonAbi, records,
  modelPath, vadPath, modelExists, vadExists, expectedDevice, bundled,
}) {
  let bundledCheck;
  try {
    bundledCheck = verifyBundledRuntime(bundled, { expectedPythonAbi, fsModule });
  } catch (err) {
    return publicStatus('repair-required', {
      ...targetIdentity,
      code: err.code || STORE_BUNDLED_RUNTIME_MISSING,
      bundledRuntime: true,
      installed: Boolean(modelExists || vadExists),
      ...(err.abiMismatch ? {
        abiMismatch: true,
        expectedPythonAbi,
        foundPythonAbis: err.foundPythonAbis,
      } : {}),
      message: err.message,
    });
  }
  if (!modelExists) {
    const previousModelDir = supersededOnnxModelDir(userDataDir, target);
    const modelOutdated = Boolean(previousModelDir && fsModule.existsSync(previousModelDir));
    return publicStatus(modelOutdated ? 'repair-required' : 'not-installed', {
      ...targetIdentity,
      ...(modelOutdated ? {
        code: 'PARAKEET_ARTIFACT_INVALID',
        installed: true,
        modelOutdated: true,
        message: 'An earlier Parakeet model is installed. Use Repair in Settings to download the one this version of AvaNevis needs.',
      } : {}),
      downloadBytes: downloadTotalBytes(target.lock, { allowsRuntimeCodeDownload: false }),
      requiredFreeBytes: estimateParakeetRequiredDiskBytes(target.lock, { allowsRuntimeCodeDownload: false }),
      bundledRuntime: true,
      runtimeDir: bundledCheck.runtimeDir,
    });
  }
  const modelOk = modelExists && inventoryMatches(modelPath, records.model, fsModule);
  const vadOk = !records.vad.length || (vadExists && inventoryMatches(vadPath, records.vad, fsModule));
  if (!modelOk || !vadOk) {
    return publicStatus('repair-required', {
      ...targetIdentity,
      code: 'PARAKEET_ARTIFACT_INVALID',
      installed: true,
      bundledRuntime: true,
      runtimeDir: bundledCheck.runtimeDir,
    });
  }
  // Store Parakeet GPU staleness check (H-8): reflect live systemCuda.backends.parakeetGpu
  // readiness even if device.json recorded positive evidence from an earlier run.
  if (storeMode && platform === 'win32' && expectedDevice === 'cuda' && systemCuda !== undefined) {
    const parakeetGpuBackend = systemCuda && systemCuda.backends ? systemCuda.backends.parakeetGpu : null;
    if (!parakeetGpuBackend || parakeetGpuBackend.ready !== true) {
      return publicStatus('device-unavailable', {
        ...targetIdentity,
        code: 'PARAKEET_GPU_UNAVAILABLE',
        installed: true,
        bundledRuntime: true,
        runtimeDir: bundledCheck.runtimeDir,
        message: (parakeetGpuBackend && (parakeetGpuBackend.guidance || parakeetGpuBackend.reason))
          || 'Parakeet GPU requires NVIDIA CUDA 13 Toolkit and cuDNN 9 (for CUDA 13).',
      });
    }
  }
  let deviceRecord = readJson(storeDeviceRecordPath(userDataDir, target.adapterId), fsModule);
  if (!hasPositiveDeviceEvidence(deviceRecord, expectedDevice) && bundled.kind === 'base') {
    // Continuity for pre-H-1 direct base-adapter installs whose device record
    // lived under userData/ai-addons/runtimes/parakeet/<adapter>/<digest>/.
    const candidateDigests = [
      target.lock.lockDigest,
      ...(catalog.COMPATIBLE_RUNTIME_LOCK_ALIASES[target.adapterId] || []),
    ];
    for (const digest of candidateDigests) {
      const legacyRecord = readJson(
        path.join(runtimeDir(userDataDir, target.adapterId, digest), DEVICE_RECORD),
        fsModule,
      );
      if (hasPositiveDeviceEvidence(legacyRecord, expectedDevice)) {
        deviceRecord = legacyRecord;
        break;
      }
    }
  }
  if (!hasPositiveDeviceEvidence(deviceRecord, expectedDevice)) {
    return publicStatus('device-unavailable', {
      ...targetIdentity,
      code: expectedDevice === 'cpu' ? 'PARAKEET_RUNTIME_INVALID' : 'PARAKEET_GPU_UNAVAILABLE',
      installed: true,
      bundledRuntime: true,
      runtimeDir: bundledCheck.runtimeDir,
    });
  }
  return publicStatus('ready', {
    ...targetIdentity,
    artifactRevision: target.artifactRevision,
    runtimeLockId: target.lock.lockDigest,
    installed: true,
    bundledRuntime: true,
    runtimeDir: bundledCheck.runtimeDir,
  });
}

/** The status of an install whose runtime is downloaded into the user data. */
function resolveDownloadedStatus({
  userDataDir, fsModule, target, targetIdentity, expectedPythonAbi, records,
  modelPath, vadPath, modelExists, vadExists, expectedDevice, _skipRuntimeTreeCheck,
}) {
  const runtimePath = runtimeDir(userDataDir, target.adapterId, target.lock.lockDigest);
  const runtimeExists = fsModule.existsSync(runtimePath);
  const obsoleteRuntimeDirs = listObsoleteRuntimeDirs(runtimePath, fsModule);
  if (!modelExists && !runtimeExists && obsoleteRuntimeDirs.length === 0) {
    return publicStatus('not-installed', {
      ...targetIdentity,
      downloadBytes: downloadTotalBytes(target.lock),
      requiredFreeBytes: estimateParakeetRequiredDiskBytes(target.lock),
    });
  }
  if (runtimeExists && !_skipRuntimeTreeCheck) {
    const activeAbiScan = findForeignPythonAbiExtensions(runtimePath, { expectedAbiTag: expectedPythonAbi, fsModule });
    if (activeAbiScan.hasMismatch) {
      return publicStatus('repair-required', {
        ...targetIdentity,
        code: 'PARAKEET_ARTIFACT_INVALID',
        installed: true,
        abiMismatch: true,
        expectedPythonAbi,
        foundPythonAbis: activeAbiScan.foundAbis,
        message: buildPythonAbiMismatchMessage({
          addonName: 'Parakeet transcription runtime',
          foundAbis: activeAbiScan.foundAbis,
          expectedAbiTag: expectedPythonAbi,
          repairGuidance: 'Use Repair in Settings to reinstall Parakeet for Python 3.14.',
        }),
      });
    }
  }
  const modelOk = modelExists && inventoryMatches(modelPath, records.model, fsModule);
  const runtimeOk = runtimeExists && inventoryMatches(runtimePath, records.runtime, fsModule)
    && (_skipRuntimeTreeCheck || runtimeTreeMatches(runtimePath, target.lock, fsModule));
  const vadOk = !records.vad.length || (vadExists && inventoryMatches(vadPath, records.vad, fsModule));
  if (!modelOk || !runtimeOk || !vadOk) {
    const obsoleteAbis = !runtimeExists && obsoleteRuntimeDirs.length > 0
      ? scanRuntimeAbiMismatch(obsoleteRuntimeDirs, expectedPythonAbi, fsModule)
      : [];
    return publicStatus('repair-required', {
      ...targetIdentity,
      code: 'PARAKEET_ARTIFACT_INVALID',
      installed: true,
      // An earlier pinned runtime generation is never admitted; Repair replaces
      // and then removes it. The generation can differ in its Python ABI, its
      // CUDA major or both: v0.4.1 shipped cp313 with CUDA 12, v0.5.0 cp313 with
      // CUDA 13. Only the first belongs on the CUDA 12 upgrade card.
      ...(!runtimeExists && obsoleteRuntimeDirs.length > 0 ? {
        runtimeOutdated: true,
        ...(obsoleteRuntimeDirs.some((dir) => hasCuda12Wheels(dir, fsModule)) ? { legacyCudaMajor: 12 } : {}),
        ...(obsoleteAbis.length > 0 ? {
          abiMismatch: true,
          expectedPythonAbi,
          foundPythonAbis: obsoleteAbis,
        } : {}),
        message: 'An earlier Parakeet runtime is installed. Use Repair in Settings to download the one this version of AvaNevis needs.',
      } : {}),
    });
  }
  const deviceRecord = readJson(path.join(runtimePath, DEVICE_RECORD), fsModule);
  if (!hasPositiveDeviceEvidence(deviceRecord, expectedDevice)) {
    return publicStatus('device-unavailable', {
      ...targetIdentity,
      code: expectedDevice === 'cpu' ? 'PARAKEET_RUNTIME_INVALID' : 'PARAKEET_GPU_UNAVAILABLE',
      installed: true,
    });
  }
  return publicStatus('ready', {
    ...targetIdentity,
    artifactRevision: target.artifactRevision,
    runtimeLockId: target.lock.lockDigest,
    installed: true,
  });
}

/**
 * Whether the processor version runs although an NVIDIA version is set up that needs Repair. Only a certain
 * answer counts: a version that was never set up, or that cannot be read, says nothing.
 */
function hasNvidiaVersionToRepair(status, options) {
  if (status.status !== 'ready' || status.device !== 'cpu') return false;
  const nvidia = catalog.resolveAdaptersForTarget(options).find((candidate) => candidate.device === 'cuda');
  if (!nvidia) return false;
  try {
    return getStatus({ ...options, adapterId: nvidia.adapterId, includeStorage: false, _skipMetadata: true }).status === 'repair-required';
  } catch (_error) {
    return false;
  }
}

function getStatus({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  osRelease = '',
  fsModule = fs,
  lock = null,
  adapterId = null,
  device = null,
  gpuAvailable = undefined,
  preferCpu = false,
  expectedPythonVersion = null,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
  packaged = false,
  includeStorage = true,
  systemCuda = undefined,
  useCache = false,
  _skipRuntimeTreeCheck = false,
  _skipMetadata = false,
} = {}) {
  let cacheKey = null;
  if (useCache === true && !_skipMetadata && fsModule && typeof fsModule === 'object') {
    cacheKey = buildStatusCacheKey({
      userDataDir,
      platform,
      arch,
      osRelease,
      lock,
      adapterId,
      device,
      gpuAvailable,
      preferCpu,
      expectedPythonVersion,
      distributionMode,
      resourcesPath,
      packaged,
      includeStorage,
      systemCuda,
      _skipRuntimeTreeCheck,
    });
    const fsCache = statusCacheByFs.get(fsModule);
    if (fsCache && fsCache.has(cacheKey)) {
      return structuredClone(fsCache.get(cacheKey));
    }
  }
  const cacheAndReturn = (found) => {
    // Left out for adapter selection and for the check of a job, which only read the status of one adapter.
    const result = !_skipMetadata && !_skipRuntimeTreeCheck && !lock && hasNvidiaVersionToRepair(found, {
      userDataDir, platform, arch, osRelease, fsModule, expectedPythonVersion, distributionMode, resourcesPath, packaged, systemCuda,
    }) ? { ...found, nvidiaNeedsRepair: true } : found;
    if (cacheKey !== null) {
      let fsCache = statusCacheByFs.get(fsModule);
      if (!fsCache) {
        fsCache = new Map();
        statusCacheByFs.set(fsModule, fsCache);
      }
      if (fsCache.size >= MAX_STATUS_CACHE_ENTRIES_PER_FS && !fsCache.has(cacheKey)) {
        const oldestKey = fsCache.keys().next().value;
        fsCache.delete(oldestKey);
      }
      fsCache.set(cacheKey, structuredClone(result));
    }
    return result;
  };
  const target = resolveTarget({
    userDataDir,
    platform,
    arch,
    osRelease,
    fsModule,
    lock,
    adapterId,
    device,
    gpuAvailable,
    preferCpu,
    expectedPythonVersion,
    distributionMode,
    resourcesPath,
    packaged,
    systemCuda,
    _skipRuntimeTreeCheck,
    _reuseCandidateStatus: !_skipMetadata,
  });
  const storeMode = isStoreDistribution(distributionMode);
  const legacyFields = _skipMetadata
    ? {}
    : (() => {
      const legacyV2 = inspectLegacyV2Models(userDataDir, fsModule);
      return {
        legacyV2Installed: legacyV2.legacyV2Installed,
        legacyV2Bytes: legacyV2.legacyV2Bytes,
      };
    })();
  if (!target.ok) {
    return cacheAndReturn(publicStatus('unsupported', {
      message: target.message,
      code: target.code || 'PARAKEET_SELECTION_UNAVAILABLE',
      ...(storeMode ? { bundledRuntime: true } : {}),
      ...legacyFields,
    }));
  }
  const availableAdapters = _skipMetadata
    ? null
    : buildAvailableAdaptersSummary({
      userDataDir,
      platform,
      arch,
      osRelease,
      distributionMode,
      resourcesPath,
      packaged,
      fsModule,
    });
  if (!_skipMetadata && target._candidateStatus) {
    return cacheAndReturn({
      ...target._candidateStatus,
      availableAdapters,
      ...(includeStorage === false ? {} : { storageBytes: measureParakeetStorageBytes(userDataDir, fsModule) }),
      ...legacyFields,
    });
  }
  const targetIdentity = {
    adapterId: target.adapterId,
    device: target.device,
    executionPrecision: target.executionPrecision || catalog.EXECUTION_PRECISION,
    modelId: target.modelId || catalog.PARAKEET_MODEL_ID,
    ...(_skipMetadata ? {} : { availableAdapters }),
    // Skipped for adapter selection, which only reads the status field.
    ...(includeStorage === false ? {} : { storageBytes: measureParakeetStorageBytes(userDataDir, fsModule) }),
    ...legacyFields,
  };
  const expectedPythonAbi = pythonVersionToAbiTag(
    expectedPythonVersion || (target.lock && target.lock.python) || SUPPORTED_PYTHON_VERSION,
  );
  const records = componentRecords(target.lock);
  const modelPath = modelDir(userDataDir, target.artifactRevision, target.executionPrecision);
  const vadPath = records.vad.length ? vadDir(userDataDir, target.lock.vad.revision) : null;
  const modelExists = fsModule.existsSync(modelPath);
  const vadExists = Boolean(vadPath && fsModule.existsSync(vadPath));
  const expectedDevice = target.device;
  const bundled = resolveBundledRuntime({
    distributionMode, adapterId: target.adapterId, lockDigest: target.lock.lockDigest, resourcesPath, packaged, fsModule,
  });

  if (bundled) {
    return cacheAndReturn(withDownloadFacts(resolveBundledStatus({
      userDataDir, platform, fsModule, systemCuda, target, storeMode, targetIdentity, expectedPythonAbi, records,
      modelPath, vadPath, modelExists, vadExists, expectedDevice, bundled,
    }), { lock: target.lock, bundled, vadExists, userDataDir, fsModule }));
  }
  return cacheAndReturn(withDownloadFacts(resolveDownloadedStatus({
    userDataDir, fsModule, target, targetIdentity, expectedPythonAbi, records,
    modelPath, vadPath, modelExists, vadExists, expectedDevice, _skipRuntimeTreeCheck,
  }), { lock: target.lock, bundled, vadExists, userDataDir, fsModule }));
}

/**
 * Adapter for new work when the request names none (H-1): the GPU adapter only
 * when its runtime is set up and ready, otherwise the base adapter (CPU int8 on
 * Windows/Linux, MLX on macOS). Never used to replace an explicit GPU request.
 */
function resolveDefaultParakeetAdapterId(options = {}) {
  const baseAdapterId = catalog.getBaseAdapterId({ platform: options.platform, arch: options.arch });
  const available = catalog.resolveAdaptersForTarget({
    platform: options.platform,
    arch: options.arch,
    osRelease: options.osRelease,
  });
  const readStatus = typeof options.getStatus === 'function' ? options.getStatus : getStatus;
  if (options.userDataDir) {
    for (const candidate of available) {
      if (candidate.adapterId === baseAdapterId || candidate.device !== 'cuda') {
        continue;
      }
      try {
        const status = readStatus({
          userDataDir: options.userDataDir,
          platform: options.platform,
          arch: options.arch,
          osRelease: options.osRelease,
          fsModule: options.fsModule || fs,
          adapterId: candidate.adapterId,
          includeStorage: false,
          distributionMode: options.distributionMode,
          resourcesPath: options.resourcesPath === undefined ? process.resourcesPath : options.resourcesPath,
          packaged: Boolean(options.packaged),
          ...(options.systemCuda !== undefined ? { systemCuda: options.systemCuda } : {}),
        });
        if (status && status.status === 'ready') {
          return candidate.adapterId;
        }
      } catch (_error) {
        // An unreadable GPU install is not usable; the base adapter is the default.
      }
    }
  }
  return available.some((candidate) => candidate.adapterId === baseAdapterId) ? baseAdapterId : null;
}

module.exports = {
  resolveTarget,
  publicStatus,
  inspectLegacyV2Models,
  supersededOnnxModelDir,
  invalidateStatusCache,
  getStatus,
  resolveDefaultParakeetAdapterId,
};
