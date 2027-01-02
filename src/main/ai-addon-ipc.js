'use strict';

/**
 * AI add-on IPC service for the AvaNevis main process.
 *
 * Owns the separate `aiAddonActionQueue` (setup downloads — NOT the compute queue)
 * and `aiAddonSetupAbortControllers`. Registers status/setup/cancel/validate/remove
 * channels for diarization and summary. Runtime validators enqueue on the injected
 * compute-queue helpers.
 */

const {
  AI_ADDON_PROGRESS_CHANNEL,
  AI_ADDON_CANCEL_CODE,
  checkAiAddonSetupStatus: defaultCheckAiAddonSetupStatus,
  getSummaryArtifactPath,
  getSummaryRuntimeDir,
  removeDiarizationSetup,
  removeSummaryModel,
  setupDiarizationAddon,
  setupSummaryModel,
  validateDiarizationSetup,
  validateSummaryModel,
} = require('../ai-addon-setup');
const { hideLocalPaths, readResumeFields } = require('../ai-addon/progress-events');
const {
  validateSummaryModelRemovalRequest,
} = require('../ai-addon/summary-setup');
const {
  buildSummaryRuntimeEnv: defaultBuildSummaryRuntimeEnv,
  checkSummaryRuntimeCache,
  loadManifest,
  setDefaultSummaryModel,
} = require('../ai-addon/manifest-store');
const {
  getDiarizationAvailability,
  getKnownSummaryModelById,
  getModelById,
  getRetiredSummaryModelById,
  getSummaryAvailability,
  getSummaryArtifactForPlatform,
  getSummaryRuntimeArtifactForPlatform,
  getSummaryRuntimeCudaMajor,
  resolveModelId,
} = require('../ai-addon-state');
const { withSummaryKvCacheType } = require('../ai-addon/summary-kv-cache');
const { getSummaryModelFit } = require('../ai-addon/summary-device-fit');
const { managedLinuxCudaRuntimeExists } = require('../main-process/linux-cuda-runtime-helpers');
const {
  parseAiBackendProgressLine,
  AI_COMPUTE_TIMEOUT_MS,
  runWallClockComputeAction,
  createCancellableProcessRegistrar,
  splitBufferedLines,
  buildClearedHuggingFaceTokenEnv,
} = require('../main-process-helpers');
const { createAsyncActionQueue } = require('./ai-compute-queue');
const {
  buildSpeakrsSpawnEnv,
  getPackagedSpeakrsCliPreflightError,
  resolveSpawnDiarizationEngine,
} = require('../ai-addon/manifest-store');
const { SPEAKRS_DIARIZATION_ENGINES } = require('../ai-addon/speakrs-pack-spec');

/**
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {typeof import('path')} deps.path
 * @param {typeof import('fs')} deps.fs
 * @param {object} deps.pythonConfig
 * @param {Function} deps.spawnTrackedPython
 * @param {Function} deps.appendSpawnLogBuffer
 * @param {Function} deps.sendToRenderer
 * @param {Function} deps.getSafeStorage
 * @param {Function} deps.assertTrustedRendererSender
 * @param {Function} deps.buildCudaRuntimeEnv
 * @param {Function} deps.createAbortableComputeAction
 * @param {Function} deps.terminateProcessBestEffort
 * @param {Function} deps.buildManagedDiarizationValidationArgs
 * @param {Function} deps.buildSummaryArgs
 * @param {Function} deps.summarizeDiarizationError
 * @param {Function} deps.summarizeSummaryValidationError
 * @param {{ enqueue: Function, drain: Function, hasPendingWork: Function }} [deps.aiAddonActionQueue]
 * @param {Function} [deps.hasPendingAiComputeWork]
 * @param {Function} [deps.hasPendingGpuResourceWork]
 * @param {Function} [deps.enqueueGpuExclusiveRemovalAction]
 * @param {Function} [deps.isQuitCommitted]
 * @param {Function} [deps.reportWork] - is told of a set-up that ended; see work-notices.js
 */
function createAiAddonIpc(deps) {
  const {
    app,
    path,
    fs,
    pythonConfig,
    spawnTrackedPython,
    spawnSummaryPython = spawnTrackedPython,
    ensureSummaryProcessExited = async () => {},
    appendSpawnLogBuffer,
    sendToRenderer,
    assertTrustedRendererSender,
    buildCudaRuntimeEnv,
    buildSummaryRuntimeEnv = defaultBuildSummaryRuntimeEnv,
    createAbortableComputeAction,
    terminateProcessBestEffort,
    buildManagedDiarizationValidationArgs,
    buildSummaryArgs,
    summarizeDiarizationError,
    summarizeSummaryValidationError,
    aiAddonActionQueue: injectedAiAddonActionQueue,
    checkAiAddonSetupStatus = defaultCheckAiAddonSetupStatus,
    hasPendingAiComputeWork = () => false,
    hasPendingGpuResourceWork = () => false,
    enqueueGpuResourceAction = (action) => action(),
    enqueueGpuExclusiveRemovalAction = (action) => action(),
    isQuitCommitted = () => false,
    resolveSpeakrsCliPath = null,
    resourcesPath = process.resourcesPath,
    distributionMode = null,
    getSystemCudaDllDirs = () => [],
    getCachedCudaStatus = () => null,
    resolveCudaStatusForTranscription = null,
    // Linux Summaries & Chat CUDA 13 gate (H-6); separate from the managed
    // CUDA 12 status above, which Speaker ID admission keeps reading.
    getCachedSummaryCudaStatus = () => null,
    resolveSummaryCudaStatus = null,
    getSummaryDeviceMemory = async () => null,
    getResidentSummaryModelState = () => null,
    releaseSummaryModel = async () => ensureSummaryProcessExited(),
    runExclusiveSummaryMutation = (action) => action(),
    getExtraActiveDownloadsSnapshots = () => [],
    reportWork = () => {},
  } = deps;

  const aiAddonActionQueue = injectedAiAddonActionQueue || createAsyncActionQueue();
  const enqueueAiAddonAction = aiAddonActionQueue.enqueue;
  const aiAddonSetupAbortControllers = new Map();
  const activeAiAddonDownloads = new Map();
  // Features whose running check has no abort controller, so it cannot be cancelled.
  const uncancellableChecks = new Set();

  function isTerminalAiAddonProgressPayload(payload) {
    if (!payload || typeof payload !== 'object') return false;
    const phase = String(payload.phase || '');
    const status = String(payload.status || '');
    return phase === 'cancelled'
      || phase === 'canceled'
      || phase === 'error'
      || phase === 'notConfigured'
      || phase === 'unsupported'
      || phase === 'completed'
      || phase === 'ready'
      || status === 'ready'
      || status === 'error'
      || status === 'notConfigured'
      || status === 'unsupported';
  }

  function createAvailabilityError(availability, fallbackMessage) {
    const error = new Error(availability?.reason || fallbackMessage);
    if (availability?.gpuNotRead === true) {
      error.gpuNotRead = true;
    }
    return error;
  }

  function createAiAddonCancelError(message = 'AI add-on setup was canceled.') {
    const error = new Error(message);
    error.name = 'AbortError';
    error.code = AI_ADDON_CANCEL_CODE;
    return error;
  }

  // What the run reported last. Setup reports most failures and cancellations as progress events and
  // still resolves with the add-on status, so callers read the result of the run from this.
  function buildSetupOutcome(payload) {
    if (!payload) return null;
    const phase = String(payload.phase || '');
    const status = String(payload.status || '');
    let state = 'ready';
    if (phase === 'cancelled' || phase === 'canceled') {
      state = 'cancelled';
    } else if (['error', 'unsupported', 'notConfigured'].some((value) => phase === value || status === value)) {
      state = 'error';
    }
    return {
      state,
      modelId: typeof payload.modelId === 'string' && payload.modelId.trim() ? payload.modelId.trim() : null,
      message: typeof payload.message === 'string' ? payload.message : '',
    };
  }

  function withSetupOutcome(result, controller) {
    const setupOutcome = buildSetupOutcome(controller.lastTerminalProgress);
    return setupOutcome && result && typeof result === 'object' && !Array.isArray(result)
      ? { ...result, setupOutcome }
      : result;
  }

  function emitAiAddonProgress(progress) {
    let payload = progress;
    if (payload && (payload.feature === 'diarization' || payload.feature === 'summary')) {
      const feature = payload.feature;
      const operation = activeAiAddonDownloads.get(feature)?.operation
        || (uncancellableChecks.has(feature) ? 'validate' : null);
      if (operation) payload = { ...payload, operation };
      if (isTerminalAiAddonProgressPayload(payload)) {
        activeAiAddonDownloads.delete(feature);
        const controller = aiAddonSetupAbortControllers.get(feature);
        if (controller) controller.lastTerminalProgress = payload;
      } else if (aiAddonSetupAbortControllers.has(feature)) {
        const current = activeAiAddonDownloads.get(feature);
        const now = Date.now();
        const controller = aiAddonSetupAbortControllers.get(feature);
        const isCancelling = Boolean(
          (current && current.status === 'cancelling')
          || (controller && controller.signal && controller.signal.aborted),
        );
        activeAiAddonDownloads.set(feature, {
          id: feature,
          source: feature,
          feature,
          modelId: (typeof payload.modelId === 'string' && payload.modelId.trim())
            ? payload.modelId.trim()
            : (current ? current.modelId : null),
          operation: current ? current.operation : 'setup',
          phase: String(payload.phase || (current ? current.phase : 'downloading')),
          status: isCancelling ? 'cancelling' : 'active',
          percent: Number.isFinite(payload.percent) ? payload.percent : (current ? current.percent : null),
          downloadedBytes: Number.isFinite(payload.downloadedBytes) ? payload.downloadedBytes : (current ? current.downloadedBytes : null),
          totalBytes: Number.isFinite(payload.totalBytes) && payload.totalBytes > 0 ? payload.totalBytes : (current ? current.totalBytes : null),
          speedBytesPerSec: Number.isFinite(payload.speedBytesPerSec) ? payload.speedBytesPerSec : null,
          etaSeconds: Number.isFinite(payload.etaSeconds) ? payload.etaSeconds : null,
          ...readResumeFields(payload),
          message: typeof payload.message === 'string' && payload.message.trim()
            ? payload.message
            : (current ? current.message : ''),
          cancellable: !isCancelling && !(controller && controller.committed),
          knownToRenderer: true,
          snapshotServed: Boolean(current && current.snapshotServed),
          startedAt: current ? current.startedAt : now,
          updatedAt: now,
        });
      }
    }
    sendToRenderer(AI_ADDON_PROGRESS_CHANNEL, payload);
  }

  function runCancellableAiAddonSetup(feature, action, meta = {}) {
    if (aiAddonSetupAbortControllers.has(feature)) {
      return Promise.reject(new Error(`${feature === 'summary' ? 'Summary model' : 'Speaker Identification'} setup is already running.`));
    }

    const controller = new AbortController();
    aiAddonSetupAbortControllers.set(feature, controller);
    const startedAt = Date.now();
    activeAiAddonDownloads.set(feature, {
      id: feature,
      source: feature,
      feature,
      modelId: typeof meta.modelId === 'string' && meta.modelId.trim() ? meta.modelId.trim() : null,
      operation: typeof meta.operation === 'string' && meta.operation.trim() ? meta.operation.trim() : 'setup',
      phase: typeof meta.phase === 'string' && meta.phase.trim() ? meta.phase.trim() : 'downloading',
      status: 'active',
      percent: null,
      downloadedBytes: null,
      totalBytes: null,
      speedBytesPerSec: null,
      etaSeconds: null,
      message: typeof meta.message === 'string' ? meta.message : '',
      cancellable: true,
      knownToRenderer: false,
      startedAt,
      updatedAt: startedAt,
    });

    const reportSetupEnd = (state) => {
      if (meta.operation !== 'validate' && state !== 'cancelled') {
        reportWork('download', { id: feature, failed: state === 'error' });
      }
    };

    return enqueueAiAddonAction(async () => {
      try {
        const result = await action(controller.signal, () => {
          controller.committed = true;
          const entry = activeAiAddonDownloads.get(feature);
          if (entry) {
            entry.cancellable = false;
            entry.updatedAt = Date.now();
          }
        });
        reportSetupEnd(buildSetupOutcome(controller.lastTerminalProgress)?.state || 'ready');
        return withSetupOutcome(result, controller);
      } catch (error) {
        const entry = activeAiAddonDownloads.get(feature);
        // A run the renderer already shows (live progress or a reload snapshot) always gets an end event.
        // A loaded model only needs the user to unload it, so that ends the run without a failure.
        const needsUnload = error?.code === 'SUMMARY_MODEL_LOADED_IN_MEMORY';
        const isCancelled = Boolean(needsUnload || error?.code === AI_ADDON_CANCEL_CODE || controller.signal.aborted);
        reportSetupEnd(isCancelled ? 'cancelled' : 'error');
        if (entry && (entry.snapshotServed || (entry.knownToRenderer && !needsUnload))) {
          emitAiAddonProgress({
            feature,
            ...(entry.modelId ? { modelId: entry.modelId } : {}),
            phase: isCancelled ? 'cancelled' : 'error',
            status: isCancelled ? 'notConfigured' : 'error',
            message: hideLocalPaths(error?.message || (isCancelled ? 'Setup was canceled.' : 'Setup failed.')),
          });
        }
        throw error;
      } finally {
        if (aiAddonSetupAbortControllers.get(feature) === controller) {
          aiAddonSetupAbortControllers.delete(feature);
          activeAiAddonDownloads.delete(feature);
        }
      }
    });
  }

  function cancelAiAddonSetup(feature) {
    const controller = aiAddonSetupAbortControllers.get(feature);
    if (!controller || controller.committed) {
      return { canceled: false, message: 'No setup download is currently running.' };
    }

    const entry = activeAiAddonDownloads.get(feature);
    if (entry) {
      entry.status = 'cancelling';
      entry.cancellable = false;
      entry.message = 'Canceling…';
      entry.updatedAt = Date.now();
    }

    controller.abort(createAiAddonCancelError());
    return { canceled: true };
  }

  function getActiveDownloadsSnapshot() {
    const items = [];
    for (const [feature, entry] of activeAiAddonDownloads.entries()) {
      const controller = aiAddonSetupAbortControllers.get(feature);
      if (!controller) continue;
      entry.snapshotServed = true;
      items.push({
        id: entry.id,
        source: entry.source,
        feature: entry.feature,
        modelId: entry.modelId,
        operation: entry.operation,
        phase: entry.phase,
        status: entry.status,
        percent: entry.percent,
        downloadedBytes: entry.downloadedBytes,
        totalBytes: entry.totalBytes,
        speedBytesPerSec: entry.speedBytesPerSec,
        etaSeconds: entry.etaSeconds,
        ...readResumeFields(entry),
        message: entry.message,
        cancellable: Boolean(entry.cancellable && !controller.committed),
        startedAt: entry.startedAt,
        updatedAt: entry.updatedAt,
      });
    }
    return items;
  }

  function getActiveDownloadsState() {
    const extra = typeof getExtraActiveDownloadsSnapshots === 'function'
      ? getExtraActiveDownloadsSnapshots()
      : [];
    const extraItems = Array.isArray(extra) ? extra : [];
    return {
      items: [...getActiveDownloadsSnapshot(), ...extraItems],
    };
  }

  function abortInFlightAiSetup(message = 'Local AI work was canceled because the app is quitting.') {
    for (const controller of aiAddonSetupAbortControllers.values()) {
      try {
        controller.abort(createAiAddonCancelError(message));
      } catch (error) {
        // Best effort abort.
      }
    }
  }

  function hasInFlightAiAddonSetup() {
    return aiAddonSetupAbortControllers.size > 0 || aiAddonActionQueue.hasPendingWork();
  }

  function getAiAddonRuntimeOptions(extra = {}) {
    return {
      userDataDir: app.getPath('userData'),
      platform: process.platform,
      arch: process.arch,
      emitProgress: emitAiAddonProgress,
      resourcesPath,
      distributionMode,
      cudaStatus: typeof getCachedCudaStatus === 'function'
        ? (getCachedCudaStatus() ?? getCachedCudaStatus({ allowStale: true }))
        : null,
      summaryCudaStatus: readCachedSummaryCudaStatus(),
      ...extra,
    };
  }

  let passiveCudaRefresh = null;
  let passiveSummaryCudaRefresh = null;

  function readCachedSummaryCudaStatus() {
    if (typeof getCachedSummaryCudaStatus !== 'function') return null;
    return getCachedSummaryCudaStatus() ?? getCachedSummaryCudaStatus({ allowStale: true }) ?? null;
  }

  async function probeLinuxSummaryCudaStatus({ registerProcess, cancelSignal } = {}) {
    if (process.platform !== 'linux' || process.arch !== 'x64') {
      return null;
    }
    if (typeof resolveSummaryCudaStatus !== 'function') {
      const error = new Error('Linux Summaries & Chat admission requires the CUDA 13 device check.');
      error.code = 'LINUX_CUDA_RESOLVER_UNAVAILABLE';
      throw error;
    }
    try {
      return await resolveSummaryCudaStatus({ registerProcess, cancelSignal });
    } catch (error) {
      if (cancelSignal?.aborted && error?.code === 'GPU_RUNTIME_ACTION_CANCELLED') {
        throw createAiAddonCancelError('Summaries & Chat setup was canceled.');
      }
      throw error;
    }
  }

  async function resolveSummaryCudaStatusForAddonStatus(checkDevice) {
    if (checkDevice && process.platform === 'linux' && process.arch === 'x64') {
      return enqueueGpuResourceAction(() => {
        if (isQuitCommitted()) throw new Error('Cannot check this computer while AvaNevis is quitting.');
        return runWallClockComputeAction({
          timeoutMs: AI_COMPUTE_TIMEOUT_MS.addonValidation,
          label: 'Summaries & Chat CUDA 13 check',
          terminateProcess: terminateProcessBestEffort,
          action: (registerProcess, { signal }) => probeLinuxSummaryCudaStatus({ registerProcess, cancelSignal: signal }),
        });
      });
    }
    return readCachedSummaryCudaStatus();
  }

  async function resolveCudaStatusForAddonStatus(checkDevice) {
    if (checkDevice && process.platform === 'linux' && process.arch === 'x64') {
      return enqueueGpuResourceAction(() => {
        if (isQuitCommitted()) throw new Error('Cannot check this computer while AvaNevis is quitting.');
        return runWallClockComputeAction({
          timeoutMs: AI_COMPUTE_TIMEOUT_MS.addonValidation,
          label: 'Summaries & Chat device check',
          terminateProcess: terminateProcessBestEffort,
          action: (registerProcess, { signal }) => resolveLinuxManagedCudaStatus({ registerProcess, cancelSignal: signal }),
        });
      });
    }
    // Passive status (Settings refresh, Generate Summary preflight) must not
    // wait behind transcription. Use the last runtime reading until an explicit check or compute admission.
    if (typeof getCachedCudaStatus === 'function') {
      return getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus();
    }
    return null;
  }

  // Linux Speaker ID is driver-only since H-7: it reads the same nvidia-smi
  // reading as Summaries & Chat (CUDA 13) and never the managed CUDA 12 tree.
  // Other platforms keep the cached runtime status they used before.
  async function resolveSpeakerIdGpuStatus({ registerProcess, cancelSignal } = {}) {
    if (process.platform !== 'linux') {
      return { cudaStatus: typeof getCachedCudaStatus === 'function' ? getCachedCudaStatus() : null };
    }
    const registrar = createCancellableProcessRegistrar({
      registerProcess,
      cancelSignal,
      terminateProcess: terminateProcessBestEffort,
      createCancelError: () => createAiAddonCancelError('Speaker Identification setup was canceled.'),
    });
    try {
      registrar.throwIfCancelled();
      const summaryCudaStatus = await probeLinuxSummaryCudaStatus({
        registerProcess: registrar.register,
        cancelSignal,
      });
      registrar.throwIfCancelled();
      return { summaryCudaStatus };
    } catch (error) {
      if (cancelSignal?.aborted && (error?.code === 'GPU_RUNTIME_ACTION_CANCELLED' || error?.code === AI_ADDON_CANCEL_CODE)) {
        throw createAiAddonCancelError('Speaker Identification setup was canceled.');
      }
      throw error;
    } finally {
      registrar.cleanup();
    }
  }

  // Legacy pre-H-6 Linux Summaries runtimes still read the managed CUDA 12
  // tree until Repair moves them to CUDA 13. Nothing installs that tree now.
  async function resolveLinuxManagedCudaStatus({ registerProcess, cancelSignal } = {}) {
    if (process.platform !== 'linux') {
      return typeof getCachedCudaStatus === 'function' ? getCachedCudaStatus() : null;
    }
    if (typeof resolveCudaStatusForTranscription !== 'function') {
      const error = new Error('Linux CUDA admission requires the live CUDA runtime resolver.');
      error.code = 'LINUX_CUDA_RESOLVER_UNAVAILABLE';
      throw error;
    }
    const registrar = createCancellableProcessRegistrar({
      registerProcess,
      cancelSignal,
      terminateProcess: terminateProcessBestEffort,
      createCancelError: () => createAiAddonCancelError('Speaker Identification setup was canceled.'),
    });
    try {
      registrar.throwIfCancelled();
      const status = await resolveCudaStatusForTranscription({
        registerProcess: registrar.register,
        cancelSignal,
      });
      registrar.throwIfCancelled();
      return status;
    } catch (error) {
      if (cancelSignal?.aborted && error?.code === 'GPU_RUNTIME_ACTION_CANCELLED') {
        throw createAiAddonCancelError('Speaker Identification setup was canceled.');
      }
      throw error;
    } finally {
      registrar.cleanup();
    }
  }

  function createRemovalBusyError(feature) {
    const label = feature === 'summary' ? 'summary model' : 'Speaker Identification setup';
    const error = new Error(`Wait for local AI work to finish before removing the ${label}.`);
    error.code = 'AI_ADDON_REMOVE_COMPUTE_BUSY';
    return error;
  }

  function createSetupBusyError() {
    const error = new Error('Wait for local AI work to finish before changing Speaker Identification setup.');
    error.code = 'AI_ADDON_SETUP_COMPUTE_BUSY';
    return error;
  }

  function createUnknownDiarizationEngineError() {
    const error = new Error('Unknown speaker engine.');
    error.code = 'UNKNOWN_DIARIZATION_ENGINE';
    return error;
  }

  function resolveRequestedDiarizationEngine(options = {}) {
    const rawEngine = typeof options.engine === 'string' ? options.engine.trim().toLowerCase() : '';
    const engine = rawEngine || 'speakrs';
    if (!SPEAKRS_DIARIZATION_ENGINES.includes(engine)) {
      throw createUnknownDiarizationEngineError();
    }
    return engine;
  }

  function createSummaryModelLoadedInMemoryError({ loadedModelId, loadedModelName } = {}) {
    const loadedLabel = loadedModelName || loadedModelId || 'A local model';
    const error = new Error(
      `${loadedLabel} is currently loaded in memory. Unload it to free graphics memory and continue. [SUMMARY_MODEL_LOADED_IN_MEMORY${loadedModelId ? `:${loadedModelId}` : ''}]`,
    );
    error.code = 'SUMMARY_MODEL_LOADED_IN_MEMORY';
    error.loadedModelId = loadedModelId || null;
    error.loadedModelName = loadedModelName || null;
    return error;
  }

  function isFitBlockedSolelyByLowAvailableVram(fit) {
    return Boolean(
      fit
      && fit.blocked !== true
      && fit.memoryType !== 'unified memory'
      && fit.minimumRuntimeBytes != null
      && fit.totalMemoryBytes != null
      && fit.totalMemoryBytes >= fit.minimumRuntimeBytes
      && fit.availableMemoryBytes != null
      && fit.availableMemoryBytes < fit.minimumRuntimeBytes,
    );
  }

  function resolveTargetSummaryModelId(requestedModelId) {
    if (requestedModelId) {
      return getKnownSummaryModelById(requestedModelId) ? requestedModelId : null;
    }
    const manifest = loadManifest({ userDataDir: app.getPath('userData'), fsModule: fs });
    const defaultId = manifest.summaryLibrary.defaultModelId;
    return defaultId && getKnownSummaryModelById(defaultId) ? defaultId : resolveModelId('summary', defaultId);
  }

  function attachResidentModelToDeviceMemory(deviceMemory) {
    if (!deviceMemory || typeof deviceMemory !== 'object') {
      return deviceMemory;
    }
    const resident = getResidentSummaryModelState();
    if (resident?.status === 'loaded') {
      return {
        ...deviceMemory,
        residentModelId: resident.modelId,
        residentModelName: resident.modelName,
      };
    }
    return deviceMemory;
  }

  async function assertNotBlockedByResidentSummaryModel({
    modelId,
    cudaStatus,
    summaryCudaStatus,
    deviceMemory,
    useInstalledRuntime = false,
  }) {
    const resident = getResidentSummaryModelState();
    if (!resident || resident.status !== 'loaded') return;
    const targetModelId = resolveTargetSummaryModelId(modelId);
    if (!targetModelId) return;
    const model = getKnownSummaryModelById(targetModelId);
    const artifact = getSummaryArtifactForPlatform(targetModelId, process.platform, process.arch);
    let runtimeArtifact = getSummaryRuntimeArtifactForPlatform(process.platform, process.arch, undefined, targetModelId);
    let runtimeCudaMajor = getSummaryRuntimeCudaMajor(runtimeArtifact);
    if (useInstalledRuntime) {
      const installed = await checkSummaryRuntimeCache({
        userDataDir: app.getPath('userData'),
        platform: process.platform,
        arch: process.arch,
        modelId: targetModelId,
        fsModule: fs,
        verifyChecksum: false,
        distributionMode,
        resourcesPath,
      });
      if (installed && installed.runtimeArtifact) {
        runtimeArtifact = installed.runtimeArtifact;
        runtimeCudaMajor = getSummaryRuntimeCudaMajor(installed.runtimeArtifact);
      }
    }
    const availability = getSummaryAvailability(process.platform, process.arch, {
      cudaStatus,
      summaryCudaStatus,
      distributionMode,
      ...(runtimeCudaMajor ? { runtimeCudaMajor } : {}),
    });
    const fit = getSummaryModelFit({
      model,
      artifact,
      availability,
      runtimeArtifact,
      deviceMemory,
      platform: process.platform,
    });
    if (isFitBlockedSolelyByLowAvailableVram(fit)) {
      throw createSummaryModelLoadedInMemoryError({
        loadedModelId: resident.modelId,
        loadedModelName: resident.modelName,
      });
    }
  }

  function assertSummaryModelActionCanRun(cancelSignal) {
    if (isQuitCommitted()) {
      const error = new Error('Cannot change the local model while AvaNevis is quitting.');
      error.code = 'QUIT_IN_PROGRESS';
      throw error;
    }
    if (cancelSignal?.aborted) {
      throw createAiAddonCancelError('Summaries & Chat setup was canceled.');
    }
  }

  async function readSummaryModelAdmission(options, { cancelSignal, cudaProbeLabel } = {}) {
    const unloadLoadedModel = options.unloadLoadedModel === true;
    const read = async () => {
      assertSummaryModelActionCanRun(cancelSignal);
      if (unloadLoadedModel) {
        await releaseSummaryModel('summary_model_setup');
        assertSummaryModelActionCanRun(cancelSignal);
      }
      const cudaStatus = cudaProbeLabel ? await runWallClockComputeAction({
        timeoutMs: AI_COMPUTE_TIMEOUT_MS.addonValidation,
        label: cudaProbeLabel,
        terminateProcess: terminateProcessBestEffort,
        action: (registerProcess, { signal } = {}) => {
          const combinedSignal = cancelSignal && signal && typeof AbortSignal?.any === 'function'
            ? AbortSignal.any([cancelSignal, signal])
            : (signal || cancelSignal);
          return resolveLinuxManagedCudaStatus({ registerProcess, cancelSignal: combinedSignal });
        },
      }) : undefined;
      assertSummaryModelActionCanRun(cancelSignal);
      const summaryCudaStatus = cudaProbeLabel && process.platform === 'linux' && process.arch === 'x64'
        ? await runWallClockComputeAction({
          timeoutMs: AI_COMPUTE_TIMEOUT_MS.addonValidation,
          label: `${cudaProbeLabel} (CUDA 13)`,
          terminateProcess: terminateProcessBestEffort,
          action: (registerProcess, { signal } = {}) => {
            const combinedSignal = cancelSignal && signal && typeof AbortSignal?.any === 'function'
              ? AbortSignal.any([cancelSignal, signal])
              : (signal || cancelSignal);
            return probeLinuxSummaryCudaStatus({ registerProcess, cancelSignal: combinedSignal });
          },
        })
        : undefined;
      assertSummaryModelActionCanRun(cancelSignal);
      const deviceMemory = await getSummaryDeviceMemory({ live: true, fresh: true });
      assertSummaryModelActionCanRun(cancelSignal);
      return { cudaStatus, summaryCudaStatus, deviceMemory };
    };
    // Setup and smoke validation acquire the GPU queue separately; Linux CUDA probes serialize here.
    const needsGpuQueue = unloadLoadedModel || Boolean(cudaProbeLabel && process.platform === 'linux');
    return needsGpuQueue ? enqueueGpuResourceAction(read) : read();
  }

  function assertAddonDiskMutationCanRun(feature, action = 'remove') {
    if (isQuitCommitted()) {
      const error = new Error(
        action === 'setup'
          ? 'Cannot change Speaker Identification setup while the app is quitting.'
          : 'Cannot remove local AI files while the app is quitting.',
      );
      error.code = 'QUIT_IN_PROGRESS';
      throw error;
    }
    if (hasPendingAiComputeWork() || hasPendingGpuResourceWork()) {
      if (action === 'setup') {
        throw createSetupBusyError();
      }
      throw createRemovalBusyError(feature);
    }
  }

  // Without `waitForWork` a busy moment refuses at once. With it the change runs after
  // the GPU work that is queued; a cancel ends the wait, and the change never runs.
  function runSpeakerDiskChange(action, { waitForWork = false, cancelSignal } = {}) {
    if (waitForWork) return runSpeakerDiskChangeAfterWork(action, cancelSignal);
    assertAddonDiskMutationCanRun('diarization', 'setup');
    try {
      return enqueueGpuExclusiveRemovalAction(action);
    } catch (error) {
      if (error && error.code === 'AI_ADDON_REMOVE_COMPUTE_BUSY') {
        throw createSetupBusyError();
      }
      if (error && error.code === 'QUIT_IN_PROGRESS') {
        const mapped = new Error('Cannot change Speaker Identification setup while the app is quitting.');
        mapped.code = 'QUIT_IN_PROGRESS';
        throw mapped;
      }
      throw error;
    }
  }

  function runSpeakerDiskChangeAfterWork(action, cancelSignal) {
    const throwIfEnded = () => {
      if (isQuitCommitted()) assertAddonDiskMutationCanRun('diarization', 'setup');
      if (cancelSignal?.aborted) throw createAiAddonCancelError('Speaker Identification setup was canceled.');
    };
    if (hasPendingGpuResourceWork()) {
      emitAiAddonProgress({
        feature: 'diarization', phase: 'validating', message: 'Waiting for other work', percent: 95,
      });
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        try { throwIfEnded(); } catch (error) { reject(error); }
      };
      cancelSignal?.addEventListener('abort', onAbort, { once: true });
      enqueueGpuResourceAction(async () => {
        throwIfEnded();
        return action();
      }).then(resolve, reject).finally(() => cancelSignal?.removeEventListener('abort', onAbort));
    });
  }

  function assertRemovalCanRun(feature) {
    assertAddonDiskMutationCanRun(feature, 'remove');
  }

  function buildDiarizationValidationEnv(engine, requiredDevice, stagedModelsDir) {
    const resolvedEngine = resolveSpawnDiarizationEngine(engine || 'speakrs');
    if (resolvedEngine !== 'speakrs') {
      throw createUnknownDiarizationEngineError();
    }
    const preflightError = getPackagedSpeakrsCliPreflightError({
      engine: resolvedEngine,
      env: process.env,
      platform: process.platform,
      resourcesPath,
      fsModule: fs,
    });
    if (preflightError) {
      throw preflightError;
    }
    const clearedTokens = buildClearedHuggingFaceTokenEnv();
    const cudaEnv = buildCudaRuntimeEnv({ AVANEVIS_LINUX_CUDA_REQUIRED: undefined });
    return {
      ...buildSpeakrsSpawnEnv({
        userDataDir: app.getPath('userData'),
        requiredDevice,
        stagedModelsDir,
        extra: cudaEnv,
        cliPath: typeof resolveSpeakrsCliPath === 'function' ? resolveSpeakrsCliPath() : null,
      }),
      ...clearedTokens,
    };
  }

  async function validateDiarizationRuntime({ modelRef, requiredDevice, cancelSignal, engine = 'speakrs', stagedModelsDir } = {}) {
    const resolvedEngine = resolveSpawnDiarizationEngine(engine);
    if (resolvedEngine !== 'speakrs') {
      return Promise.reject(createUnknownDiarizationEngineError());
    }
    const preflightError = getPackagedSpeakrsCliPreflightError({
      engine: resolvedEngine,
      env: process.env,
      platform: process.platform,
      resourcesPath,
      fsModule: fs,
    });
    if (preflightError) {
      return Promise.reject(preflightError);
    }
    if (cancelSignal?.aborted) {
      throw createAiAddonCancelError('Speaker Identification setup was canceled.');
    }

    return createAbortableComputeAction({
      cancelSignal,
      cancelMessage: 'Speaker Identification setup was canceled.',
      action: async () => {
        return runWallClockComputeAction({
        timeoutMs: AI_COMPUTE_TIMEOUT_MS.addonValidation,
        label: 'Speaker Identification validation',
        terminateProcess: terminateProcessBestEffort,
        action: async (registerProcess) => {
          if (process.platform === 'linux') {
            const { summaryCudaStatus } = await resolveSpeakerIdGpuStatus({ registerProcess, cancelSignal });
            const availability = getDiarizationAvailability(process.platform, process.arch, { summaryCudaStatus });
            if (!availability.supported) {
              throw createAvailabilityError(availability, 'Speaker Identification is not supported on this system.');
            }
          } else if (process.platform === 'win32' && typeof getCachedCudaStatus === 'function') {
            const cudaStatus = getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus();
            const isStore = Boolean(
              distributionMode
              && (distributionMode.isStoreBuild === true || distributionMode.distributionMode === 'store' || distributionMode.allowsRuntimeCodeDownload === false),
            );
            if (isStore || (cudaStatus && cudaStatus.windowsCudaMode === 'system')) {
              const availability = getDiarizationAvailability(process.platform, process.arch, { cudaStatus, distributionMode });
              if (!availability.supported) {
                throw createAvailabilityError(availability, 'Speaker Identification is not supported on this system.');
              }
            }
          }
          return new Promise((resolve, reject) => {
          if (cancelSignal && cancelSignal.aborted) {
            reject(createAiAddonCancelError('Speaker Identification setup was canceled.'));
            return;
          }

          const python = registerProcess(spawnTrackedPython(
            buildManagedDiarizationValidationArgs(modelRef, requiredDevice, resolvedEngine),
            {
              cwd: pythonConfig.backendPath,
              env: buildDiarizationValidationEnv(resolvedEngine, requiredDevice, stagedModelsDir),
              modelJob: true,
            },
          ));

          let output = '';
          let errorOutput = '';
          let stderrRemainder = '';
          let settled = false;
          const cleanupCancel = cancelSignal && typeof cancelSignal.addEventListener === 'function'
            ? (() => {
              const handleAbort = async () => {
                if (settled) return;
                settled = true;
                try {
                  await terminateProcessBestEffort(python);
                } catch (_error) {
                  // Termination is best effort; its implementation bounds the wait.
                }
                cleanupCancel();
                reject(createAiAddonCancelError('Speaker Identification setup was canceled.'));
              };
              cancelSignal.addEventListener('abort', handleAbort, { once: true });
              return () => cancelSignal.removeEventListener('abort', handleAbort);
            })()
            : () => {};
          const finish = (callback, value) => {
            if (settled) {
              return;
            }
            settled = true;
            cleanupCancel();
            callback(value);
          };
          try {
            python.stdin.end();
          } catch (_error) {
          }
          python.stdout.on('data', (data) => { if (!settled && !cancelSignal?.aborted) output = appendSpawnLogBuffer(output, data); });
          python.stderr.on('data', (data) => {
            if (settled || cancelSignal?.aborted) return;
            const stderrChunk = data.toString();
            errorOutput = appendSpawnLogBuffer(errorOutput, stderrChunk);
            const { lines, remainder } = splitBufferedLines(stderrChunk, stderrRemainder);
            stderrRemainder = remainder;
            for (const line of lines) {
              const progressEvent = parseAiBackendProgressLine(line, 'diarization');
              if (progressEvent) {
                emitAiAddonProgress(progressEvent);
              }
            }
          });
          python.on('close', (code) => {
            if (settled || cancelSignal?.aborted) return;
            if (stderrRemainder) {
              const progressEvent = parseAiBackendProgressLine(stderrRemainder, 'diarization');
              if (progressEvent) {
                emitAiAddonProgress(progressEvent);
              }
              stderrRemainder = '';
            }
            if (code === 0) {
              try {
                finish(resolve, JSON.parse(output));
              } catch (error) {
                finish(reject, new Error(`Failed to parse diarization setup validation: ${error.message}`));
              }
              return;
            }
            const reason = summarizeDiarizationError(errorOutput);
            finish(reject, new Error(reason || 'Speaker Identification runtime validation failed.'));
          });
          python.on('error', (error) => finish(reject, error));
          });
        },
        });
      },
    });
  }

  function validateSummaryRuntimeSmoke({ modelId, cache, runtimeArtifact, runtimeDir: resolvedRuntimeDir, cancelSignal, cudaStatus, summaryCudaStatus }) {
    const artifact = getSummaryArtifactForPlatform(modelId, process.platform, process.arch);
    if (!artifact) {
      return Promise.reject(new Error('No summary model artifact is available for this platform.'));
    }

    const modelPath = cache && cache.artifactPath ? cache.artifactPath : getSummaryArtifactPath(app.getPath('userData'), artifact);
    const runtimeDir = resolvedRuntimeDir || getSummaryRuntimeDir(app.getPath('userData'), artifact);

    return createAbortableComputeAction({
      cancelSignal,
      cancelMessage: 'Summaries & Chat setup was canceled.',
      action: async () => {
        const platform = process.platform;
        if (isQuitCommitted() || cancelSignal?.aborted) {
          throw createAiAddonCancelError('Summaries & Chat setup was canceled.');
        }
        const deviceMemory = await getSummaryDeviceMemory({ live: true, fresh: true });
        if (isQuitCommitted() || cancelSignal?.aborted) {
          throw createAiAddonCancelError('Summaries & Chat setup was canceled.');
        }
        const isStoreSummary = Boolean(
          distributionMode
          && (distributionMode.isStoreBuild === true || distributionMode.distributionMode === 'store' || distributionMode.allowsRuntimeCodeDownload === false),
        );
        const readLiveCudaStatus = () => (typeof getCachedCudaStatus === 'function'
          ? (getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus())
          : null);
        const effectiveCudaStatus = isStoreSummary && typeof deps.getCachedCudaStatus === 'function'
          ? readLiveCudaStatus()
          : (cudaStatus !== undefined ? cudaStatus : readLiveCudaStatus());
        const effectiveSummaryCudaStatus = summaryCudaStatus !== undefined ? summaryCudaStatus : readCachedSummaryCudaStatus();
        const summaryAvailability = getSummaryAvailability(platform, process.arch, {
          cudaStatus: effectiveCudaStatus,
          summaryCudaStatus: effectiveSummaryCudaStatus,
          distributionMode,
          runtimeCudaMajor: getSummaryRuntimeCudaMajor(runtimeArtifact),
        });
        if ((isStoreSummary || (effectiveCudaStatus && effectiveCudaStatus.windowsCudaMode === 'system')) && !summaryAvailability.supported) {
          throw createAvailabilityError(summaryAvailability, 'Summaries & Chat is not supported on this system.');
        }
        const fit = getSummaryModelFit({
          model: getKnownSummaryModelById(modelId), artifact, runtimeArtifact, deviceMemory, platform,
          availability: summaryAvailability,
        });
        if (deviceMemory && fit.blocked) {
          throw createAvailabilityError(
            summaryAvailability.gpuNotRead && !summaryAvailability.supported ? { ...summaryAvailability, reason: fit.reason } : { reason: fit.reason },
            fit.reason,
          );
        }
        return runWallClockComputeAction({
        timeoutMs: AI_COMPUTE_TIMEOUT_MS.addonValidation,
        label: 'Summary model validation',
        terminateProcess: terminateProcessBestEffort,
        action: async (registerProcess) => {
          let spawned = false;
          try {
            const windowsSystemCudaDirs = typeof getSystemCudaDllDirs === 'function'
              ? await getSystemCudaDllDirs('llamaCpp')
              : [];
            return await new Promise((resolve, reject) => {
              if (cancelSignal && cancelSignal.aborted) {
                reject(createAiAddonCancelError('Summaries & Chat setup was canceled.'));
                return;
              }

              const summaryEnv = buildSummaryRuntimeEnv({
                userDataDir: app.getPath('userData'),
                artifact,
                runtimeArtifact,
                runtimeDir,
                platform: process.platform,
                arch: process.arch,
                distributionMode,
                windowsSystemCudaDirs,
                resourcesPath,
              });
              const python = registerProcess(spawnSummaryPython(buildSummaryArgs({
                meetingId: 'setup-validation',
                runtimeDir,
                modelPath,
                validateRuntime: true,
                modelId,
                modelLabel: artifact.modelLabel || artifact.modelId,
                inferenceDescriptor: withSummaryKvCacheType(artifact.inference, { artifact, runtimeArtifact, distributionMode }),
              }), {
                cwd: pythonConfig.backendPath,
                env: buildClearedHuggingFaceTokenEnv(summaryEnv),
              }));
              spawned = true;

              let output = '';
              let errorOutput = '';
              let settled = false;
              const cleanupCancel = cancelSignal && typeof cancelSignal.addEventListener === 'function'
                ? (() => {
                  const handleAbort = () => {
                    if (settled) {
                      return;
                    }
                    settled = true;
                    terminateProcessBestEffort(python);
                    reject(createAiAddonCancelError('Summaries & Chat setup was canceled.'));
                  };
                  cancelSignal.addEventListener('abort', handleAbort, { once: true });
                  return () => cancelSignal.removeEventListener('abort', handleAbort);
                })()
                : () => {};
              const finish = (callback, value) => {
                if (settled) {
                  return;
                }
                settled = true;
                cleanupCancel();
                callback(value);
              };
              python.stdout.on('data', (data) => { output = appendSpawnLogBuffer(output, data); });
              python.stderr.on('data', (data) => { errorOutput = appendSpawnLogBuffer(errorOutput, data); });
              python.on('close', (code) => {
                if (code === 0) {
                  try {
                    finish(resolve, JSON.parse(output));
                  } catch (error) {
                    finish(reject, new Error(`Failed to parse summary runtime validation: ${error.message}`));
                  }
                  return;
                }
                const reason = summarizeSummaryValidationError(errorOutput);
                const message = reason && /^local summary runtime validation failed/i.test(reason)
                  ? reason
                  : `Local summary runtime validation failed${reason ? `: ${reason}` : '.'}`;
                finish(reject, new Error(message));
              });
              python.on('error', (error) => finish(reject, error));
            });
          } finally {
            if (spawned) {
              await ensureSummaryProcessExited().catch(() => {});
            }
          }
        },
        });
      },
    });
  }

  function registerIpc(ipcMain) {
    ipcMain.handle('get-active-downloads-state', async (event) => {
      assertTrustedRendererSender(event);
      return getActiveDownloadsState();
    });

    ipcMain.handle('get-ai-addon-status', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const checkDevice = options?.checkDevice === true;
      const userDataDir = app.getPath('userData');
      const cudaStatus = await resolveCudaStatusForAddonStatus(checkDevice);
      const cudaStatusPending = !checkDevice && !cudaStatus && process.platform === 'linux'
        && process.arch === 'x64' && !isQuitCommitted()
        && typeof resolveCudaStatusForTranscription === 'function'
        && managedLinuxCudaRuntimeExists(userDataDir, fs);
      if (cudaStatusPending && !passiveCudaRefresh) {
        passiveCudaRefresh = resolveCudaStatusForAddonStatus(true)
          .catch(() => {})
          .finally(() => { passiveCudaRefresh = null; });
      }
      const summaryCudaStatus = await resolveSummaryCudaStatusForAddonStatus(checkDevice);
      const summaryCudaStatusPending = !checkDevice && !summaryCudaStatus && process.platform === 'linux'
        && process.arch === 'x64' && !isQuitCommitted()
        && typeof resolveSummaryCudaStatus === 'function';
      // The driver may have been installed since: ask again behind the kept answer once it is old.
      const missingDriverIsOld = !checkDevice && summaryCudaStatus?.driverMissing && !isQuitCommitted() && !getCachedSummaryCudaStatus();
      if ((summaryCudaStatusPending || missingDriverIsOld) && !passiveSummaryCudaRefresh) {
        passiveSummaryCudaRefresh = resolveSummaryCudaStatusForAddonStatus(true)
          .catch(() => {})
          .finally(() => { passiveSummaryCudaRefresh = null; });
      }
      const deviceMemory = await getSummaryDeviceMemory({ live: checkDevice });
      const resident = checkDevice ? getResidentSummaryModelState() : null;
      return checkAiAddonSetupStatus({
        userDataDir,
        platform: process.platform,
        arch: process.arch,
        includeStorageSizes: Boolean(options?.includeStorageSizes),
        verifyChecksums: Boolean(options?.verifyChecksums),
        verifyChecksumsIfChanged: Boolean(options?.verifyChecksumsIfChanged),
        reuseSpeakrsCliHashes: true,
        resourcesPath,
        distributionMode,
        cudaStatus,
        summaryCudaStatus,
        deviceMemory: {
          ...deviceMemory,
          cudaStatusPending: cudaStatusPending || summaryCudaStatusPending,
          ...(resident?.status === 'loaded' && {
            residentModelId: resident.modelId,
            residentModelName: resident.modelName,
          }),
        },
      });
    });

    ipcMain.handle('setup-diarization', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const engine = resolveRequestedDiarizationEngine(options);
      assertAddonDiskMutationCanRun('diarization', 'setup');
      return runCancellableAiAddonSetup('diarization', async (cancelSignal, markCommitted) => {
        // Re-check when the queued setup begins so a job that started after IPC
        // admission cannot race exclusive deletion. Fail-fast: do not wait.
        assertAddonDiskMutationCanRun('diarization', 'setup');
        let gpuStatus;
        try {
          gpuStatus = await runWallClockComputeAction({
            timeoutMs: AI_COMPUTE_TIMEOUT_MS.addonValidation,
            label: 'Speaker Identification GPU admission',
            terminateProcess: terminateProcessBestEffort,
            action: (registerProcess) => resolveSpeakerIdGpuStatus({ registerProcess, cancelSignal }),
          });
        } catch (error) {
          if (error?.code === AI_ADDON_CANCEL_CODE) {
            emitAiAddonProgress({ feature: 'diarization', phase: 'cancelled', status: 'notConfigured', message: 'Speaker Identification setup was canceled.' });
          }
          throw error;
        }
        return setupDiarizationAddon(getAiAddonRuntimeOptions({
          engine,
          modelId: options.modelId,
          runtimeValidator: validateDiarizationRuntime,
          cancelSignal,
          onActivated: markCommitted,
          ...gpuStatus,
          resourcesPath,
          withExclusiveDiskMutation: (action, extra = {}) => runSpeakerDiskChange(action, { ...extra, cancelSignal }),
        }));
      }, { operation: 'setup', message: 'Starting Speaker Identification setup…' });
    });

    ipcMain.handle('cancel-diarization-setup', async (event) => {
      assertTrustedRendererSender(event);
      return cancelAiAddonSetup('diarization');
    });

    ipcMain.handle('validate-diarization-setup', async (event) => {
      assertTrustedRendererSender(event);
      if (aiAddonSetupAbortControllers.has('diarization')) {
        throw new Error('Speaker Identification setup is already running. Cancel it or wait for it to finish before validating.');
      }

      return enqueueAiAddonAction(async () => {
        const probeCuda = () => {
          if (isQuitCommitted()) {
            throw new Error('Cannot check Speaker Identification setup while AvaNevis is quitting.');
          }
          return runWallClockComputeAction({
            timeoutMs: AI_COMPUTE_TIMEOUT_MS.addonValidation,
            label: 'Speaker Identification GPU admission',
            terminateProcess: terminateProcessBestEffort,
            action: (registerProcess, { signal }) => resolveSpeakerIdGpuStatus({ registerProcess, cancelSignal: signal }),
          });
        };
        const gpuStatus = process.platform === 'linux'
          ? await enqueueGpuResourceAction(probeCuda)
          : await probeCuda();
        uncancellableChecks.add('diarization');
        try {
          return await validateDiarizationSetup(getAiAddonRuntimeOptions({
            runtimeValidator: validateDiarizationRuntime,
            ...gpuStatus,
          }));
        } finally {
          uncancellableChecks.delete('diarization');
        }
      });
    });

    ipcMain.handle('remove-diarization-setup', async (event) => {
      assertTrustedRendererSender(event);
      if (aiAddonSetupAbortControllers.has('diarization')) {
        throw new Error('Speaker Identification setup is already running. Cancel it before removing setup.');
      }
      assertRemovalCanRun('diarization');

      return enqueueAiAddonAction(() => {
        // Re-check after earlier add-on setup work releases this queue slot.
        // Do not wait behind compute: removals have no cancel UI and must not
        // begin later during quit teardown.
        assertRemovalCanRun('diarization');
        return enqueueGpuExclusiveRemovalAction(async () => (
          removeDiarizationSetup(getAiAddonRuntimeOptions())
        ));
      });
    });

    ipcMain.handle('setup-summary-model', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const safeOptions = options && typeof options === 'object' ? options : {};
      return runCancellableAiAddonSetup('summary', async (cancelSignal) => {
        // A retired model only gets a runtime-only Repair of an existing
        // install; setupSummaryModel checks that it is still installed.
        const retiredRepair = safeOptions.runtimeOnlyRepair === true;
        const requestedRetired = safeOptions.modelId ? getRetiredSummaryModelById(safeOptions.modelId) : null;
        if (requestedRetired && !retiredRepair) {
          throw new Error(`${requestedRetired.label} has been replaced by ${requestedRetired.replacedByLabel || 'a newer model'}. Download ${requestedRetired.replacedByLabel || 'the replacement model'} in Settings instead.`);
        }
        if (safeOptions.modelId && !requestedRetired && !getModelById('summary', safeOptions.modelId)) {
          throw new Error('Unknown summary model.');
        }
        const effectiveTargetId = resolveTargetSummaryModelId(safeOptions.modelId);
        const targetRetired = effectiveTargetId ? getRetiredSummaryModelById(effectiveTargetId) : null;
        if (targetRetired && !retiredRepair) {
          throw new Error(`${targetRetired.label} has been replaced by ${targetRetired.replacedByLabel || 'a newer model'}. Download ${targetRetired.replacedByLabel || 'the replacement model'} in Settings instead.`);
        }
        const { cudaStatus, summaryCudaStatus, deviceMemory } = await readSummaryModelAdmission(safeOptions, {
          cancelSignal,
          cudaProbeLabel: 'Linux CUDA summary admission',
        });
        if (safeOptions.unloadLoadedModel !== true) {
          await assertNotBlockedByResidentSummaryModel({
            modelId: safeOptions.modelId,
            cudaStatus,
            summaryCudaStatus,
            deviceMemory,
          });
        }
        return setupSummaryModel(getAiAddonRuntimeOptions({
          modelId: safeOptions.modelId,
          profile: safeOptions.profile,
          runtimeOnlyRepair: safeOptions.runtimeOnlyRepair === true,
          pythonExe: pythonConfig.pythonExe,
          backendPath: pythonConfig.backendPath,
          runtimeValidator: validateSummaryRuntimeSmoke,
          runExclusiveMutation: runExclusiveSummaryMutation,
          deviceMemory: attachResidentModelToDeviceMemory(deviceMemory),
          getDeviceMemory: async () => attachResidentModelToDeviceMemory(await getSummaryDeviceMemory({ live: true, fresh: true })),
          cancelSignal,
          cudaStatus,
          ...(summaryCudaStatus !== undefined ? { summaryCudaStatus } : {}),
        }));
      }, { operation: 'setup', modelId: safeOptions.modelId || null, message: 'Starting Summaries & Chat setup…' });
    });

    ipcMain.handle('cancel-summary-model-setup', async (event) => {
      assertTrustedRendererSender(event);
      return cancelAiAddonSetup('summary');
    });

    ipcMain.handle('validate-summary-model', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const safeOptions = options && typeof options === 'object' ? options : {};
      return runCancellableAiAddonSetup('summary', async (cancelSignal) => {
        let admission;
        try {
          if (safeOptions.modelId) {
            const knownModel = getKnownSummaryModelById(safeOptions.modelId);
            if (!knownModel) {
              throw new Error('Unknown summary model.');
            }
            if (knownModel.retired) {
              const manifest = loadManifest({ userDataDir: app.getPath('userData'), fsModule: fs });
              const retiredArtifact = getSummaryArtifactForPlatform(knownModel.id, process.platform, process.arch);
              const retiredPath = retiredArtifact ? getSummaryArtifactPath(app.getPath('userData'), retiredArtifact) : null;
              if (!manifest.summaryLibrary.models[knownModel.id] && !(retiredPath && fs.existsSync(retiredPath))) {
                throw new Error('Unknown summary model.');
              }
            }
          }
          admission = await readSummaryModelAdmission(safeOptions, {
            cancelSignal,
            cudaProbeLabel: 'Linux CUDA summary validation',
          });
          const { cudaStatus, summaryCudaStatus, deviceMemory } = admission;
          if (safeOptions.unloadLoadedModel !== true) {
            await assertNotBlockedByResidentSummaryModel({
              modelId: safeOptions.modelId,
              cudaStatus,
              summaryCudaStatus,
              deviceMemory,
              useInstalledRuntime: true,
            });
          }
          return await validateSummaryModel(getAiAddonRuntimeOptions({
            modelId: safeOptions.modelId,
            profile: safeOptions.profile,
            runtimeValidator: validateSummaryRuntimeSmoke,
            runExclusiveMutation: runExclusiveSummaryMutation,
            deviceMemory: attachResidentModelToDeviceMemory(deviceMemory),
            getDeviceMemory: async () => attachResidentModelToDeviceMemory(await getSummaryDeviceMemory({ live: true, fresh: true })),
            cancelSignal,
            cudaStatus,
            ...(summaryCudaStatus !== undefined ? { summaryCudaStatus } : {}),
          }));
        } catch (error) {
          if (error.code === 'SUMMARY_MODEL_EXIT_UNCONFIRMED' || error.code === 'QUIT_IN_PROGRESS') throw error;
          if (!cancelSignal.aborted && error.code !== AI_ADDON_CANCEL_CODE) throw error;
          emitAiAddonProgress({ feature: 'summary', phase: 'cancelled', modelId: safeOptions.modelId, message: 'Setup check canceled.' });
          const fallbackDeviceMemory = isQuitCommitted() || safeOptions.unloadLoadedModel === true
            ? admission?.deviceMemory ?? null
            : await getSummaryDeviceMemory({ live: true, fresh: true });
          return checkAiAddonSetupStatus(getAiAddonRuntimeOptions({
            deviceMemory: fallbackDeviceMemory ? attachResidentModelToDeviceMemory(fallbackDeviceMemory) : fallbackDeviceMemory,
            cudaStatus: admission?.cudaStatus ?? getCachedCudaStatus(),
            summaryCudaStatus: admission?.summaryCudaStatus ?? readCachedSummaryCudaStatus(),
          }));
        }
      }, { operation: 'validate', modelId: safeOptions.modelId || null, phase: 'validating', message: 'Checking Summaries & Chat setup…' });
    });

    ipcMain.handle('remove-summary-model', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      if (aiAddonSetupAbortControllers.has('summary')) {
        throw new Error('Summaries & Chat setup is already running. Cancel it before removing the model.');
      }
      assertRemovalCanRun('summary');
      validateSummaryModelRemovalRequest({
        userDataDir: app.getPath('userData'),
        modelId: options.modelId,
        replacementModelId: options.replacementModelId,
        fsModule: fs,
      });

      return enqueueAiAddonAction(async () => {
        assertRemovalCanRun('summary');
        validateSummaryModelRemovalRequest({
          userDataDir: app.getPath('userData'),
          modelId: options.modelId,
          replacementModelId: options.replacementModelId,
          fsModule: fs,
        });
        const deviceMemory = await getSummaryDeviceMemory({ live: false });
        return enqueueGpuExclusiveRemovalAction(() => {
          return removeSummaryModel(getAiAddonRuntimeOptions({
            modelId: options.modelId,
            replacementModelId: options.replacementModelId,
            deviceMemory,
          }));
        });
      });
    });

    ipcMain.handle('set-default-summary-model', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const safeOptions = options && typeof options === 'object' ? options : {};
      return enqueueAiAddonAction(async () => {
        assertSummaryModelActionCanRun();
        if (!getKnownSummaryModelById(safeOptions.modelId)) throw new Error('Unknown summary model.');
        const hasCachedCudaStatus = typeof getCachedCudaStatus === 'function'
          && Boolean(getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus());
        const keptSummaryCuda = readCachedSummaryCudaStatus();
        const shouldProbeCuda = process.platform === 'linux'
          && process.arch === 'x64'
          && (!hasCachedCudaStatus || !keptSummaryCuda || keptSummaryCuda.driverMissing);
        const { cudaStatus, summaryCudaStatus, deviceMemory } = await readSummaryModelAdmission(
          safeOptions,
          shouldProbeCuda ? { cudaProbeLabel: 'Linux CUDA summary default selection' } : undefined,
        );
        const status = await checkAiAddonSetupStatus(getAiAddonRuntimeOptions({
          summaryModelId: safeOptions.modelId,
          ...(cudaStatus !== undefined ? { cudaStatus } : {}),
          ...(summaryCudaStatus !== undefined ? { summaryCudaStatus } : {}),
          deviceMemory,
        }));
        const model = status.features.summary;
        if (
          safeOptions.unloadLoadedModel !== true
          && model.modelId === safeOptions.modelId
          && model.setupComplete
          && isFitBlockedSolelyByLowAvailableVram(model.fit)
        ) {
          const resident = getResidentSummaryModelState();
          if (resident?.status === 'loaded') {
            throw createSummaryModelLoadedInMemoryError({
              loadedModelId: resident.modelId,
              loadedModelName: resident.modelName,
            });
          }
        }
        if (model.modelId !== safeOptions.modelId || !model.setupComplete || model.fit?.blocked) {
          throw new Error(model.fit?.reason || model.error || 'Check setup for this model before setting it as the default.');
        }
        assertSummaryModelActionCanRun();
        setDefaultSummaryModel(getAiAddonRuntimeOptions({ modelId: safeOptions.modelId, fsModule: fs }));
        return checkAiAddonSetupStatus(getAiAddonRuntimeOptions({
          ...(cudaStatus !== undefined ? { cudaStatus } : {}),
          ...(summaryCudaStatus !== undefined ? { summaryCudaStatus } : {}),
          deviceMemory: attachResidentModelToDeviceMemory(deviceMemory),
        }));
      });
    });
  }

  return {
    createAiAddonCancelError,
    emitAiAddonProgress,
    runCancellableAiAddonSetup,
    cancelAiAddonSetup,
    abortInFlightAiSetup,
    hasInFlightAiAddonSetup,
    getActiveDownloadsSnapshot,
    getActiveDownloadsState,
    aiAddonActionQueue,
    enqueueAiAddonAction,
    getAiAddonRuntimeOptions,
    runSpeakerDiskChange,
    validateDiarizationRuntime,
    validateSummaryRuntimeSmoke,
    registerIpc,
  };
}

/**
 * Convenience wiring helper: build the AI add-on service and register IPC.
 * Returns the service so quit/transcription paths can reach shared helpers.
 */
function registerAiAddonIpc(ipcMain, deps) {
  const service = createAiAddonIpc(deps);
  service.registerIpc(ipcMain);
  return service;
}

/**
 * Standalone cancel-error factory for composition-root wiring before the
 * full AI add-on service exists (e.g. createAiComputeQueue deps).
 */
function createAiAddonCancelErrorStandalone(message = 'AI add-on setup was canceled.') {
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = AI_ADDON_CANCEL_CODE;
  return error;
}

module.exports = {
  createAiAddonIpc,
  registerAiAddonIpc,
  createAiAddonCancelErrorStandalone,
};
