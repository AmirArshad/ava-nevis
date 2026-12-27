'use strict';

/**
 * GPU / CUDA runtime service for the AvaNevis main process.
 *
 * Owns `cachedCudaStatus` and `gpuRuntimeActionPromise` (GPU install/probe
 * serialization — separate from aiAddonActionQueue and aiComputeActionQueue).
 * Registers: check-gpu, check-cuda, recheck-system-cuda, install-gpu,
 * ensure-compatible-gpu-runtime, uninstall-gpu.
 *
 * AvaNevis no longer installs or repairs a CUDA runtime on any platform.
 * Windows dropped its managed CUDA 12 runtime in H-4; Linux dropped its managed
 * CUDA 12 runtime in H-7. Linux Speaker ID and Summaries & Chat use the NVIDIA
 * driver directly (see linux-summary-cuda.js). install-gpu and
 * ensure-compatible-gpu-runtime stay registered but reject.
 *
 * On Linux, check-cuda and uninstall-gpu still see a leftover managed CUDA 12
 * tree (userData/ai-addons/cuda/python) from an earlier version. Only legacy
 * pre-H-6 Summaries & Chat runtimes read it, until Repair moves them to CUDA 13.
 */

const { join } = require('node:path');
const { Worker } = require('node:worker_threads');

const {
  isSupportedCudaInstallPythonVersion,
  getCudaRuntimeProfiles,
  getSupportedManagedCudaProfileIds,
  getManagedCudaPackages,
  GPU_RUNTIME_ACTION_TIMEOUT_MS,
  AI_COMPUTE_TIMEOUT_MS,
  runWallClockComputeAction,
} = require('../main-process-helpers');
const {
  buildUnsupportedPlatformCudaStatus,
  getUnsupportedPlatformCudaProbeError,
  getManagedLinuxCudaRuntimeTarget,
  getManagedLinuxCudaLibraryDirs,
  buildManagedLinuxCudaLibraryPath,
  getRequiredCudaRuntimeLibraries,
} = require('../main-process/cuda-runtime-helpers');
const {
  getLinuxCuda12RuntimeCatalog,
} = require('../main-process/linux-cuda-runtime-catalog');
const {
  SUPPORTED_PYTHON_ABI_TAG,
  buildPythonAbiMismatchMessage,
  findForeignPythonAbiExtensions,
} = require('../main-process/python-abi-helpers');
const {
  buildProbeErrorStatus,
  collectUnexpectedLinuxCudaLoaderFiles,
  getLinuxCudaTombstonePath,
  managedLinuxCudaRuntimeExists,
  parseLinuxCheckCudaStatus,
  readProcNvidiaGpuNames,
  resolveLinuxCudaDriverLibraryDirs,
  resolveRequiredLinuxCudaLibraryPath,
  validateLinuxCudaManagedRoot,
  verifyLinuxCudaRuntimeIntegrity,
} = require('../main-process/linux-cuda-runtime-helpers');
const { execFileSync: defaultExecFileSync } = require('child_process');
const { probeLinuxSummaryCudaStatus } = require('../main-process/linux-summary-cuda');
const {
  createStoreRuntimeDownloadDisabledError,
  normalizeDistributionCapabilities,
} = require('./distribution-mode');
const {
  detectWindowsSystemCuda,
  verifyRegularNonSymlinkDirectory,
  verifyRegularNonSymlinkFile,
} = require('../main-process/system-cuda-detector');
const { resolveAllFeatureGpuRuntimes } = require('../main-process/gpu-runtime-resolver');

// The programs that the scan starts have limits of their own. A folder on a network drive that does not
// answer has none, and every caller waits for the same scan.
const SYSTEM_CUDA_SCAN_TIMEOUT_MS = 45 * 1000;

function detectSystemCudaInWorker({
  platform,
  env,
  isStoreBuild = true,
  timeoutMs = SYSTEM_CUDA_SCAN_TIMEOUT_MS,
  workerPath = join(__dirname, '../main-process/system-cuda-worker.js'),
}) {
  const cudaEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(SystemRoot|WINDIR|ProgramFiles|CUDA_PATH(?:_V(?:12|13)_\d+)?|CUDNN_PATH)$/i.test(key)));
  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(workerPath, {
      workerData: { platform, env: cudaEnv, resourcesPath: process.resourcesPath, isStoreBuild: Boolean(isStoreBuild) },
    });
    const settle = (finish, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish(value);
    };
    const timer = setTimeout(() => {
      settle(reject, new Error('The check of the NVIDIA GPU and CUDA did not end in time.'));
      void worker.terminate();
    }, timeoutMs);
    worker.once('message', (result) => settle(resolve, result));
    worker.once('error', (error) => settle(reject, error));
    worker.once('exit', (code) => settle(
      reject,
      new Error(`System CUDA check worker exited before returning a result (${code}).`),
    ));
  });
}

/**
 * @param {object} deps
 * @param {typeof import('path')} deps.path
 * @param {typeof import('fs')} deps.fs
 * @param {object} deps.pythonConfig
 * @param {Function} deps.spawnTrackedPython
 * @param {Function} deps.getBackendModuleArgs
 * @param {Function} deps.appendSpawnLogBuffer
 * @param {Function} deps.sendRedactedProgress
 * @param {Function} deps.flushRedactedProgress
 * @param {Function} deps.getActivePythonVersion
 * @param {Function} deps.terminateProcessBestEffort
 * @param {Function} deps.assertTrustedRendererSender
 * @param {Function} [deps.waitForAiComputeQueueIdle]
 * @param {Function} [deps.enqueueGpuResourceAction]
 * @param {Function} [deps.isQuitCommitted]
 */
function createGpuRuntimeService(deps) {
  const {
    app,
    path,
    fs,
    pythonConfig,
    spawnTrackedPython,
    getBackendModuleArgs,
    appendSpawnLogBuffer,
    sendRedactedProgress,
    flushRedactedProgress,
    getActivePythonVersion,
    terminateProcessBestEffort,
    assertTrustedRendererSender,
    waitForAiComputeQueueIdle = async () => {},
    enqueueGpuResourceAction = (action) => action(),
    isQuitCommitted = () => false,
    onCudaStatusInvalidated = null,
    distributionMode = null,
    platform: platformOverride = null,
    arch: archOverride = null,
    detectSystemCuda = detectSystemCudaInWorker,
    systemCudaEnv = () => process.env,
    // Default remains false. The composition root enables the Linux CUDA
    // surface only while a leftover managed CUDA 12 tree exists (H-7), so it
    // can be probed for legacy Summaries & Chat runtimes and uninstalled.
    isLinuxCudaProfileEnabled = () => false,
    verifyLinuxCudaIntegrity = verifyLinuxCudaRuntimeIntegrity,
    getLinuxCudaCatalog = getLinuxCuda12RuntimeCatalog,
    execFileSyncFn = defaultExecFileSync,
    gpuRuntimeActionTimeoutMs = GPU_RUNTIME_ACTION_TIMEOUT_MS,
    gpuRuntimeSettleGraceMs = AI_COMPUTE_TIMEOUT_MS.wallClockSettleGraceMs,
    probeLinuxSummaryCuda = probeLinuxSummaryCudaStatus,
  } = deps;

  // Single shared CUDA status cache + GPU runtime lock. Never copy these lets
  // into a local that can go stale — mutate the closed-over bindings only.
  let cachedCudaStatus = null;
  let gpuRuntimeActionPromise = null;
  let cachedActivePythonVersion = null;
  // Live CUDA admission always re-scans managed loader directories and required
  // library paths. SHA-256 evidence may be reused when path+size+mtimeMs are
  // unchanged in this process. A local attacker preserving size and mtime could
  // bypass the hash skip, but an extra .so still fails the directory scan.
  // Setup, repair, and install still full-hash. Driver presence is still
  // live-probed on every checkCudaRuntimeStatus call.
  let linuxCudaIntegrityMemo = null;
  let cachedSystemCudaStatus = null;
  let pendingSystemCudaStatus = null;
  let queuedSystemCudaRefresh = null;
  // Summaries & Chat CUDA 13 gate (H-6). Kept apart from cachedCudaStatus,
  // which is the managed CUDA 12 status that Speaker ID admission reads.
  let cachedSummaryCudaStatus = null;
  const summaryCudaProbes = { started: 0, kept: 0 };

  function getServicePlatform() {
    return platformOverride || process.platform;
  }

  function getServiceArch() {
    return archOverride || process.arch;
  }

  function getDistributionCapabilities() {
    const resolved = typeof distributionMode === 'function' ? distributionMode() : distributionMode;
    return normalizeDistributionCapabilities(resolved);
  }

  function allowsRuntimeCodeDownload() {
    return getDistributionCapabilities().allowsRuntimeCodeDownload !== false;
  }

  function isWindowsStoreMode() {
    return getServicePlatform() === 'win32' && getDistributionCapabilities().isStoreBuild === true;
  }

  // Decision C1 (H-8): system CUDA 13 detection runs in both Direct and Store
  // builds on Windows x64.
  function isWindowsSystemCudaEnabled() {
    return getServicePlatform() === 'win32' && getServiceArch() === 'x64';
  }

  function getRequiredStoreDllsForBackend(backendKey, backend) {
    if (backendKey === 'parakeetGpu') {
      return ['cublas64_13.dll', 'cublasLt64_13.dll', 'cudart64_13.dll', 'cudnn64_9.dll', 'cudnn_ops64_9.dll'];
    }
    if (backendKey === 'llamaCpp') {
      const major = backend && backend.cudaMajor === 13 ? 13 : 12;
      return [`cublas64_${major}.dll`, `cublasLt64_${major}.dll`, `cudart64_${major}.dll`];
    }
    return [];
  }

  function areSystemCudaDirsCurrentlyValid(binDirs, requiredDlls = []) {
    if (!Array.isArray(binDirs) || binDirs.length === 0) {
      return false;
    }
    const verifiedDirs = [];
    for (const dir of binDirs) {
      const check = verifyRegularNonSymlinkDirectory(dir, { fsModule: fs, pathModule: path });
      if (!check.ok) {
        return false;
      }
      verifiedDirs.push(check.path);
    }
    for (const dllName of requiredDlls) {
      const found = verifiedDirs.some((dir) => verifyRegularNonSymlinkFile(path.join(dir, dllName), {
        fsModule: fs,
        pathModule: path,
        containingDir: dir,
      }).ok);
      if (!found) {
        return false;
      }
    }
    return true;
  }

  function startSystemCudaProbe() {
    const probe = Promise.resolve().then(() => detectSystemCuda({
      platform: getServicePlatform(),
      env: typeof systemCudaEnv === 'function' ? systemCudaEnv() : (systemCudaEnv || process.env),
      fsModule: fs,
      pathModule: path,
      execFileSyncFn,
      isStoreBuild: isWindowsStoreMode(),
      ...(!isWindowsStoreMode() ? { llamaCudaMajor: 13 } : {}),
    })).then((detected) => {
      // A check that failed says nothing about the computer, so the next caller checks again.
      const failed = Boolean(detected?.driver?.probeError);
      if (isWindowsStoreMode()) {
        cachedCudaStatus = null;
        if (!failed) updateCachedCudaStatus(buildStoreWindowsCheckCudaStatus(detected));
      }
      cachedSystemCudaStatus = failed ? null : detected;
      return detected;
    }).catch((error) => {
      // Settings may display the last result, but backend admission must re-probe.
      cachedSystemCudaStatus = null;
      if (isWindowsStoreMode()) cachedCudaStatus = null;
      throw error;
    }).finally(() => {
      if (pendingSystemCudaStatus === probe) {
        pendingSystemCudaStatus = null;
      }
    });
    pendingSystemCudaStatus = probe;
    return probe;
  }

  async function getSystemCudaStatus({ forceRefresh = false, cachedOnly = false } = {}) {
    if (forceRefresh && pendingSystemCudaStatus) {
      // The running scan may have read the computer before the change that this caller wants to see.
      // Everybody who asks during that scan shares the one that follows it.
      if (!queuedSystemCudaRefresh) {
        const startNext = () => {
          queuedSystemCudaRefresh = null;
          return startSystemCudaProbe();
        };
        queuedSystemCudaRefresh = pendingSystemCudaStatus.then(startNext, startNext);
      }
      return queuedSystemCudaRefresh;
    }
    if (pendingSystemCudaStatus) return pendingSystemCudaStatus;
    if (!forceRefresh && cachedSystemCudaStatus) {
      if (isWindowsStoreMode() && !cachedCudaStatus) {
        updateCachedCudaStatus(buildStoreWindowsCheckCudaStatus(cachedSystemCudaStatus));
      }
      return cachedSystemCudaStatus;
    }
    return cachedOnly ? null : startSystemCudaProbe();
  }

  async function getSystemCudaDllDirs(backendKey = 'parakeetGpu') {
    if (!isWindowsSystemCudaEnabled()) return [];
    let detected;
    try {
      detected = await getSystemCudaStatus();
    } catch (_error) {
      return [];
    }
    const backend = detected?.backends?.[backendKey];
    if (!backend?.ready) return [];
    if (areSystemCudaDirsCurrentlyValid(backend.binDirs, getRequiredStoreDllsForBackend(backendKey, backend))) {
      return [...backend.binDirs];
    }
    let refreshed;
    try {
      refreshed = await getSystemCudaStatus({ forceRefresh: true });
    } catch (_error) {
      return [];
    }
    const updated = refreshed?.backends?.[backendKey];
    if (!updated?.ready || !areSystemCudaDirsCurrentlyValid(updated.binDirs, getRequiredStoreDllsForBackend(backendKey, updated))) {
      return [];
    }
    return [...updated.binDirs];
  }

  function resolveFeatureGpuRuntimes({
    systemCuda = cachedSystemCudaStatus,
    linuxGpuStatus = cachedSummaryCudaStatus,
    managedRuntimes = {},
  } = {}) {
    return resolveAllFeatureGpuRuntimes({
      platform: getServicePlatform(),
      arch: getServiceArch(),
      distributionMode: getDistributionCapabilities(),
      systemCuda,
      linuxGpuStatus,
      managedRuntimes,
    });
  }

  // Store check-cuda status mirrors the system CUDA 13 + cuDNN 9 backend that
  // Parakeet GPU uses; Speaker ID and Summaries & Chat read their own backends
  // from `systemCuda`.
  function buildStoreWindowsCheckCudaStatus(systemCuda) {
    const parakeet = systemCuda && systemCuda.backends ? systemCuda.backends.parakeetGpu : null;
    const parakeetReady = Boolean(parakeet && parakeet.ready === true);
    const hasDriver = Boolean(systemCuda && systemCuda.driver && systemCuda.driver.available);
    const driverTooOld = Boolean(hasDriver && parakeet && parakeet.status === 'driver_too_old');
    const missingLibraries = [];
    if (!parakeetReady && hasDriver && !driverTooOld) {
      if (!systemCuda.cuda13) {
        missingLibraries.push('cublas64_13.dll');
      }
      if (parakeet && (parakeet.status === 'missing_cudnn' || /CUDNN/.test(String(parakeet.code || '')))) {
        missingLibraries.push('cudnn64_9.dll');
      }
    }
    const probeError = (systemCuda && systemCuda.driver && systemCuda.driver.probeError) || '';
    let statusCode = 'runtimeUnavailable';
    if (parakeetReady) {
      statusCode = 'ready';
    } else if (probeError) {
      statusCode = 'probeError';
    } else if (!hasDriver) {
      statusCode = 'deviceUnavailable';
    } else if (driverTooOld) {
      statusCode = 'driverTooOld';
    } else if (parakeet && parakeet.status === 'incompatible_cuda_major') {
      statusCode = 'unsupportedRuntimeMajor';
    } else if (parakeet && (parakeet.status === 'missing_cudnn' || parakeet.status === 'missing_cuda_toolkit')) {
      statusCode = 'missingLibraries';
    }
    // Parakeet GPU (H-5) runs only on CUDA 13; a CUDA 12-only Toolkit is unsupported.
    const unsupportedDetectedProfiles = (!systemCuda.cuda13 && systemCuda.cuda12) ? ['cuda12'] : [];
    return {
      installed: parakeetReady,
      deviceAvailable: hasDriver,
      runtimeLoadable: parakeetReady,
      missingLibraries,
      runtime: 'cuda',
      statusCode,
      matchedProfile: parakeetReady ? 'cuda13' : '',
      installedProfile: parakeetReady ? 'cuda13' : (unsupportedDetectedProfiles[0] || ''),
      supportedProfiles: ['cuda13'],
      unsupportedDetectedProfiles,
      recommendedInstallProfile: 'cuda13',
      error: parakeetReady ? '' : (probeError || (parakeet && (parakeet.guidance || parakeet.reason)) || ''),
      managedRuntimePresent: false,
      windowsCudaMode: 'system',
      windowsCudaDir: null,
      windowsSystemCudaDirs: parakeetReady && Array.isArray(parakeet.binDirs) ? [...parakeet.binDirs] : [],
      systemCuda,
    };
  }

  async function recheckSystemCuda() {
    if (!isWindowsSystemCudaEnabled()) {
      return {
        ...detectWindowsSystemCuda({
          platform: getServicePlatform() === 'win32' ? 'inactive' : getServicePlatform(),
          env: {},
          fsModule: fs,
          pathModule: path,
        }),
        distributionMode: getDistributionCapabilities(),
      };
    }
    const detected = await getSystemCudaStatus({ forceRefresh: true });
    if (typeof onCudaStatusInvalidated === 'function') {
      try {
        onCudaStatusInvalidated();
      } catch (_error) {
        // Best-effort cache invalidation hook.
      }
    }
    return {
      ...detected,
      distributionMode: getDistributionCapabilities(),
    };
  }

  function assertRuntimeCodeDownloadAllowed(actionLabel = 'CUDA runtime download') {
    if (!allowsRuntimeCodeDownload()) {
      throw createStoreRuntimeDownloadDisabledError(
        `${actionLabel} is disabled in Store builds. Install NVIDIA CUDA Toolkit and cuDNN directly from NVIDIA instead.`,
      );
    }
  }

  function isSupportedCudaPlatform() {
    const plat = getServicePlatform();
    const arch = getServiceArch();
    return (plat === 'win32' && arch === 'x64' && isWindowsStoreMode())
      || (plat === 'linux' && arch === 'x64' && isLinuxCudaProfileEnabled() === true);
  }

  function getLinuxCudaRuntimeTarget() {
    return getManagedLinuxCudaRuntimeTarget(app.getPath('userData'));
  }

  function updateCachedCudaStatus(status) {
    if (!status || typeof status !== 'object') {
      return;
    }
    cachedCudaStatus = {
      ...status,
      checkedAt: Date.now(),
    };
  }

  function invalidateCachedCudaStatus() {
    cachedCudaStatus = null;
    linuxCudaIntegrityMemo = null;
    cachedSystemCudaStatus = null;
    if (typeof onCudaStatusInvalidated === 'function') {
      try {
        onCudaStatusInvalidated();
      } catch (_error) {
        // Best-effort cache invalidation hook.
      }
    }
  }

  function getCachedCudaStatus({ allowStale = false } = {}) {
    if (!cachedCudaStatus || typeof cachedCudaStatus !== 'object') {
      return null;
    }
    if (!allowStale) {
      const maxAgeMs = 5 * 60 * 1000;
      if (!Number.isFinite(cachedCudaStatus.checkedAt) || Date.now() - cachedCudaStatus.checkedAt > maxAgeMs) {
        return null;
      }
    }
    return cachedCudaStatus;
  }

  function getCachedSummaryCudaStatus({ allowStale = false } = {}) {
    if (!cachedSummaryCudaStatus || typeof cachedSummaryCudaStatus !== 'object') {
      return null;
    }
    if (!allowStale) {
      const maxAgeMs = 5 * 60 * 1000;
      if (!Number.isFinite(cachedSummaryCudaStatus.cachedAt) || Date.now() - cachedSummaryCudaStatus.cachedAt > maxAgeMs) {
        return null;
      }
    }
    return cachedSummaryCudaStatus;
  }

  /**
   * Live Linux Summaries & Chat CUDA 13 gate: NVIDIA GPU supported by CUDA 13
   * and a driver that supports CUDA 13. The llama.cpp CUDA 13.5 build brings
   * its own pinned CUDA libraries, so the managed CUDA 12 tree is not read.
   * Returns null off Linux x64. Never falls back to CPU.
   */
  async function resolveSummaryCudaStatus({ registerProcess, cancelSignal } = {}) {
    if (getServicePlatform() !== 'linux' || getServiceArch() !== 'x64') {
      return null;
    }
    summaryCudaProbes.started += 1;
    const own = summaryCudaProbes.started;
    const status = await probeLinuxSummaryCuda({
      registerProcess: typeof registerProcess === 'function' ? registerProcess : (proc) => proc,
      cancelSignal,
    });
    const stamped = status && typeof status === 'object' ? { ...status, cachedAt: Date.now() } : null;
    // Checks can overlap. One that started before the kept one tells about an older state of the computer.
    if (own > summaryCudaProbes.kept) {
      summaryCudaProbes.kept = own;
      // Never stick a transient nvidia-smi probeError in the cache so passive
      // status checks can retry instead of remaining permanently stuck.
      cachedSummaryCudaStatus = stamped?.statusCode === 'probeError' ? null : stamped;
    }
    return stamped;
  }

  function createGpuRuntimeCancelError(message = 'GPU runtime setup was cancelled.') {
    const error = new Error(message);
    error.code = 'GPU_RUNTIME_ACTION_CANCELLED';
    error.name = 'AbortError';
    return error;
  }

  function throwIfGpuRuntimeCancelled(signal, message) {
    if (!signal || !signal.aborted) {
      return;
    }
    const reason = signal.reason && signal.reason.message
      ? signal.reason.message
      : message || 'GPU runtime setup was cancelled.';
    throw createGpuRuntimeCancelError(reason);
  }

  function collectLinuxCudaIntegrityFingerprint(managedRoot, catalog, fsModule) {
    return catalog.requiredLibraries.map((library) => {
      const libraryPath = resolveRequiredLinuxCudaLibraryPath(managedRoot, library, fsModule);
      const stats = (fsModule.statSync || fs.statSync)(libraryPath);
      return `${libraryPath}\0${Number(stats.size)}\0${Number(stats.mtimeMs)}`;
    }).join('\n');
  }

  async function verifyLinuxCudaIntegrityForLiveProbe({
    managedRoot,
    catalog,
    fsModule,
    cancelSignal = null,
  }) {
    throwIfGpuRuntimeCancelled(cancelSignal, 'CUDA status check was cancelled.');
    let fingerprints = '';
    try {
      const validatedRoot = validateLinuxCudaManagedRoot(managedRoot, fsModule);
      const unexpectedLoaderFiles = collectUnexpectedLinuxCudaLoaderFiles({
        managedRoot: validatedRoot,
        catalog,
        fsModule,
      });
      if (unexpectedLoaderFiles.length > 0) {
        return {
          ok: false,
          statusCode: 'runtimeIntegrityFailed',
          missingLibraries: [],
          error: `Unexpected CUDA loader-directory files: ${unexpectedLoaderFiles.join(', ')}`,
        };
      }
      const abiScan = findForeignPythonAbiExtensions(validatedRoot, {
        expectedAbiTag: SUPPORTED_PYTHON_ABI_TAG,
        fsModule,
      });
      if (abiScan.hasMismatch) {
        linuxCudaIntegrityMemo = null;
        return {
          ok: false,
          statusCode: 'runtimeIntegrityFailed',
          pythonAbiMismatch: true,
          expectedPythonAbi: abiScan.expectedAbiTag,
          foundPythonAbis: abiScan.foundAbis,
          missingLibraries: [],
          error: buildPythonAbiMismatchMessage({
            addonName: 'Managed CUDA 12 runtime',
            foundAbis: abiScan.foundAbis,
            expectedAbiTag: abiScan.expectedAbiTag,
            repairGuidance: 'Use Repair or Uninstall in Settings to reinstall it for Python 3.14.',
          }),
        };
      }
      fingerprints = collectLinuxCudaIntegrityFingerprint(validatedRoot, catalog, fsModule);
      if (
        linuxCudaIntegrityMemo
        && linuxCudaIntegrityMemo.fingerprints === fingerprints
        && linuxCudaIntegrityMemo.result
        && linuxCudaIntegrityMemo.result.ok
      ) {
        return linuxCudaIntegrityMemo.result;
      }
    } catch (_error) {
      linuxCudaIntegrityMemo = null;
      fingerprints = '';
    }

    const result = await verifyLinuxCudaIntegrity({
      managedRoot,
      catalog,
      fsModule,
    });
    throwIfGpuRuntimeCancelled(cancelSignal, 'CUDA status check was cancelled.');
    if (result && result.ok) {
      try {
        linuxCudaIntegrityMemo = {
          fingerprints: fingerprints || collectLinuxCudaIntegrityFingerprint(managedRoot, catalog, fsModule),
          result,
        };
      } catch (_error) {
        linuxCudaIntegrityMemo = { fingerprints: '', result };
      }
    } else {
      linuxCudaIntegrityMemo = null;
    }
    return result;
  }

  /**
   * Fresh CUDA probe for transcription preemption. UI `check-cuda` keeps a
   * 5-minute TTL; compute jobs must not silently skip preemptive CPU when that
   * cache has expired. The composition-root resource queue keeps GPU actions idle
   * while this probe runs, so a ~1–2s probe is safe relative to the job budget.
   *
   * Linux: a missing managed runtime is Core Beta CPU. A present runtime is
   * fail-closed CUDA until the user repairs or uninstalls.
   */
  async function resolveCudaStatusForTranscription({ registerProcess, cancelSignal } = {}) {
    const plat = getServicePlatform();
    const arch = getServiceArch();
    if (plat === 'linux') {
      if (arch !== 'x64') {
        return null;
      }
      try {
        if (!fs.existsSync(getLinuxCudaRuntimeTarget())) {
          return null;
        }
      } catch (_error) {
        return null;
      }
      return checkCudaRuntimeStatus({ registerProcess, cancelSignal });
    }
    if (isWindowsStoreMode()) {
      let systemCuda = await getSystemCudaStatus().catch(() => null);
      let parakeet = systemCuda && systemCuda.backends ? systemCuda.backends.parakeetGpu : null;
      const requiredDlls = getRequiredStoreDllsForBackend('parakeetGpu', parakeet);
      if (parakeet && parakeet.ready === true && !areSystemCudaDirsCurrentlyValid(parakeet.binDirs, requiredDlls)) {
        systemCuda = await getSystemCudaStatus({ forceRefresh: true }).catch(() => null);
        parakeet = systemCuda && systemCuda.backends ? systemCuda.backends.parakeetGpu : null;
      }
      if (!parakeet || parakeet.ready !== true || !areSystemCudaDirsCurrentlyValid(parakeet.binDirs, requiredDlls)) {
        // Store mode: no admitted system CUDA 12 + cuDNN 9 runtime.
        return null;
      }
      return buildStoreWindowsCheckCudaStatus(systemCuda);
    }
    // Windows direct builds have no managed CUDA runtime (removed with Whisper, H-4).
    return null;
  }

  async function getCachedActivePythonVersion() {
    if (cachedActivePythonVersion) {
      return cachedActivePythonVersion;
    }
    cachedActivePythonVersion = await getActivePythonVersion();
    return cachedActivePythonVersion;
  }

  function buildCudaRuntimeEnv(extra = {}) {
    const plat = getServicePlatform();
    const arch = getServiceArch();
    if (plat !== 'win32' && plat !== 'linux') {
      return extra;
    }

    if (plat === 'linux') {
      const rest = { ...extra };
      delete rest.LD_LIBRARY_PATH;
      // Explicit undefined unsets inherited LD_LIBRARY_PATH in buildPythonEnv.
      // Always clear it for Linux children, including CPU-default and arm64.
      const cleared = { ...rest, LD_LIBRARY_PATH: undefined };
      if (arch !== 'x64') {
        return cleared;
      }
      try {
        const managedRoot = getLinuxCudaRuntimeTarget();
        if (!fs.existsSync(managedRoot)) {
          return cleared;
        }
        const libraryDirs = getManagedLinuxCudaLibraryDirs(managedRoot)
          .filter((candidate) => fs.existsSync(candidate));
        if (libraryDirs.length === 0) {
          return cleared;
        }
        let driverLibraryDirs = [];
        try {
          driverLibraryDirs = resolveLinuxCudaDriverLibraryDirs({ fsModule: fs });
        } catch (_driverError) {
          driverLibraryDirs = [];
        }
        return {
          ...rest,
          LD_LIBRARY_PATH: buildManagedLinuxCudaLibraryPath({
            managedRoot,
            libraryDirs,
            driverLibraryDirs,
            fsModule: fs,
          }),
        };
      } catch (_error) {
        return cleared;
      }
    }

    return {
      ...extra,
      // Retired Whisper CUDA loader variables; scrubbed so a stale parent
      // environment can never steer a child's DLL search.
      AVANEVIS_WINDOWS_CUDA_DIR: undefined,
      AVANEVIS_WINDOWS_CUDNN_SHA256: undefined,
      AVANEVIS_WINDOWS_CUDA_REQUIRED: undefined,
      AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS: undefined,
      PATH: path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'),
      HIP_PATH: undefined,
      PYTHONHOME: undefined,
      PYTHONUSERBASE: undefined,
      PYTHONNOUSERSITE: '1',
    };
  }

  function getDefaultManagedCudaPackages() {
    return getManagedCudaPackages();
  }

  async function runGpuRuntimeAction(actionFn) {
    // Transcription jobs serialize through gpuResourceActionQueue, so installs
    // run between compute jobs (Phase 2) without overlapping loaded CUDA DLLs.
    if (gpuRuntimeActionPromise) {
      const error = new Error('A GPU runtime action is already in progress. Please wait for it to finish.');
      error.code = 'GPU_RUNTIME_ACTION_BUSY';
      return Promise.reject(error);
    }

    if (isQuitCommitted()) {
      const error = new Error('Cannot change the GPU runtime while the app is quitting.');
      error.code = 'QUIT_IN_PROGRESS';
      return Promise.reject(error);
    }

    gpuRuntimeActionPromise = enqueueGpuResourceAction(() => {
      if (isQuitCommitted()) {
        const error = new Error('GPU runtime setup was skipped because the app is quitting.');
        error.code = 'QUIT_IN_PROGRESS';
        throw error;
      }
      return runWallClockComputeAction({
        action: async (registerProcess, { signal } = {}) => {
          throwIfGpuRuntimeCancelled(signal);
          return actionFn(registerProcess, { signal });
        },
        timeoutMs: gpuRuntimeActionTimeoutMs,
        settleGraceMs: gpuRuntimeSettleGraceMs,
        label: 'GPU runtime setup',
        terminateProcess: terminateProcessBestEffort,
      });
    })
      .finally(() => {
        gpuRuntimeActionPromise = null;
      });
    return gpuRuntimeActionPromise;
  }

  function hasInFlightGpuRuntimeAction() {
    return Boolean(gpuRuntimeActionPromise);
  }

  function waitForGpuRuntimeIdle() {
    return gpuRuntimeActionPromise ? gpuRuntimeActionPromise.catch(() => {}) : Promise.resolve();
  }

  function getGpuRepairRecommendedMarkerPath() {
    return path.join(app.getPath('userData'), 'gpu-runtime-repair-recommended.json');
  }

  function markGpuRepairRecommendedAfterQuitKill(reason = 'GPU runtime setup was interrupted because the app quit.') {
    try {
      const markerPath = getGpuRepairRecommendedMarkerPath();
      fs.writeFileSync(markerPath, JSON.stringify({
        recommended: true,
        reason: String(reason || '').slice(0, 500),
        markedAt: new Date().toISOString(),
      }), 'utf8');
    } catch (error) {
      console.warn('Failed to persist GPU repair-recommended marker:', error.message);
    }
  }

  function consumeGpuRepairRecommendedMarker() {
    const markerPath = getGpuRepairRecommendedMarkerPath();
    try {
      if (!fs.existsSync(markerPath)) {
        return null;
      }
      const raw = fs.readFileSync(markerPath, 'utf8');
      fs.rmSync(markerPath, { force: true });
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.recommended !== true) {
        return null;
      }
      return {
        recommended: true,
        reason: parsed.reason || 'GPU runtime setup was interrupted by a previous quit.',
        markedAt: parsed.markedAt || null,
      };
    } catch (error) {
      try {
        fs.rmSync(markerPath, { force: true });
      } catch (_cleanupError) {
        // ignore
      }
      return null;
    }
  }

  function attachManagedRuntimePresence(status) {
    if (!status || typeof status !== 'object') {
      return status;
    }
    const plat = getServicePlatform();
    let managedRuntimePresent = false;
    if (plat === 'linux') {
      try {
        managedRuntimePresent = managedLinuxCudaRuntimeExists(app.getPath('userData'), fs);
      } catch (_error) {
        managedRuntimePresent = false;
      }
    }
    return {
      ...status,
      managedRuntimePresent,
    };
  }

  /** Never waits for nvidia-smi on the main process: that would stop every window. */
  async function checkLinuxNvidiaGpu() {
    const [procName = null] = readProcNvidiaGpuNames(fs);
    const status = await resolveSummaryCudaStatus().catch(() => null);
    const hasGPU = Boolean(procName || status?.deviceAvailable);
    return {
      hasGPU,
      gpuName: status?.gpuName || procName,
      driverVersion: status?.driverVersion || null,
      computeCapability: status?.computeCapability || null,
      statusCode: status?.statusCode || null,
      // Without a GPU name, no nvidia-smi means no driver, which is an answer. The name alone tells nothing about the driver.
      ...(status?.statusCode === 'probeError' && (hasGPU || !status.driverMissing) ? { probeError: status.error } : {}),
    };
  }

  function checkNvidiaGpuAvailability({ registerProcess = (proc) => proc } = {}) {
    const plat = getServicePlatform();
    if (plat === 'linux') {
      return checkLinuxNvidiaGpu();
    }

    if (isWindowsSystemCudaEnabled()) {
      return getSystemCudaStatus().then((systemCuda) => {
        const driver = systemCuda && systemCuda.driver ? systemCuda.driver : null;
        return {
          hasGPU: Boolean(driver?.available),
          gpuName: driver?.gpuName || null,
          driverVersion: driver?.driverVersion || null,
          computeCapability: driver?.computeCapability || null,
          maxCudaVersion: driver?.maxCudaVersion || null,
          systemCuda: systemCuda || null,
          featureRuntimes: resolveFeatureGpuRuntimes({ systemCuda: systemCuda || null }),
          ...(driver?.probeError ? { probeError: driver.probeError } : {}),
        };
      }).catch((error) => ({
        hasGPU: false,
        gpuName: null,
        driverVersion: null,
        computeCapability: null,
        maxCudaVersion: null,
        systemCuda: null,
        featureRuntimes: resolveFeatureGpuRuntimes({ systemCuda: null }),
        probeError: error && error.message ? error.message : 'Could not probe NVIDIA GPU or CUDA status.',
      }));
    }

    return new Promise((resolve) => {
      const locations = [
        path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'nvidia-smi.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'),
      ];
      const executable = locations.find((candidate) => fs.existsSync(candidate));
      if (!executable) {
        resolve({ hasGPU: false, gpuName: null });
        return;
      }
      const python = registerProcess(spawnTrackedPython([
        '-c',
        'import subprocess, sys; result = subprocess.run([sys.argv[1], "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True, timeout=10); print(result.stdout.strip() if result.returncode == 0 else "None")',
        executable,
      ], { env: buildCudaRuntimeEnv() }));

      let output = '';
      python.stdout.on('data', (data) => {
        output = appendSpawnLogBuffer(output, data);
      });
      python.on('close', () => {
        const gpuName = output.trim();
        resolve({
          hasGPU: gpuName !== 'None' && gpuName !== '',
          gpuName: gpuName !== 'None' ? gpuName : null,
        });
      });
      python.on('error', () => {
        resolve({
          hasGPU: false,
          gpuName: null,
        });
      });
    });
  }

  async function enrichCheckCudaStatus(parsedStatus) {
    if (parsedStatus && parsedStatus.statusCode === 'unsupportedPlatform') {
      return attachManagedRuntimePresence({
        ...parsedStatus,
        version: null,
        packages: [],
        pythonVersion: null,
        pythonSupportedForInstall: false,
        pythonExecutable: null,
      });
    }
    try {
      const pythonVersion = await getCachedActivePythonVersion();
      return attachManagedRuntimePresence({
        ...parsedStatus,
        version: null,
        packages: getDefaultManagedCudaPackages(),
        pythonVersion: pythonVersion.parsed ? pythonVersion.parsed.version : pythonVersion.output,
        pythonSupportedForInstall: isSupportedCudaInstallPythonVersion(pythonVersion.parsed),
        pythonExecutable: pythonConfig.pythonExe,
      });
    } catch (error) {
      return attachManagedRuntimePresence({
        ...parsedStatus,
        version: null,
        packages: getDefaultManagedCudaPackages(),
        pythonVersion: null,
        pythonSupportedForInstall: false,
        pythonExecutable: pythonConfig.pythonExe,
      });
    }
  }

  async function checkCudaRuntimeStatus({
    registerProcess = (proc) => proc,
    cancelSignal = null,
  } = {}) {
    const plat = getServicePlatform();
    if (!isSupportedCudaPlatform()) {
      return attachManagedRuntimePresence(buildUnsupportedPlatformCudaStatus(plat));
    }

    if (isWindowsStoreMode()) {
      const systemCuda = await getSystemCudaStatus();
      const status = buildStoreWindowsCheckCudaStatus(systemCuda);
      if (status.statusCode !== 'probeError') updateCachedCudaStatus(status);
      return status;
    }

    if (process.platform === 'linux') {
      const catalog = getLinuxCudaCatalog();
      const integrity = await verifyLinuxCudaIntegrityForLiveProbe({
        managedRoot: getLinuxCudaRuntimeTarget(),
        catalog,
        fsModule: fs,
        cancelSignal,
      });
      if (!integrity.ok) {
        const status = attachManagedRuntimePresence({
          installed: false,
          deviceAvailable: false,
          runtimeLoadable: false,
          missingLibraries: integrity.missingLibraries || [],
          runtime: 'cuda',
          statusCode: integrity.statusCode,
          supportedProfiles: getSupportedManagedCudaProfileIds(),
          unsupportedDetectedProfiles: [],
          recommendedInstallProfile: getSupportedManagedCudaProfileIds()[0] || 'cuda12',
          error: integrity.error,
        });
        updateCachedCudaStatus(status);
        return status;
      }
    }

    throwIfGpuRuntimeCancelled(cancelSignal, 'CUDA status check was cancelled.');
    return new Promise((resolve, reject) => {
      const finish = (status) => {
        const withPresence = attachManagedRuntimePresence(status);
        updateCachedCudaStatus(withPresence);
        resolve(withPresence);
      };
      let probeProfiles;
      let unsupportedDllHints;
      let managedDirs = [];
      let linuxCatalog = null;
      let supportedProfileIds = [];
      try {
        const knownProfiles = getCudaRuntimeProfiles();
        supportedProfileIds = getSupportedManagedCudaProfileIds();
        const supportedProfiles = knownProfiles.filter((profile) => supportedProfileIds.includes(profile.id));
        const unsupportedProfiles = knownProfiles.filter((profile) => !supportedProfileIds.includes(profile.id));
        linuxCatalog = process.platform === 'linux' ? getLinuxCudaCatalog() : null;
        managedDirs = process.platform === 'linux'
          ? getManagedLinuxCudaLibraryDirs(getLinuxCudaRuntimeTarget())
          : [];
        probeProfiles = supportedProfiles.map((profile) => {
          const libraries = getRequiredCudaRuntimeLibraries(profile.id, { platform: process.platform });
          if (process.platform !== 'linux') return { id: profile.id, requiredDlls: libraries };
          return {
            id: profile.id,
            requiredDlls: libraries.map((libraryName) => {
              const pin = linuxCatalog.requiredLibraries.find((item) => item.fileName === libraryName)
                || { fileName: libraryName, relativePath: `nvidia/cublas/lib/${libraryName}` };
              return resolveRequiredLinuxCudaLibraryPath(getLinuxCudaRuntimeTarget(), pin, fs);
            }),
          };
        });
        unsupportedDllHints = process.platform === 'linux'
          ? [{
            id: 'cuda13',
            expectedDllPrefixes: [...linuxCatalog.unsupportedLibraryPrefixes],
          }]
          : unsupportedProfiles.map((profile) => ({
            id: profile.id,
            expectedDllPrefixes: Array.isArray(profile.expectedDllPrefixes) ? profile.expectedDllPrefixes : [],
          }));
      } catch (error) {
        finish(buildProbeErrorStatus(String(error && error.message ? error.message : error)));
        return;
      }

      const probeArgs = [
        '--profiles-json', JSON.stringify(probeProfiles),
        '--supported-profiles', supportedProfileIds.join(','),
        '--unsupported-hints-json', JSON.stringify(unsupportedDllHints),
        '--platform', process.platform,
        // The driver probe counts devices with nvidia-smi and the managed
        // libraries must load from the managed dirs only.
        '--device-check', 'nvidia-smi',
      ];
      if (process.platform === 'linux') {
        probeArgs.push(
          '--library-search-dirs-json',
          JSON.stringify(managedDirs),
        );
      }

      try {
        throwIfGpuRuntimeCancelled(cancelSignal, 'CUDA status check was cancelled.');
      } catch (error) {
        reject(error);
        return;
      }

      const python = registerProcess(spawnTrackedPython(
        getBackendModuleArgs('transcription.cuda_probe', probeArgs),
        { env: buildCudaRuntimeEnv() },
      ));

      let output = '';
      python.stdout.on('data', (data) => {
        output = appendSpawnLogBuffer(output, data);
      });
      python.on('close', (code) => {
        if (code !== 0) {
          finish(buildProbeErrorStatus(`CUDA probe exited with code ${code}.`));
          return;
        }
        finish(parseLinuxCheckCudaStatus(output));
      });
      python.on('error', (error) => {
        finish(buildProbeErrorStatus(String(error && error.message ? error.message : error)));
      });
    });
  }

  function createGpuRuntimeInstallRetiredError() {
    const error = new Error(
      'AvaNevis no longer installs a CUDA runtime. Speaker Identification and Summaries & Chat use your NVIDIA driver directly. '
      + 'Parakeet GPU transcription has its own setup in Settings > Transcription.',
    );
    error.code = 'unsupportedPlatform';
    return error;
  }

  function registerIpc(ipcMain) {
    ipcMain.handle('check-gpu', async (event) => {
      assertTrustedRendererSender(event);
      return checkNvidiaGpuAvailability();
    });

    ipcMain.handle('check-cuda', async (event) => {
      assertTrustedRendererSender(event);
      try {
        const plat = getServicePlatform();
        if (!isSupportedCudaPlatform()) {
          return enrichCheckCudaStatus(buildUnsupportedPlatformCudaStatus(plat));
        }
        // Avoid caching a transient "not loadable" probe while pip is rewriting DLLs.
        // When no cache exists yet (first-run install), still defer — return a
        // probe-deferred placeholder instead of racing the install.
        if (hasInFlightGpuRuntimeAction()) {
          const cached = getCachedCudaStatus();
          if (cached) {
            return {
              ...cached,
              probeDeferredDuringGpuAction: true,
            };
          }
          return enrichCheckCudaStatus({
            installed: false,
            deviceAvailable: false,
            runtimeLoadable: false,
            missingLibraries: [],
            runtime: 'cuda',
            statusCode: 'probeDeferredDuringGpuAction',
            supportedProfiles: getSupportedManagedCudaProfileIds(),
            unsupportedDetectedProfiles: [],
            recommendedInstallProfile: getSupportedManagedCudaProfileIds()[0] || 'cuda12',
            error: 'CUDA status check is deferred while a GPU runtime install or repair is in progress.',
            probeDeferredDuringGpuAction: true,
          });
        }
        const status = await enrichCheckCudaStatus(await checkCudaRuntimeStatus());
        const quitInterrupted = consumeGpuRepairRecommendedMarker();
        if (quitInterrupted && !status.runtimeLoadable) {
          return {
            ...status,
            repairRecommendedAfterQuit: true,
            repairRecommendedReason: quitInterrupted.reason,
            statusCode: status.statusCode === 'ok' ? 'repairRecommendedAfterQuit' : status.statusCode,
          };
        }
        return status;
      } catch (error) {
        return enrichCheckCudaStatus({
          installed: false,
          deviceAvailable: false,
          runtimeLoadable: false,
          missingLibraries: [],
          runtime: 'cuda',
          statusCode: 'probeError',
          supportedProfiles: getSupportedManagedCudaProfileIds(),
          unsupportedDetectedProfiles: [],
          recommendedInstallProfile: getSupportedManagedCudaProfileIds()[0] || 'cuda12',
          error: String(error && error.message ? error.message : error),
        });
      }
    });

    ipcMain.handle('recheck-system-cuda', async (event) => {
      assertTrustedRendererSender(event);
      return recheckSystemCuda();
    });

    // Retired (H-4 on Windows, H-7 on Linux). Kept registered so old callers get
    // a clear rejection instead of a missing-handler error.
    ipcMain.handle('install-gpu', async (event) => {
      assertTrustedRendererSender(event);
      assertRuntimeCodeDownloadAllowed('CUDA runtime installation');
      throw createGpuRuntimeInstallRetiredError();
    });

    ipcMain.handle('ensure-compatible-gpu-runtime', async (event) => {
      assertTrustedRendererSender(event);
      assertRuntimeCodeDownloadAllowed('CUDA runtime setup');
      throw createGpuRuntimeInstallRetiredError();
    });

    ipcMain.handle('uninstall-gpu', async (event) => {
      assertTrustedRendererSender(event);
      assertRuntimeCodeDownloadAllowed('CUDA runtime removal');
      if (!isSupportedCudaPlatform()) {
        const error = new Error(getUnsupportedPlatformCudaProbeError(getServicePlatform()));
        error.code = 'unsupportedPlatform';
        throw error;
      }
      return runGpuRuntimeAction((registerProcess, { signal } = {}) => new Promise((resolve, reject) => {
        throwIfGpuRuntimeCancelled(signal);
        if (getServicePlatform() === 'linux') {
          const activePath = getLinuxCudaRuntimeTarget();
          if (!fs.existsSync(activePath)) {
            invalidateCachedCudaStatus();
            resolve({ success: true });
            return;
          }
          const tombstonePath = getLinuxCudaTombstonePath(activePath);
          try {
            fs.renameSync(activePath, tombstonePath);
          } catch (error) {
            invalidateCachedCudaStatus();
            reject(error);
            return;
          }
          console.log('Linux CUDA uninstall tombstoned:', JSON.stringify({
            activePath,
            tombstonePath,
          }));
          invalidateCachedCudaStatus();
          fs.promises.rm(tombstonePath, { recursive: true, force: true })
            .then(() => resolve({ success: true, tombstonePath }))
            .catch((error) => {
              // Active path is already renamed away. Report the tombstone cleanup
              // failure without targeting the live runtime again.
              reject(error);
            });
          return;
        }
        const error = new Error(getUnsupportedPlatformCudaProbeError(getServicePlatform()));
        error.code = 'unsupportedPlatform';
        invalidateCachedCudaStatus();
        reject(error);
      }));
    });
  }

  return {
    updateCachedCudaStatus,
    invalidateCachedCudaStatus,
    getCachedCudaStatus,
    resolveCudaStatusForTranscription,
    resolveSummaryCudaStatus,
    getCachedSummaryCudaStatus,
    buildCudaRuntimeEnv,
    getDefaultManagedCudaPackages,
    runGpuRuntimeAction,
    hasInFlightGpuRuntimeAction,
    waitForGpuRuntimeIdle,
    markGpuRepairRecommendedAfterQuitKill,
    consumeGpuRepairRecommendedMarker,
    checkNvidiaGpuAvailability,
    enrichCheckCudaStatus,
    getCachedActivePythonVersion,
    getDistributionCapabilities,
    allowsRuntimeCodeDownload,
    getSystemCudaStatus,
    recheckSystemCuda,
    getSystemCudaDllDirs,
    resolveFeatureGpuRuntimes,
    checkCudaRuntimeStatus,
    registerIpc,
  };
}

/**
 * Convenience wiring helper: build the GPU runtime service and register IPC.
 * Returns the service so main.js can pass getCachedCudaStatus /
 * buildCudaRuntimeEnv to the transcription handlers in transcription/.
 */
function registerGpuRuntimeService(ipcMain, deps) {
  const service = createGpuRuntimeService(deps);
  service.registerIpc(ipcMain);
  return service;
}

module.exports = { createGpuRuntimeService, registerGpuRuntimeService, detectSystemCudaInWorker };
