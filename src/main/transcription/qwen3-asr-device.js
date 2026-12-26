'use strict';

// Qwen3-ASR device detection and engine status, and the target options of new and stored requests.

const { STORE_RUNTIME_DOWNLOAD_DISABLED } = require('../distribution-mode');
const { resolveFeatureGpuRuntime } = require('../../main-process/gpu-runtime-resolver');
const {
  ENGINE_QWEN3_ASR,
  QWEN3_ASR_DEFAULT_MODEL_ID,
  getQwen3AsrModelSpec,
  resolveQwen3AsrRuntimeSpec,
} = require('../qwen3-asr-catalog');
const {
  INSTALL_RECORD: QWEN3_ASR_INSTALL_RECORD,
  detectCpuAvx2SupportAsync,
  getCachedCpuAvx2Support,
  getQwen3AsrRuntimeDir,
} = require('../qwen3-asr-runtime');

function createQwen3AsrDevice(context) {
  const {
    QWEN3_ASR_STORE_DISABLED_REASON, app, path, fs, os, getCachedCudaStatus, resolveSummaryCudaStatus,
    getCachedSummaryCudaStatus, distributionMode, getSystemCudaStatus, resolveDefaultParakeetAdapterId,
    getQwen3AsrStatusImplementation, detectCpuAvx2SupportImplementation, detectQwen3AsrCuda13,
    isStoreDistributionMode, parakeetTargetOptions,
  } = context;

  function createQwen3AsrError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function createQwen3AsrStoreDisabledError() {
    return createQwen3AsrError(QWEN3_ASR_STORE_DISABLED_REASON, STORE_RUNTIME_DOWNLOAD_DISABLED);
  }

  let lastDetectedCpuAvx2 = null;
  let lastDetectedHasCuda13 = null;

  async function resolveCpuAvx2Support() {
    let supported = false;
    try {
      if (typeof detectCpuAvx2SupportImplementation === 'function') {
        supported = Boolean(await Promise.resolve(detectCpuAvx2SupportImplementation({
          platform: process.platform,
          arch: process.arch,
        })));
      } else {
        supported = Boolean(await detectCpuAvx2SupportAsync({
          platform: process.platform,
          arch: process.arch,
        }));
      }
    } catch (_error) {
      supported = false;
    }
    lastDetectedCpuAvx2 = supported;
    return supported;
  }

  function hasInstalledQwen3AsrRuntimeSync(userDataDir, device, cpuSupportsAvx2 = false) {
    if (!userDataDir || typeof fs?.existsSync !== 'function') {
      return false;
    }
    try {
      const spec = resolveQwen3AsrRuntimeSpec({
        platform: process.platform,
        arch: process.arch,
        device,
        cpuSupportsAvx2,
      });
      if (!spec || !spec.ok || !spec.runtimeId) {
        return false;
      }
      const runtimeDir = getQwen3AsrRuntimeDir(userDataDir, spec.runtimeId);
      return fs.existsSync(path.join(runtimeDir, QWEN3_ASR_INSTALL_RECORD));
    } catch (_error) {
      return false;
    }
  }

  function detectCachedHasCuda13Sync() {
    if (typeof lastDetectedHasCuda13 === 'boolean') {
      return lastDetectedHasCuda13;
    }
    if (process.platform === 'darwin') {
      return false;
    }
    if (process.platform === 'linux' && typeof getCachedSummaryCudaStatus === 'function') {
      try {
        const linuxGpuStatus = getCachedSummaryCudaStatus({ allowStale: true }) || getCachedSummaryCudaStatus();
        if (linuxGpuStatus) {
          const resolved = resolveFeatureGpuRuntime({
            platform: 'linux',
            arch: process.arch,
            distributionMode,
            feature: 'summaries',
            linuxGpuStatus,
            existingManaged: false,
          });
          if (resolved && (resolved.ready === true || resolved.action === 'download_in_app')) {
            return true;
          }
        }
      } catch (_error) {
        // Ignore cache probe errors.
      }
    }
    if (typeof getCachedCudaStatus === 'function') {
      try {
        const cached = getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus();
        if (cached && typeof cached === 'object') {
          if (cached.available === true && Number(cached.cudaMajor) >= 13) {
            return true;
          }
          if (cached.systemCuda) {
            const resolved = resolveFeatureGpuRuntime({
              platform: process.platform,
              arch: process.arch,
              distributionMode,
              feature: 'summaries',
              systemCuda: cached.systemCuda,
              existingManaged: false,
            });
            if (resolved && (resolved.ready === true || resolved.action === 'download_in_app')) {
              return true;
            }
          }
          if (cached.summaryCudaStatus) {
            const resolved = resolveFeatureGpuRuntime({
              platform: process.platform,
              arch: process.arch,
              distributionMode,
              feature: 'summaries',
              linuxGpuStatus: cached.summaryCudaStatus,
              existingManaged: false,
            });
            if (resolved && (resolved.ready === true || resolved.action === 'download_in_app')) {
              return true;
            }
          }
        }
      } catch (_error) {
        // Ignore cache probe errors.
      }
    }
    return null;
  }

  function resolveDefaultQwen3AsrDeviceSync({ hasCuda13 = null, cpuSupportsAvx2 = false } = {}) {
    if (process.platform === 'darwin' && process.arch === 'arm64') {
      return 'metal';
    }
    let userDataDir = null;
    try {
      userDataDir = typeof app?.getPath === 'function' ? app.getPath('userData') : null;
    } catch (_error) {
      userDataDir = null;
    }
    const cudaInstalled = hasInstalledQwen3AsrRuntimeSync(userDataDir, 'cuda', cpuSupportsAvx2);
    const cpuInstalled = hasInstalledQwen3AsrRuntimeSync(userDataDir, 'cpu', cpuSupportsAvx2)
      || hasInstalledQwen3AsrRuntimeSync(userDataDir, 'cpu', !cpuSupportsAvx2);
    const cudaAvailable = typeof hasCuda13 === 'boolean' ? hasCuda13 : detectCachedHasCuda13Sync();
    if (cudaAvailable === true) {
      return (cudaInstalled || !cpuInstalled) ? 'cuda' : 'cpu';
    }
    if (cudaAvailable === false) {
      return 'cpu';
    }
    return (cudaInstalled && !cpuInstalled) ? 'cuda' : 'cpu';
  }

  async function detectHasCuda13({ allowLiveProbe = false, cancelSignal = null } = {}) {
    const record = (value) => {
      const normalized = Boolean(value);
      lastDetectedHasCuda13 = normalized;
      return normalized;
    };
    if (typeof detectQwen3AsrCuda13 === 'function') {
      try {
        return record(await detectQwen3AsrCuda13({ allowLiveProbe, cancelSignal }));
      } catch (_error) {
        return record(false);
      }
    }
    if (process.platform === 'darwin') {
      return record(false);
    }
    if (process.platform === 'win32') {
      let systemCuda = null;
      let cached = null;
      if (typeof getCachedCudaStatus === 'function') {
        try {
          cached = getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus();
          if (cached && cached.systemCuda) {
            systemCuda = cached.systemCuda;
          }
        } catch (_error) {
          cached = null;
        }
      }
      if (!systemCuda && typeof getSystemCudaStatus === 'function') {
        try {
          // Direct startup caches the system probe separately from check-cuda.
          systemCuda = await getSystemCudaStatus({ cachedOnly: !allowLiveProbe });
        } catch (_error) {
          systemCuda = null;
        }
      }
      if (systemCuda) {
        const resolved = resolveFeatureGpuRuntime({
          platform: 'win32',
          arch: process.arch,
          distributionMode,
          feature: 'summaries',
          systemCuda,
          existingManaged: false,
        });
        if (resolved && (resolved.ready === true || resolved.action === 'download_in_app')) {
          return record(true);
        }
      }
      return record(cached && cached.available === true && Number(cached.cudaMajor) >= 13);
    }
    if (process.platform === 'linux') {
      let linuxGpuStatus = null;
      if (allowLiveProbe && typeof resolveSummaryCudaStatus === 'function') {
        try {
          linuxGpuStatus = await resolveSummaryCudaStatus({ cancelSignal });
        } catch (_error) {
          linuxGpuStatus = null;
        }
      }
      let cached = null;
      if (!linuxGpuStatus && typeof getCachedSummaryCudaStatus === 'function') {
        try {
          linuxGpuStatus = getCachedSummaryCudaStatus({ allowStale: true }) || getCachedSummaryCudaStatus();
        } catch (_error) {
          linuxGpuStatus = null;
        }
      }
      if (!linuxGpuStatus && typeof getCachedCudaStatus === 'function') {
        try {
          cached = getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus();
          if (cached && cached.summaryCudaStatus) {
            linuxGpuStatus = cached.summaryCudaStatus;
          }
        } catch (_error) {
          cached = null;
        }
      }
      if (linuxGpuStatus) {
        const resolved = resolveFeatureGpuRuntime({
          platform: 'linux',
          arch: process.arch,
          distributionMode,
          feature: 'summaries',
          linuxGpuStatus,
          existingManaged: false,
        });
        if (resolved && (resolved.ready === true || resolved.action === 'download_in_app')) {
          return record(true);
        }
      }
      return record(cached && cached.available === true && Number(cached.cudaMajor) >= 13);
    }
    return record(false);
  }

  function normalizeQwen3AsrModelsArray(rawModels, { storeDisabled = false } = {}) {
    const list = Array.isArray(rawModels)
      ? rawModels
      : (rawModels && typeof rawModels === 'object' ? Object.values(rawModels) : []);
    return list
      .filter((entry) => entry && typeof entry === 'object' && entry.id)
      .map((entry) => {
        const spec = getQwen3AsrModelSpec(entry.id);
        const modelStatus = storeDisabled ? 'unsupported' : (entry.status || 'not-installed');
        const ready = !storeDisabled && (entry.ready === true || modelStatus === 'ready');
        const needsRepair = !storeDisabled && (entry.needsRepair === true || modelStatus === 'repair-required');
        const fitRaw = entry.fit && typeof entry.fit === 'object' ? entry.fit : null;
        const fit = fitRaw
          ? {
            status: fitRaw.status || 'fits',
            recommendedModelId: fitRaw.recommendedModelId || QWEN3_ASR_DEFAULT_MODEL_ID,
            hardBlocked: Boolean(fitRaw.hardBlocked),
            reason: fitRaw.reason == null ? null : String(fitRaw.reason),
          }
          : {
            status: 'fits',
            recommendedModelId: QWEN3_ASR_DEFAULT_MODEL_ID,
            hardBlocked: false,
            reason: null,
          };
        return {
          ...entry,
          id: entry.id,
          variant: entry.variant || (spec ? spec.variant : null),
          displayName: entry.displayName || (spec ? spec.displayName : entry.id),
          installed: Boolean(entry.installed),
          ready,
          needsRepair,
          status: modelStatus,
          downloadBytes: Number(entry.downloadBytes) || 0,
          downloadFacts: storeDisabled ? null : (entry.downloadFacts || null),
          modelBytes: Number(entry.modelBytes ?? entry.modelDownloadBytes) || 0,
          requiredFreeBytes: Number(entry.requiredFreeBytes) || 0,
          fit,
        };
      });
  }

  function formatQwen3AsrStatus(rawStatus, opts = {}) {
    const raw = rawStatus && typeof rawStatus === 'object' ? rawStatus : {};
    const storeDisabled = isStoreDistributionMode();
    const modelsArray = normalizeQwen3AsrModelsArray(raw.models, { storeDisabled });
    const installedModels = storeDisabled
      ? []
      : (Array.isArray(raw.installedModels)
        ? raw.installedModels
        : modelsArray.filter((entry) => entry.ready).map((entry) => entry.id));
    const runtime = raw.runtime && typeof raw.runtime === 'object' ? raw.runtime : null;
    const requestedModelId = opts && typeof opts.modelId === 'string' && opts.modelId.trim()
      ? opts.modelId.trim()
      : null;
    const recommendedModelId = raw.recommendedModelId || QWEN3_ASR_DEFAULT_MODEL_ID;
    let activeModelId = null;
    if (!storeDisabled) {
      if (requestedModelId && installedModels.includes(requestedModelId)) {
        activeModelId = requestedModelId;
      } else if (installedModels.includes(recommendedModelId)) {
        activeModelId = recommendedModelId;
      } else if (installedModels.length > 0) {
        activeModelId = installedModels[0];
      }
    }
    const status = storeDisabled ? 'unsupported' : (raw.status || 'not-installed');
    const ready = !storeDisabled && status === 'ready';
    const installed = ready || status === 'repair-required' || installedModels.length > 0
      || modelsArray.some((entry) => Boolean(entry && entry.installed))
      || Boolean(runtime && runtime.installed);
    return {
      ...raw,
      ok: raw.ok !== false,
      engine: ENGINE_QWEN3_ASR,
      status,
      installed,
      ready,
      supported: !storeDisabled && Boolean(raw.supported),
      ...(storeDisabled
        ? {
          code: STORE_RUNTIME_DOWNLOAD_DISABLED,
          reason: QWEN3_ASR_STORE_DISABLED_REASON,
          message: QWEN3_ASR_STORE_DISABLED_REASON,
        }
        : {}),
      recommendedModelId,
      activeModelId,
      device: runtime ? (runtime.device || null) : (raw.device || null),
      cpuSupportsAvx2: Boolean(raw.cpuSupportsAvx2),
      hasCuda13: Boolean(raw.hasCuda13),
      runtimeInstalled: runtime ? Boolean(runtime.installed) : Boolean(raw.runtimeInstalled),
      runtimeId: runtime ? (runtime.id || null) : (raw.runtimeId || null),
      runtimeDownloadBytes: runtime ? (Number(runtime.downloadBytes) || 0) : (Number(raw.runtimeDownloadBytes) || 0),
      ...(Object.prototype.hasOwnProperty.call(raw, 'storageBytes')
        ? { storageBytes: Number(raw.storageBytes) || 0 }
        : {}),
      downloadFacts: storeDisabled ? null : (raw.downloadFacts || null),
      models: modelsArray,
    };
  }

  async function getQwen3AsrEngineStatus(opts = {}) {
    const hasCuda13 = await detectHasCuda13({ allowLiveProbe: opts.refresh === true });
    const cpuSupportsAvx2 = await resolveCpuAvx2Support();
    const raw = await getQwen3AsrStatusImplementation({
      userDataDir: app.getPath('userData'),
      platform: process.platform,
      arch: process.arch,
      totalRamBytes: typeof os.totalmem === 'function' ? os.totalmem() : null,
      freeRamBytes: typeof os.freemem === 'function' ? os.freemem() : null,
      cpuSupportsAvx2,
      hasCuda13,
      device: opts.device || resolveDefaultQwen3AsrDeviceSync({ hasCuda13, cpuSupportsAvx2 }),
      modelId: opts.modelId || null,
      distributionMode,
      includeStorage: opts.includeStorage !== false,
      verifyChecksums: opts.verifyChecksums === true,
      fsModule: fs,
    });
    return formatQwen3AsrStatus(raw, opts);
  }

  function transcriptionTargetOptions() {
    return {
      platform: process.platform,
      arch: process.arch,
      osRelease: typeof os.release === 'function' ? os.release() : '',
    };
  }

  async function qwen3AsrTargetOptions() {
    const base = transcriptionTargetOptions();
    const hasCuda13 = await detectHasCuda13({ allowLiveProbe: false });
    const cpuSupportsAvx2 = await resolveCpuAvx2Support();
    const defaultQwen3AsrDevice = resolveDefaultQwen3AsrDeviceSync({ hasCuda13, cpuSupportsAvx2 });
    return {
      ...base,
      cpuSupportsAvx2,
      hasCuda13,
      defaultQwen3AsrDevice,
    };
  }

  /**
   * Target options for NEW work (record, import, re-transcribe, resume of a
   * request that must be replaced). Adds the adapter to use when the request
   * names none: the GPU adapter only when its runtime is ready, else the base
   * adapter (H-1). Stored requests are validated with transcriptionTargetOptions.
   */
  function newWorkTargetOptions() {
    const base = transcriptionTargetOptions();
    let defaultParakeetAdapterId = null;
    try {
      defaultParakeetAdapterId = resolveDefaultParakeetAdapterId(parakeetTargetOptions());
    } catch (_error) {
      defaultParakeetAdapterId = null;
    }
    const cachedAvx2 = typeof lastDetectedCpuAvx2 === 'boolean'
      ? lastDetectedCpuAvx2
      : getCachedCpuAvx2Support();
    const defaultQwen3AsrDevice = resolveDefaultQwen3AsrDeviceSync({
      cpuSupportsAvx2: cachedAvx2,
    });
    return {
      ...base,
      ...(defaultParakeetAdapterId ? { defaultParakeetAdapterId } : {}),
      cpuSupportsAvx2: cachedAvx2,
      defaultQwen3AsrDevice,
    };
  }

  return {
    createQwen3AsrError, createQwen3AsrStoreDisabledError, resolveCpuAvx2Support,
    resolveDefaultQwen3AsrDeviceSync, detectHasCuda13, getQwen3AsrEngineStatus, transcriptionTargetOptions,
    qwen3AsrTargetOptions, newWorkTargetOptions,
  };
}

module.exports = { createQwen3AsrDevice };
