'use strict';

// Status, set-up, cancel, validate and remove handlers of the transcription engines. Those of TinyASR are in
// tinyasr-setup-ipc.js.

const { AI_COMPUTE_TIMEOUT_MS } = require('../../main-process-helpers');
const crypto = require('crypto');
const {
  assertParakeetWheelDownloadAllowed,
  getStatus: getParakeetStatus,
  invalidateStatusCache: invalidateParakeetStatusCache,
  removeParakeet,
} = require('../parakeet-setup');
const { STORE_RUNTIME_DOWNLOAD_DISABLED } = require('../distribution-mode');
const {
  buildParakeetBootstrapArgs,
  buildParakeetDeviceProbeArgs,
  launchParakeetBootstrap,
  parakeetInterpreterCacheRoot,
  parseDeviceProbeStdout,
  resolveEmbeddedPythonPth,
  resolveParakeetPythonExecutable,
} = require('../parakeet-runtime');
const { downloadKept } = require('../../ai-addon/download-parts');
const { readResumeFields } = require('../../ai-addon/progress-events');
const { resolveFeatureGpuRuntime } = require('../../main-process/gpu-runtime-resolver');
const {
  ENGINE_QWEN3_ASR,
  QWEN3_ASR_DEFAULT_MODEL_ID,
  getQwen3AsrModelSpec,
} = require('../qwen3-asr-catalog');
const { ENGINE_TINYASR } = require('../tinyasr-catalog');
const { createTinyAsrSetupHandlers, spaceNumbers } = require('./tinyasr-setup-ipc');

/** A snapshot without what its last step said about a download that goes on. */
const withoutResumeFields = ({ continuedFromBytes: _from, startedAgain: _again, ...snapshot }) => snapshot;

function registerEngineSetupIpc(ipcMain, context) {
  const {
    QWEN3_ASR_STORE_DISABLED_REASON, app, path, fs, os, pythonConfig, getBackendModuleArgs,
    enqueueAiComputeAction, enqueueGpuResourceAction, hasPendingAiComputeWork, stopBackgroundComputeAction = async () => {},
    getCachedCudaStatus, resolveSummaryCudaStatus, sendToRenderer, assertTrustedRendererSender,
    terminateProcessBestEffort, spawnParakeetPython, isQuitCommitted, setupParakeetImplementation,
    validateParakeetImplementation, runWallClockComputeAction, distributionMode, getSystemCudaStatus,
    setupQwen3AsrImplementation, validateQwen3AsrImplementation, removeQwen3AsrImplementation,
    getParakeetSystemCudaDirs, requiresStoreParakeetCuda, isStoreDistributionMode,
    spawnParakeetWithStoreCache, parakeetSetupControllers, parakeetSetupSnapshots,
    invalidateParakeetProbeCache, resolveParakeetBundledSitePackages,
    createQwen3AsrError, resolveCpuAvx2Support, resolveDefaultQwen3AsrDeviceSync, detectHasCuda13,
    getQwen3AsrEngineStatus, resolveQwen3AsrModelFilePath, runQwen3AsrBootstrapValidate,
    parakeetTargetOptions, languageDetector, keepAwake = (work) => work, reportWork = () => {},
  } = context;

  function assertParakeetOperationAllowed(cancelSignal, operation) {
    if (cancelSignal && cancelSignal.aborted) {
      const error = new Error(`Parakeet ${operation} was canceled.`);
      error.code = 'AI_ADDON_SETUP_CANCELLED';
      throw error;
    }
    if (isQuitCommitted()) {
      const error = new Error(`Parakeet ${operation} was skipped because the app is quitting.`);
      error.code = 'QUIT_IN_PROGRESS';
      throw error;
    }
  }

  /** A cancelled operation has one code, whatever the cancel made fail, so it is never shown as an error. */
  function describeSetupFailure(error, controller, fallbackCode) {
    const isCancelled = controller.signal.aborted
      || ['AI_ADDON_SETUP_CANCELLED', 'PARAKEET_SETUP_CANCELLED', 'QWEN3_ASR_SETUP_CANCELLED'].includes(error.code);
    return { isCancelled, code: isCancelled ? 'AI_ADDON_SETUP_CANCELLED' : (error.code || fallbackCode) };
  }

  /**
   * Run `action` in the GPU slot, where every model process runs, so it waits for the running job and not
   * for the whole AI queue. A cancel during the wait answers at once; `action` then never runs.
   */
  function runInGpuSlot({ cancelSignal, assertAllowed, onWaiting = null, action }) {
    assertAllowed();
    onWaiting?.();
    const reserve = typeof enqueueGpuResourceAction === 'function' ? enqueueGpuResourceAction : enqueueAiComputeAction;
    return new Promise((resolve, reject) => {
      const answerCancel = () => {
        try {
          assertAllowed();
        } catch (error) {
          reject(error);
        }
      };
      cancelSignal?.addEventListener('abort', answerCancel, { once: true });
      reserve(async () => {
        cancelSignal?.removeEventListener('abort', answerCancel);
        assertAllowed();
        return action();
      }).then(resolve, reject);
    });
  }

  function sendParakeetProgress(operationId, phase, extra = {}) {
    const existing = parakeetSetupSnapshots.get(operationId);
    const isTerminal = phase === 'completed' || phase === 'cancelled' || phase === 'error';
    // Only the last part says it: its few bytes are not those of the model.
    const percent = clampProgressPercent(extra.percent);
    const payload = {
      operationId,
      ...(existing?.operation ? { operation: existing.operation } : {}),
      phase,
      downloadedBytes: extra.downloadedBytes || 0,
      totalBytes: extra.totalBytes || 0,
      ...(percent !== null ? { percent } : {}),
      ...(Number.isFinite(extra.speedBytesPerSec) && extra.speedBytesPerSec >= 0
        ? { speedBytesPerSec: Math.round(extra.speedBytesPerSec) }
        : {}),
      ...(Number.isFinite(extra.etaSeconds) && extra.etaSeconds >= 0
        ? { etaSeconds: Math.round(extra.etaSeconds) }
        : {}),
      ...(extra.status ? { status: extra.status } : {}),
      ...(extra.code ? { code: extra.code } : {}),
      ...(extra.message ? { message: extra.message } : {}),
      ...readResumeFields(extra),
    };
    if (isTerminal) {
      parakeetSetupSnapshots.delete(operationId);
    } else if (existing) {
      const controller = parakeetSetupControllers.get(operationId);
      const isCancelling = existing.status === 'cancelling' || Boolean(controller?.signal?.aborted);
      parakeetSetupSnapshots.set(operationId, {
        ...withoutResumeFields(existing),
        phase,
        status: isCancelling ? 'cancelling' : 'active',
        cancellable: !isCancelling,
        downloadedBytes: payload.downloadedBytes,
        totalBytes: payload.totalBytes,
        ...(percent !== null ? { percent } : {}),
        speedBytesPerSec: payload.speedBytesPerSec ?? null,
        etaSeconds: payload.etaSeconds ?? null,
        ...readResumeFields(extra),
        updatedAt: Date.now(),
      });
    }
    sendToRenderer('transcription-engine-setup-progress', payload);
  }

  function parakeetBootstrapArgs(runtimeDir, commandArgs, { adapterId = null } = {}) {
    const launchExe = resolveParakeetPythonExecutable({
      pythonExe: pythonConfig.pythonExe,
      backendPath: pythonConfig.backendPath,
      runtimeDir,
      cacheRoot: parakeetInterpreterCacheRoot(app.getPath('userData'), path),
    });
    return getBackendModuleArgs('transcription.parakeet_bootstrap', buildParakeetBootstrapArgs({
      backendPath: pythonConfig.backendPath,
      runtimeDir,
      pthFile: resolveEmbeddedPythonPth(launchExe, fs),
      bundledSitePackages: resolveParakeetBundledSitePackages(adapterId),
      ambientPythonPath: process.env.PYTHONPATH || '',
      commandArgs,
    }));
  }

  function launchParakeet(commandArgs, runtimeDir, cancelSignal = null, windowsSystemCudaDirs = [], { adapterId = null, registerProcess } = {}) {
    return launchParakeetBootstrap({
      spawnParakeetPython: spawnParakeetPython
        ? (args, options) => spawnParakeetWithStoreCache(args, options, windowsSystemCudaDirs)
        : spawnParakeetPython,
      args: parakeetBootstrapArgs(runtimeDir, commandArgs, { adapterId }),
      runtimeDir,
      cwd: pythonConfig.backendPath,
      registerProcess,
      cancelSignal,
    });
  }

  async function probeParakeetDevice(options) {
    try {
      return await runWallClockComputeAction({
        timeoutMs: AI_COMPUTE_TIMEOUT_MS.addonValidation,
        label: 'The Parakeet device check',
        terminateProcess: terminateProcessBestEffort,
        action: (registerProcess) => runParakeetDeviceProbe({ ...options, registerProcess }),
      });
    } catch (error) {
      // The probe itself only fails for a cancel. What is left is the time limit, or Quit.
      if (options.cancelSignal?.aborted || error?.code === 'AI_ADDON_SETUP_CANCELLED' || isQuitCommitted()) throw error;
      throw Object.assign(error, { code: 'PARAKEET_RUNTIME_INVALID', reason: 'timeout' });
    }
  }

  async function runParakeetDeviceProbe({ runtimeDir, expectedDevice, adapterId = null, cancelSignal = null, registerProcess }) {
    try {
      const windowsSystemCudaDirs = await getParakeetSystemCudaDirs(expectedDevice);
      if (requiresStoreParakeetCuda(expectedDevice) && windowsSystemCudaDirs.length === 0) {
        return { device: 'cpu', deviceAvailable: false };
      }
      const stdout = await launchParakeet(
        buildParakeetDeviceProbeArgs(expectedDevice),
        runtimeDir,
        cancelSignal,
        windowsSystemCudaDirs,
        { adapterId, registerProcess },
      );
      const parsed = parseDeviceProbeStdout(stdout);
      // Every set-up and check ends with an empty cache, so a good answer is not kept for a job.
      if (!parsed || parsed.deviceAvailable !== true || parsed.device !== expectedDevice) {
        invalidateParakeetProbeCache();
      }
      return parsed;
    } catch (error) {
      if (cancelSignal && cancelSignal.aborted) throw error;
      if (error && error.code === 'AI_ADDON_SETUP_CANCELLED') throw error;
      return { device: 'cpu', deviceAvailable: false };
    }
  }

  async function checkParakeetDeviceEligibility({
    device,
    platform = process.platform,
    arch = process.arch,
    cancelSignal = null,
  } = {}) {
    if (device !== 'cuda') {
      return;
    }
    assertParakeetOperationAllowed(cancelSignal, 'setup');
    let linuxGpuStatus = null;
    let systemCuda = null;
    if (platform === 'linux') {
      if (typeof resolveSummaryCudaStatus !== 'function') {
        const error = new Error(
          'Parakeet GPU setup requires an NVIDIA GPU and CUDA 13 driver, but GPU status could not be checked.',
        );
        error.code = 'PARAKEET_GPU_UNAVAILABLE';
        error.reason = 'not_checked';
        throw error;
      }
      try {
        linuxGpuStatus = await resolveSummaryCudaStatus({ cancelSignal });
      } catch (error) {
        if (
          (cancelSignal && cancelSignal.aborted)
          || (error && (error.name === 'AbortError' || error.code === 'GPU_RUNTIME_ACTION_CANCELLED'))
        ) {
          const cancelErr = new Error('Parakeet setup was canceled.');
          cancelErr.code = 'AI_ADDON_SETUP_CANCELLED';
          throw cancelErr;
        }
        const gpuErr = new Error(
          'Parakeet GPU setup requires an NVIDIA GPU and CUDA 13 driver, but the NVIDIA GPU check failed.',
        );
        gpuErr.code = 'PARAKEET_GPU_UNAVAILABLE';
        gpuErr.reason = 'probe_error';
        throw gpuErr;
      }
    } else if (platform === 'win32') {
      if (typeof getSystemCudaStatus === 'function') {
        try {
          systemCuda = await getSystemCudaStatus({ forceRefresh: true });
        } catch (_error) {
          systemCuda = null;
        }
      } else if (typeof getCachedCudaStatus === 'function') {
        const cached = getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus();
        systemCuda = cached && cached.systemCuda ? cached.systemCuda : null;
      }
    }
    assertParakeetOperationAllowed(cancelSignal, 'setup');
    const resolved = resolveFeatureGpuRuntime({
      platform,
      arch,
      distributionMode,
      feature: 'parakeetGpu',
      systemCuda,
      linuxGpuStatus,
      existingManaged: false,
    });
    if (resolved && (resolved.ready === true || resolved.action === 'download_in_app')) {
      if (platform === 'win32') {
        const rawCapability = systemCuda && systemCuda.driver ? systemCuda.driver.computeCapability : null;
        const numericCapability = rawCapability == null || rawCapability === '' ? NaN : Number(rawCapability);
        if (!Number.isFinite(numericCapability) || numericCapability < 7.5) {
          const capErr = new Error(
            'Parakeet GPU setup requires a verified Turing or newer NVIDIA GPU (compute capability 7.5+), but this GPU could not be verified as compatible.',
          );
          capErr.code = 'PARAKEET_GPU_UNAVAILABLE';
          capErr.reason = 'unsupported_gpu';
          throw capErr;
        }
      }
      return;
    }
    const detail = (resolved && resolved.reason)
      || 'Parakeet GPU setup requires a Turing or newer NVIDIA GPU with a CUDA 13 driver. CPU and Whisper are not substituted.';
    const error = new Error(detail);
    error.code = 'PARAKEET_GPU_UNAVAILABLE';
    if (resolved && resolved.status) {
      error.reason = resolved.status;
    }
    throw error;
  }

  async function materializeParakeetRuntime({ stagingRoot, runtimeDir, lock, cancelSignal = null }) {
    assertParakeetWheelDownloadAllowed(distributionMode);
    const wheels = lock.wheels || [];
    for (const wheel of wheels) {
      const wheelPath = path.join(stagingRoot, 'wheels', wheel.fileName);
      await launchParakeet([
        '--extract-wheel', wheelPath,
        '--extract-dest', runtimeDir,
      ], runtimeDir, cancelSignal);
    }
  }

  function requireParakeetEngine(options) {
    if (!options || options.engine !== 'parakeet') {
      return { ok: false, code: 'UNKNOWN_ENGINE', message: 'Unknown transcription engine.' };
    }
    return null;
  }

  const SPEECH_ENGINE_BUSY_MESSAGE = 'A transcription engine setup or check is already in progress. Wait for that to finish, then try again.';

  // Setup and validation share the staging area, the device probe and the installed files, so only one
  // runs at a time. The refusal sends no progress event: the running operation owns that channel.
  function rejectConcurrentParakeetOperation() {
    if (parakeetSetupControllers.size === 0) return null;
    return {
      ok: false,
      code: 'PARAKEET_SETUP_BUSY',
      message: SPEECH_ENGINE_BUSY_MESSAGE,
    };
  }

  function clampProgressPercent(value) {
    if (value == null || value === '' || !Number.isFinite(Number(value))) {
      return null;
    }
    return Math.max(0, Math.min(100, Math.round(Number(value))));
  }

  function sendEngineProgress(operationId, phase, extra = {}) {
    const existing = parakeetSetupSnapshots.get(operationId);
    const isTerminal = phase === 'completed' || phase === 'cancelled' || phase === 'error';
    const downloadedBytes = extra.downloadedBytes || 0;
    const totalBytes = extra.totalBytes || 0;
    let percent = clampProgressPercent(extra.percent);
    if (percent === null) {
      if (phase === 'completed') {
        percent = 100;
      } else if (totalBytes > 0) {
        percent = clampProgressPercent((downloadedBytes / totalBytes) * 100);
      } else if (existing && Number.isFinite(existing.percent)) {
        percent = clampProgressPercent(existing.percent);
      }
    }
    const payload = {
      engine: existing?.engine || ENGINE_QWEN3_ASR,
      ...(existing?.label ? { label: existing.label } : {}),
      ...(extra.modelId || existing?.modelId ? { modelId: extra.modelId || existing.modelId } : {}),
      operationId,
      ...(existing?.operation ? { operation: existing.operation } : {}),
      phase,
      downloadedBytes,
      totalBytes,
      ...(percent !== null ? { percent } : {}),
      ...(Number.isFinite(extra.speedBytesPerSec) && extra.speedBytesPerSec >= 0
        ? { speedBytesPerSec: Math.round(extra.speedBytesPerSec) }
        : {}),
      ...(Number.isFinite(extra.etaSeconds) && extra.etaSeconds >= 0
        ? { etaSeconds: Math.round(extra.etaSeconds) }
        : {}),
      ...(extra.status ? { status: extra.status } : {}),
      ...(extra.code ? { code: extra.code } : {}),
      ...(extra.message ? { message: extra.message } : {}),
      ...readResumeFields(extra),
    };
    if (isTerminal) {
      parakeetSetupSnapshots.delete(operationId);
    } else if (existing) {
      const controller = parakeetSetupControllers.get(operationId);
      const isCancelling = existing.status === 'cancelling' || Boolean(controller?.signal?.aborted);
      parakeetSetupSnapshots.set(operationId, {
        ...withoutResumeFields(existing),
        phase,
        status: isCancelling ? 'cancelling' : 'active',
        cancellable: !isCancelling,
        downloadedBytes: payload.downloadedBytes,
        totalBytes: payload.totalBytes,
        ...(percent !== null ? { percent } : {}),
        speedBytesPerSec: payload.speedBytesPerSec ?? null,
        etaSeconds: payload.etaSeconds ?? null,
        ...readResumeFields(extra),
        updatedAt: Date.now(),
      });
    }
    sendToRenderer('transcription-engine-setup-progress', payload);
  }

  function rejectConcurrentQwen3AsrOperation() {
    if (parakeetSetupControllers.size === 0) return null;
    return {
      ok: false,
      engine: ENGINE_QWEN3_ASR,
      code: 'QWEN3_ASR_SETUP_BUSY',
      message: SPEECH_ENGINE_BUSY_MESSAGE,
    };
  }

  function assertQwen3AsrOperationAllowed(cancelSignal, operation) {
    if (cancelSignal && cancelSignal.aborted) {
      throw createQwen3AsrError(`Qwen3-ASR ${operation} was canceled.`, 'AI_ADDON_SETUP_CANCELLED');
    }
    if (isQuitCommitted()) {
      throw createQwen3AsrError(`Qwen3-ASR ${operation} was skipped because the app is quitting.`, 'QUIT_IN_PROGRESS');
    }
  }


  /**
   * An answer to the page, for the four handlers below: only from our own page, and with the small files of the language
   * check in every size.
   */
  const answerPage = (answer) => async (event, options = {}) => {
    assertTrustedRendererSender(event);
    return languageDetector.addTo(await answer(options && typeof options === 'object' ? options : {}));
  };

  /** The last step of a set-up or Repair. The model is ready by then, and nothing that happens here changes that. */
  const addLanguageDetector = (operationId, cancelSignal, sendProgress) => languageDetector.install({
    operationId, cancelSignal, isQuitCommitted,
    onProgress: () => sendProgress(operationId, 'downloading', { percent: 99 }),
  });

  const tinyAsr = createTinyAsrSetupHandlers(context, {
    busyMessage: SPEECH_ENGINE_BUSY_MESSAGE, describeSetupFailure, runInGpuSlot, sendEngineProgress, addLanguageDetector,
  });

  ipcMain.handle('get-transcription-engine-status', answerPage(async (opts) => {
    if (opts.engine === ENGINE_QWEN3_ASR) {
      return getQwen3AsrEngineStatus(opts);
    }
    if (opts.engine === ENGINE_TINYASR) {
      return tinyAsr.getStatus(opts);
    }
    const rejected = requireParakeetEngine(opts);
    if (rejected) {
      return rejected;
    }
    // Passive checks skip storage sizes and may reuse the last answer. Settings asks for sizes: read
    // the disk again, and drop the cached answer so passive checks agree with what Settings shows.
    const passive = opts.includeStorage === false;
    if (!passive) {
      invalidateParakeetStatusCache();
    }
    return getParakeetStatus({ ...parakeetTargetOptions(opts), useCache: passive });
  }));

  async function setupQwen3AsrEngine(opts) {
    if (isStoreDistributionMode()) {
      return {
        ok: false,
        engine: ENGINE_QWEN3_ASR,
        code: STORE_RUNTIME_DOWNLOAD_DISABLED,
        message: QWEN3_ASR_STORE_DISABLED_REASON,
      };
    }
    if (isQuitCommitted()) {
      return {
        ok: false,
        engine: ENGINE_QWEN3_ASR,
        code: 'QUIT_IN_PROGRESS',
        message: 'Qwen3-ASR setup was skipped because the app is quitting.',
      };
    }
    const busy = rejectConcurrentQwen3AsrOperation();
    if (busy) {
      return busy;
    }
    const modelId = (typeof opts.modelId === 'string' && opts.modelId.trim())
      ? opts.modelId.trim()
      : QWEN3_ASR_DEFAULT_MODEL_ID;
    const device = (typeof opts.device === 'string' && opts.device.trim())
      ? opts.device.trim()
      : null;
    const operationId = crypto.randomUUID();
    const operation = (opts.repair === true || opts.operation === 'repair') ? 'repair' : 'install';
    const controller = new AbortController();
    const startedAt = Date.now();
    parakeetSetupControllers.set(operationId, controller);
    parakeetSetupSnapshots.set(operationId, {
      id: `qwen3-asr:${modelId}`,
      source: ENGINE_QWEN3_ASR,
      feature: ENGINE_QWEN3_ASR,
      engine: ENGINE_QWEN3_ASR,
      modelId,
      operationId,
      operation,
      phase: 'downloading',
      status: 'active',
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBytesPerSec: null,
      etaSeconds: null,
      cancellable: true,
      startedAt,
      updatedAt: startedAt,
    });
    try {
      const hasCuda13 = await detectHasCuda13({ allowLiveProbe: true, cancelSignal: controller.signal });
      const cpuSupportsAvx2 = await resolveCpuAvx2Support();
      const setupResult = await setupQwen3AsrImplementation({
        userDataDir: app.getPath('userData'),
        modelId,
        device: device || resolveDefaultQwen3AsrDeviceSync({ hasCuda13, cpuSupportsAvx2 }),
        platform: process.platform,
        arch: process.arch,
        totalRamBytes: typeof os.totalmem === 'function' ? os.totalmem() : null,
        freeRamBytes: typeof os.freemem === 'function' ? os.freemem() : null,
        cpuSupportsAvx2,
        hasCuda13,
        distributionMode,
        operationId,
        cancelSignal: controller.signal,
        isQuitCommitted,
        runSmokeValidation: ({ modelDir, executablePath, modelId: smokeModelId, device: smokeDevice, cancelSignal }) =>
          runWallClockComputeAction({
            timeoutMs: AI_COMPUTE_TIMEOUT_MS.addonValidation,
            label: 'Qwen3-ASR setup validation',
            terminateProcess: terminateProcessBestEffort,
            action: (registerProcess) => runQwen3AsrBootstrapValidate({
              runtimeBin: executablePath,
              modelPath: resolveQwen3AsrModelFilePath(modelDir, getQwen3AsrModelSpec(smokeModelId)),
              modelId: smokeModelId,
              device: smokeDevice,
              cancelSignal,
              registerProcess,
            }),
          }),
        runPromotion: ({ cancelSignal, onWaiting, action }) => runInGpuSlot({
          cancelSignal, onWaiting, action, assertAllowed: () => assertQwen3AsrOperationAllowed(cancelSignal, 'setup'),
        }),
        downloader: downloadKept,
        fsModule: fs,
        onProgress: (progress) => {
          if (!progress || progress.phase === 'ready') {
            return;
          }
          sendEngineProgress(operationId, progress.phase || 'downloading', {
            modelId: progress.modelId || modelId,
            downloadedBytes: progress.downloadedBytes || 0,
            totalBytes: progress.totalBytes || 0,
            percent: progress.percent,
            speedBytesPerSec: progress.speedBytesPerSec,
            etaSeconds: progress.etaSeconds,
            ...readResumeFields(progress),
            message: progress.message,
          });
        },
      });
      await addLanguageDetector(operationId, controller.signal, sendEngineProgress);
      const updatedStatus = await getQwen3AsrEngineStatus({
        modelId: setupResult?.modelId || modelId,
        device: setupResult?.device || device,
        includeStorage: true,
      });
      sendEngineProgress(operationId, 'completed', {
        modelId: setupResult?.modelId || modelId,
        percent: 100,
        status: updatedStatus.status || 'ready',
      });
      return {
        ...updatedStatus,
        ok: true,
        operationId,
        modelId: setupResult?.modelId || modelId,
        runtimeId: setupResult?.runtimeId || updatedStatus.runtimeId,
        device: setupResult?.device || updatedStatus.device,
      };
    } catch (error) {
      const { isCancelled, code } = describeSetupFailure(error, controller, 'QWEN3_ASR_ARTIFACT_INVALID');
      sendEngineProgress(operationId, isCancelled ? 'cancelled' : 'error', {
        modelId,
        code,
        message: error.message,
      });
      return {
        ok: false,
        engine: ENGINE_QWEN3_ASR,
        modelId,
        operationId,
        code,
        message: error.message,
        ...spaceNumbers(error),
      };
    } finally {
      parakeetSetupControllers.delete(operationId);
      parakeetSetupSnapshots.delete(operationId);
    }
  }

  async function setupParakeetEngine(opts) {
    if (isQuitCommitted()) {
      return {
        ok: false,
        code: 'QUIT_IN_PROGRESS',
        message: 'Parakeet setup was skipped because the app is quitting.',
      };
    }
    const busy = rejectConcurrentParakeetOperation();
    if (busy) {
      return busy;
    }
    const operationId = crypto.randomUUID();
    const operation = opts.operation === 'repair' ? 'repair' : 'install';
    const controller = new AbortController();
    const startedAt = Date.now();
    parakeetSetupControllers.set(operationId, controller);
    parakeetSetupSnapshots.set(operationId, {
      id: 'parakeet',
      source: 'parakeet',
      operationId,
      operation,
      phase: 'downloading',
      status: 'active',
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: null,
      etaSeconds: null,
      cancellable: true,
      startedAt,
      updatedAt: startedAt,
    });
    invalidateParakeetProbeCache();
    try {
      const status = await setupParakeetImplementation({
        ...parakeetTargetOptions(opts),
        operationId,
        operation,
        ...(opts.acceptedDownload && typeof opts.acceptedDownload === 'object'
          ? { acceptedDownload: { model: opts.acceptedDownload.model, vad: opts.acceptedDownload.vad } }
          : {}),
        cancelSignal: controller.signal,
        downloader: downloadKept,
        emitProgress: (progress) => sendParakeetProgress(operationId, progress.phase, {
          downloadedBytes: progress.downloadedBytes || 0,
          totalBytes: progress.totalBytes || 0,
          speedBytesPerSec: progress.speedBytesPerSec,
          etaSeconds: progress.etaSeconds,
          ...readResumeFields(progress),
        }),
        materializeRuntime: materializeParakeetRuntime,
        probeDevice: probeParakeetDevice,
        checkDeviceEligibility: checkParakeetDeviceEligibility,
        isQuitCommitted,
        runValidationAndPromotion: ({ cancelSignal, onWaiting, action }) => runInGpuSlot({
          cancelSignal, onWaiting, action, assertAllowed: () => assertParakeetOperationAllowed(cancelSignal, 'setup'),
        }),
      });
      await addLanguageDetector(operationId, controller.signal, sendParakeetProgress);
      sendParakeetProgress(operationId, 'completed', { status: status?.status || 'ready' });
      return { ...status, operationId };
    } catch (error) {
      const { isCancelled, code } = describeSetupFailure(error, controller, 'PARAKEET_ARTIFACT_INVALID');
      // A question for the person is no failure, so no list keeps one for it.
      const hasEndedQuietly = isCancelled || code === 'PARAKEET_DOWNLOAD_CONSENT_REQUIRED';
      sendParakeetProgress(operationId, hasEndedQuietly ? 'cancelled' : 'error', {
        code,
        message: error.message,
      });
      return {
        ok: false,
        operationId,
        code,
        message: error.message,
        ...(error && error.downloadFacts ? { downloadFacts: error.downloadFacts } : {}),
        ...spaceNumbers(error),
      };
    } finally {
      parakeetSetupControllers.delete(operationId);
      parakeetSetupSnapshots.delete(operationId);
      invalidateParakeetProbeCache();
    }
  }

  async function setUpEngine(opts) {
    if (opts.engine === ENGINE_QWEN3_ASR) {
      return await setupQwen3AsrEngine(opts);
    }
    if (opts.engine === ENGINE_TINYASR) {
      return await tinyAsr.setUp(opts);
    }
    const rejected = requireParakeetEngine(opts);
    if (rejected) {
      return rejected;
    }
    return await setupParakeetEngine(opts);
  }

  ipcMain.handle('setup-transcription-engine', answerPage(async (opts) => {
    const answer = await keepAwake(setUpEngine(opts));
    // One that was refused has no ID. A pause and a question for the person are no failures.
    if (answer.operationId && !['AI_ADDON_SETUP_CANCELLED', 'PARAKEET_DOWNLOAD_CONSENT_REQUIRED'].includes(answer.code)) {
      reportWork('download', { id: [opts.engine, opts.modelId].filter(Boolean).join(':'), failed: answer.ok === false });
    }
    return answer;
  }));

  ipcMain.handle('cancel-transcription-engine-setup', async (event, options = {}) => {
    assertTrustedRendererSender(event);
    const opts = options && typeof options === 'object' ? options : {};
    let targetOperationId = typeof opts.operationId === 'string' && opts.operationId.trim()
      ? opts.operationId.trim()
      : null;
    if (!targetOperationId && parakeetSetupControllers.size > 0) {
      const requestedEngine = typeof opts.engine === 'string' && opts.engine.trim()
        ? opts.engine.trim()
        : null;
      for (const [opId] of parakeetSetupControllers.entries()) {
        if (!requestedEngine) {
          targetOperationId = opId;
          break;
        }
        const snap = parakeetSetupSnapshots.get(opId);
        if (snap && (snap.engine === requestedEngine || snap.source === requestedEngine)) {
          targetOperationId = opId;
          break;
        }
      }
    }
    const controller = targetOperationId ? parakeetSetupControllers.get(targetOperationId) : null;
    const snapshot = targetOperationId ? parakeetSetupSnapshots.get(targetOperationId) : null;
    if (snapshot) {
      snapshot.status = 'cancelling';
      snapshot.cancellable = false;
      snapshot.updatedAt = Date.now();
    }
    if (controller) {
      controller.abort();
    }
    return { ok: true, operationId: targetOperationId || opts.operationId || null };
  });

  async function validateQwen3AsrEngine(opts) {
    if (isStoreDistributionMode()) {
      return {
        ok: false,
        engine: ENGINE_QWEN3_ASR,
        code: STORE_RUNTIME_DOWNLOAD_DISABLED,
        message: QWEN3_ASR_STORE_DISABLED_REASON,
      };
    }
    if (isQuitCommitted()) {
      return {
        ok: false,
        engine: ENGINE_QWEN3_ASR,
        code: 'QUIT_IN_PROGRESS',
        message: 'Qwen3-ASR validation was skipped because the app is quitting.',
      };
    }
    const busy = rejectConcurrentQwen3AsrOperation();
    if (busy) {
      return busy;
    }
    const modelId = (typeof opts.modelId === 'string' && opts.modelId.trim())
      ? opts.modelId.trim()
      : QWEN3_ASR_DEFAULT_MODEL_ID;
    const device = (typeof opts.device === 'string' && opts.device.trim())
      ? opts.device.trim()
      : null;
    const operationId = crypto.randomUUID();
    const controller = new AbortController();
    const startedAt = Date.now();
    parakeetSetupControllers.set(operationId, controller);
    parakeetSetupSnapshots.set(operationId, {
      id: `qwen3-asr:${modelId}`,
      source: ENGINE_QWEN3_ASR,
      feature: ENGINE_QWEN3_ASR,
      engine: ENGINE_QWEN3_ASR,
      modelId,
      operationId,
      operation: 'validate',
      phase: 'waiting-for-validation',
      status: 'active',
      downloadedBytes: 0,
      totalBytes: 0,
      percent: 0,
      speedBytesPerSec: null,
      etaSeconds: null,
      cancellable: true,
      startedAt,
      updatedAt: startedAt,
    });
    sendEngineProgress(operationId, 'waiting-for-validation', { modelId, percent: 0 });
    try {
      const validationResult = await runInGpuSlot({
        cancelSignal: controller.signal,
        assertAllowed: () => assertQwen3AsrOperationAllowed(controller.signal, 'validation'),
        action: async () => {
          sendEngineProgress(operationId, 'validating', { modelId, percent: 50 });
          const hasCuda13 = await detectHasCuda13({ allowLiveProbe: true, cancelSignal: controller.signal });
          const cpuSupportsAvx2 = await resolveCpuAvx2Support();
          const fileCheck = await validateQwen3AsrImplementation({
            userDataDir: app.getPath('userData'),
            modelId,
            device: device || resolveDefaultQwen3AsrDeviceSync({ hasCuda13, cpuSupportsAvx2 }),
            platform: process.platform,
            arch: process.arch,
            cpuSupportsAvx2,
            hasCuda13,
            distributionMode,
            cancelSignal: controller.signal,
            fsModule: fs,
          });
          if (!fileCheck || !fileCheck.ok) {
            throw createQwen3AsrError(
              (fileCheck && fileCheck.message) || 'Qwen3-ASR validation failed.',
              (fileCheck && fileCheck.code) || 'QWEN3_ASR_ARTIFACT_INVALID',
            );
          }
          assertQwen3AsrOperationAllowed(controller.signal, 'validation');
          const modelSpec = getQwen3AsrModelSpec(fileCheck.modelId || modelId);
          const modelPath = resolveQwen3AsrModelFilePath(fileCheck.modelDir, modelSpec);
          const runtimeBin = fileCheck.executablePath;
          const bootstrapResult = await runWallClockComputeAction({
            timeoutMs: AI_COMPUTE_TIMEOUT_MS.addonValidation,
            label: 'Qwen3-ASR validation',
            terminateProcess: terminateProcessBestEffort,
            action: (registerProcess) => runQwen3AsrBootstrapValidate({
              runtimeBin,
              modelPath,
              modelId: fileCheck.modelId || modelId,
              device: fileCheck.device || device || 'cpu',
              cancelSignal: controller.signal,
              registerProcess,
            }),
          });
          return { fileCheck, bootstrapResult };
        },
      });
      const updatedStatus = await getQwen3AsrEngineStatus({
        modelId: validationResult.fileCheck.modelId || modelId,
        device: validationResult.fileCheck.device || device,
        includeStorage: true,
      });
      sendEngineProgress(operationId, 'completed', {
        modelId: validationResult.fileCheck.modelId || modelId,
        status: updatedStatus.status || 'ready',
      });
      return {
        ...updatedStatus,
        ok: true,
        operationId,
        validation: validationResult.bootstrapResult,
      };
    } catch (error) {
      const { isCancelled, code } = describeSetupFailure(error, controller, 'QWEN3_ASR_RUNTIME_INVALID');
      sendEngineProgress(operationId, isCancelled ? 'cancelled' : 'error', {
        modelId,
        code,
        message: error.message,
      });
      return {
        ok: false,
        engine: ENGINE_QWEN3_ASR,
        modelId,
        operationId,
        code,
        message: error.message,
        ...spaceNumbers(error),
      };
    } finally {
      parakeetSetupControllers.delete(operationId);
      parakeetSetupSnapshots.delete(operationId);
    }
  }

  async function validateParakeetEngine(opts) {
    if (isQuitCommitted()) {
      return {
        ok: false,
        code: 'QUIT_IN_PROGRESS',
        message: 'Parakeet validation was skipped because the app is quitting.',
      };
    }
    const busy = rejectConcurrentParakeetOperation();
    if (busy) {
      return busy;
    }
    const operationId = crypto.randomUUID();
    const controller = new AbortController();
    const startedAt = Date.now();
    parakeetSetupControllers.set(operationId, controller);
    parakeetSetupSnapshots.set(operationId, {
      id: 'parakeet',
      source: 'parakeet',
      operationId,
      operation: 'validate',
      phase: 'waiting-for-validation',
      status: 'active',
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: null,
      etaSeconds: null,
      cancellable: true,
      startedAt,
      updatedAt: startedAt,
    });
    invalidateParakeetProbeCache();
    sendParakeetProgress(operationId, 'waiting-for-validation');
    try {
      const status = await runInGpuSlot({
        cancelSignal: controller.signal,
        assertAllowed: () => assertParakeetOperationAllowed(controller.signal, 'validation'),
        action: async () => {
          sendParakeetProgress(operationId, 'validating');
          return validateParakeetImplementation({
            ...parakeetTargetOptions(opts),
            probeDevice: probeParakeetDevice,
            cancelSignal: controller.signal,
            isQuitCommitted,
          });
        },
      });
      sendParakeetProgress(operationId, 'completed', { status: status?.status || 'ready' });
      return { ...status, operationId };
    } catch (error) {
      const { isCancelled, code } = describeSetupFailure(error, controller, 'PARAKEET_ARTIFACT_INVALID');
      sendParakeetProgress(operationId, isCancelled ? 'cancelled' : 'error', {
        code,
        message: error.message,
      });
      return {
        ok: false,
        operationId,
        code,
        message: error.message,
      };
    } finally {
      parakeetSetupControllers.delete(operationId);
      parakeetSetupSnapshots.delete(operationId);
      invalidateParakeetProbeCache();
    }
  }

  ipcMain.handle('validate-transcription-engine', answerPage(async (opts) => {
    if (opts.engine === ENGINE_QWEN3_ASR) {
      return await validateQwen3AsrEngine(opts);
    }
    if (opts.engine === ENGINE_TINYASR) {
      return await tinyAsr.validate(opts);
    }
    const rejected = requireParakeetEngine(opts);
    if (rejected) {
      return rejected;
    }
    return await validateParakeetEngine(opts);
  }));

  ipcMain.handle('remove-transcription-engine', answerPage(async (opts) => {
    if (opts.engine === ENGINE_TINYASR) {
      return await tinyAsr.remove(opts);
    }
    if (opts.engine === ENGINE_QWEN3_ASR) {
      if (isQuitCommitted()) {
        return {
          ok: false,
          engine: ENGINE_QWEN3_ASR,
          code: 'QUIT_IN_PROGRESS',
          message: 'Qwen3-ASR removal was skipped because the app is quitting.',
        };
      }
      if (hasPendingAiComputeWork() || parakeetSetupControllers.size > 0) {
        return {
          ok: false,
          engine: ENGINE_QWEN3_ASR,
          code: 'QWEN3_ASR_SETUP_BUSY',
          message: 'Wait for active transcription or setup work to finish before removing Qwen3-ASR.',
        };
      }
      try {
        const removed = await enqueueAiComputeAction(async () => {
          if (isQuitCommitted()) {
            throw createQwen3AsrError(
              'Qwen3-ASR removal was skipped because the app is quitting.',
              'QUIT_IN_PROGRESS',
            );
          }
          return removeQwen3AsrImplementation({
            userDataDir: app.getPath('userData'),
            modelId: (typeof opts.modelId === 'string' && opts.modelId.trim()) ? opts.modelId.trim() : null,
            fsModule: fs,
          });
        });
        languageDetector.removeWhenUnused();
        const updatedStatus = await getQwen3AsrEngineStatus({ includeStorage: true });
        return {
          ...updatedStatus,
          ok: true,
          removedModels: removed?.removedModels || [],
          removedRuntimes: Boolean(removed?.removedRuntimes),
        };
      } catch (error) {
        return {
          ok: false,
          engine: ENGINE_QWEN3_ASR,
          code: error.code || 'QWEN3_ASR_REMOVE_REFUSED',
          message: error.message,
        };
      }
    }
    const rejected = requireParakeetEngine(opts);
    if (rejected) {
      return rejected;
    }
    if (isQuitCommitted()) {
      return {
        ok: false,
        code: 'QUIT_IN_PROGRESS',
        message: 'Parakeet removal was skipped because the app is quitting.',
      };
    }
    invalidateParakeetProbeCache();
    try {
      // Making a copy for a faster start has the model files open. It is no work that removal is refused for.
      await stopBackgroundComputeAction();
      if (isQuitCommitted()) {
        return {
          ok: false,
          code: 'QUIT_IN_PROGRESS',
          message: 'Parakeet removal was skipped because the app is quitting.',
        };
      }
      const removed = await removeParakeet({
        ...parakeetTargetOptions(opts),
        hasPendingWork: () => hasPendingAiComputeWork() || parakeetSetupControllers.size > 0,
      });
      languageDetector.removeWhenUnused();
      return removed;
    } catch (error) {
      return { ok: false, code: error.code || 'PARAKEET_SETUP_BUSY', message: error.message };
    } finally {
      invalidateParakeetProbeCache();
    }
  }));
}

module.exports = { registerEngineSetupIpc };
