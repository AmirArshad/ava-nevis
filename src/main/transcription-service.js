'use strict';

/**
 * Transcription, model download, diarization, and retry IPC service for the
 * AvaNevis main process.
 *
 * Owns Whisper model download/preload, transcription, speaker-guided
 * transcription, diarization, and retry-transcription IPC channels plus
 * related spawn helpers. Handler/helper bodies are moved verbatim; cross-module
 * dependencies are injected via `deps`.
 */

const {
  buildModelDownloadCheck,
  buildDiarizationOutputPath,
  buildGuidedTranscriptTempPath,
  buildTranscriptionCliArgs,
  buildWhisperPreloadArgs,
  buildTranscriberArgs,
  buildTranscriptionRuntimeEnv,
  buildHuggingFaceOfflineEnv,
  cacheContainsCompleteTranscriptionModel,
  isSafeRecordingsJsonPath,
  isSafeRecordingsMarkdownPath,
  resolveTranscriptionAudioFile,
  parseAiBackendProgressLine,
  createLineChunkRedactor,
  isModelDownloadErrorOutput,
  isRetryableCudaTranscriptionError,
  redactSensitiveText,
  AI_COMPUTE_TIMEOUT_MS,
  getTranscriptionComputeTimeoutMs,
  getGuidedTranscriptionComputeTimeoutMs,
  runWallClockComputeAction: defaultRunWallClockComputeAction,
  getActiveWallClockComputeJobs,
  runGuidedTranscriptionProcess,
  buildClearedHuggingFaceTokenEnv,
  USER_CANCELLED_TRANSCRIPTION_ERROR,
  QUEUE_JOB_STATUSES,
  QUEUE_JOB_PHASES,
  createTranscriptionQueueState,
  upsertQueueJob,
  removeQueueJob,
  setActiveQueueMeeting,
  markTranscriptionJobCancelled,
  isTranscriptionJobCancelled,
  clearTranscriptionJobCancelFlag,
  shouldSkipJobAtHead,
  countBusyTranscriptionJobs,
  trimSessionReadyJobs,
  formatQueuedTranscriptionBusyMessage,
  buildTranscriptionQueueStatePayload,
  resolveMeetingDurationSeconds,
  buildMeetingTranscriptMarkdown,
  buildSpeakerSidecarPayload,
  buildGuidedDiarizationAiMetadata,
  markTranscriptionJobDeleted,
  isTranscriptionJobDeleted,
  clearTranscriptionJobDeleteTombstone,
  getTranscriptionCancelGuardGeneration,
  getTranscriptionDeleteGuardGeneration,
  isTranscriptionJobBlocked,
  shouldTerminateComputeJobsForMeeting,
} = require('../main-process-helpers');
const { checkAiAddonSetupStatus: defaultCheckAiAddonSetupStatus } = require('../ai-addon-setup');
const crypto = require('crypto');
const {
  CAPTIONS_SCHEMA_VERSION,
  normalizeSubtitleCues,
} = require('../renderer/subtitle-export-helpers');
const {
  assertParakeetWheelDownloadAllowed,
  getStatus: getParakeetStatus,
  getComputeStatus: getParakeetComputeStatus,
  modelDir: parakeetModelDir,
  removeParakeet,
  resolveDefaultParakeetAdapterId: defaultResolveDefaultParakeetAdapterId,
  resolveEffectiveRuntimeDir,
  runtimeDir: parakeetRuntimeDir,
  setupParakeet,
  vadDir: parakeetVadDir,
  validateParakeet,
} = require('./parakeet-setup');
const { normalizeDistributionCapabilities } = require('./distribution-mode');
const {
  PARAKEET_SUPPORTED_LANGUAGES,
  getAdapterSpec,
} = require('./transcription-engine-catalog');
const { isLinuxCudaStatusReadyForAdmission } = require('../main-process/linux-cuda-runtime-helpers');
const {
  buildParakeetBootstrapArgs,
  buildParakeetDeviceProbeArgs,
  buildParakeetProcessError,
  isCpuParakeetAdapter,
  launchParakeetBootstrap,
  parakeetInterpreterCacheRoot,
  parseDeviceProbeStdout,
  resolveBundledSitePackagesDir,
  resolveEmbeddedPythonPth,
  resolveParakeetPythonExecutable,
} = require('./parakeet-runtime');
const { assertEnoughDiskSpace, downloadFile } = require('../ai-addon/download-helpers');
const {
  resolveParakeetReplacementRequest,
  resolveTranscriptionRequest,
  validateStoredRequest,
} = require('./transcription-engine-resolver');
const {
  SPEAKRS_DIARIZATION_MODEL_ID,
  getDiarizationAvailability,
  getDiarizationModelRef,
} = require('../ai-addon-state');
const {
  buildSpeakrsSpawnEnv,
  getPackagedSpeakrsCliPreflightError,
  canStartGuidedDiarization,
  resolveSpawnDiarizationEngine,
  assertSpeakrsOnlyEngine,
} = require('../ai-addon/manifest-store');
const transcriptionPolicy = require('../transcription-policy');
const { normalizeTagStrict } = require('../renderer/tag-helpers');
const {
  buildMissingWhisperModelError,
  runDiarizationOnlyProcess,
} = require('../main-process/transcription-runtime-helpers');
const { mergeCaseInsensitiveEnv } = require('../main-process/windows-cuda-runtime');

/**
 * v2.10: curated Small/Medium/Large v3 + 11-language lists for NEW work.
 * Pending-job resume keeps legacy compat (Tiny/Base/Large + Persian) via
 * isCompatible* below and must not pass through validateNewSelection.
 */
function rejectUnsupportedNewSelection({ language, modelSize }) {
  const validation = transcriptionPolicy.validateNewSelection({ language, modelSize });
  if (!validation.ok) {
    const error = new Error(validation.message);
    error.code = validation.code;
    throw error;
  }
  return validation;
}

function resolveLegacyCompatibleSelection({ language, modelSize }) {
  const normalizedLanguage = String(language == null ? 'en' : language).trim().toLowerCase() || 'en';
  const normalizedModel = String(modelSize == null ? 'small' : modelSize).trim().toLowerCase() || 'small';
  if (!transcriptionPolicy.isCompatibleLanguage(normalizedLanguage)) {
    const error = new Error('Choose a supported transcription language.');
    error.code = 'UNSUPPORTED_LANGUAGE';
    throw error;
  }
  if (!transcriptionPolicy.isCompatibleModelSize(normalizedModel)) {
    const error = new Error('Choose a supported Whisper model.');
    error.code = 'UNSUPPORTED_MODEL';
    throw error;
  }
  return { language: normalizedLanguage, modelSize: normalizedModel };
}

// NEW-work field resolution: a present key (even '') is validated raw so
// empty strings cannot fall back to defaults and bypass validation. Only a
// genuinely absent key takes the fallback default.
function resolveNewSelectionField(options, key, fallback) {
  const request = options || {};
  if (Object.hasOwn(request, key)) {
    return request[key];
  }
  return fallback;
}

// Known Whisper model download sizes plus 20% staging headroom for pre-download
// disk-space checks (faster-whisper CTranslate2 & Apple Silicon MLX weights).
const WHISPER_MODEL_DOWNLOAD_BYTES = Object.freeze({
  tiny: 150 * 1024 * 1024,
  base: 250 * 1024 * 1024,
  small: 500 * 1024 * 1024,
  medium: 1550 * 1024 * 1024,
  large: 3100 * 1024 * 1024,
  'large-v3': 3100 * 1024 * 1024,
});

function getWhisperRequiredDiskBytes(modelSize) {
  const normalized = String(modelSize || 'small').trim().toLowerCase() || 'small';
  const baseBytes = WHISPER_MODEL_DOWNLOAD_BYTES[normalized] || WHISPER_MODEL_DOWNLOAD_BYTES.small;
  return Math.ceil(baseBytes * 1.2);
}

// Renderer-facing model setup (check/download) uses canonical selectable IDs.
// Legacy cached models stay usable internally by pending-job execution, which
// never passes through here.
function requireSelectableModelSize(modelSize) {
  const raw = modelSize == null ? 'small' : modelSize;
  const value = String(raw).trim().toLowerCase() || 'small';
  const normalized = value === 'large' ? 'large-v3' : value;
  if (!transcriptionPolicy.isSelectableModelSize(normalized)) {
    const error = new Error('Choose a supported Whisper model.');
    error.code = 'UNSUPPORTED_MODEL';
    throw error;
  }
  return normalized;
}

/**
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {typeof import('path')} deps.path
 * @param {typeof import('fs')} deps.fs
 * @param {typeof import('os')} deps.os
 * @param {object} deps.pythonConfig
 * @param {Function} deps.spawnTrackedPython
 * @param {Function} deps.getBackendModuleArgs
 * @param {Function} deps.enqueueAiComputeAction
 * @param {Function} deps.resolveCudaStatusForTranscription
 * @param {Function} deps.buildCudaRuntimeEnv
 * @param {Function} deps.getAiAddonRuntimeOptions
 * @param {Function} deps.requireAllowedModelSize
 * @param {Function} deps.collectPythonProcessOutput
 * @param {Function} deps.sendToRenderer
 * @param {Function} deps.sendRedactedProgress
 * @param {Function} deps.flushRedactedProgress
 * @param {Function} deps.appendSpawnLogBuffer
 * @param {Function} deps.appendSpawnJsonStdout
 * @param {Function} deps.assertTrustedRendererSender
 * @param {Function} deps.getRecordingsDir
 * @param {Function} deps.assertSafeExistingRecordingAudioPath
 * @param {Function} deps.assertSafeExistingSegmentsPath
 * @param {Function} deps.assertSafeExistingTranscriptPath
 * @param {Function} deps.terminateProcessBestEffort
 * @param {Function} deps.summarizeDiarizationError
 * @param {Function} deps.sanitizeTranscriptionError
 * @param {Function} deps.buildTranscriptionPlaceholderMarkdown
 * @param {Function} deps.formatDurationForTranscript
 * @param {Function} [deps.enqueueGpuResourceAction]
 * @param {Function} [deps.createAbortableComputeAction]
 * @param {Function} [deps.addMeetingToHistory]
 * @param {Function} [deps.updateMeetingAiMetadata]
 * @param {Function} [deps.listMeetings]
 * @param {Function} [deps.hasPendingAiComputeWork]
 * @param {Function} [deps.isQuitCommitted]
 * @param {Function} [deps.validateAiMetadataPaths]
 */
function createTranscriptionService(deps) {
  const {
    app,
    path,
    fs,
    os,
    pythonConfig,
    spawnTrackedPython,
    getBackendModuleArgs,
    enqueueAiComputeAction,
    createAbortableComputeAction = ({ action }) => enqueueAiComputeAction(action),
    waitForAiComputeQueueIdle = async () => {},
    enqueueGpuResourceAction = (action) => action(),
    hasPendingAiComputeWork = () => false,
    getCachedCudaStatus,
    resolveCudaStatusForTranscription = null,
    buildCudaRuntimeEnv,
    getAiAddonRuntimeOptions,
    requireAllowedModelSize,
    collectPythonProcessOutput,
    sendToRenderer,
    sendRedactedProgress,
    flushRedactedProgress,
    appendSpawnLogBuffer,
    appendSpawnJsonStdout,
    assertTrustedRendererSender,
    getRecordingsDir,
    assertSafeExistingRecordingAudioPath,
    assertSafeExistingSegmentsPath,
    assertSafeExistingTranscriptPath,
    terminateProcessBestEffort,
    summarizeDiarizationError,
    sanitizeTranscriptionError,
    buildTranscriptionPlaceholderMarkdown,
    formatDurationForTranscript,
    addMeetingToHistory = null,
    stageTranscriptionRequest = null,
    excludeIncompleteTranscription = null,
    commitTranscriptionAttempt = null,
    failTranscriptionAttempt = null,
    spawnParakeetPython = null,
    runParakeetDiarizationProcessForJob = null,
    getParakeetStatusForJob = getParakeetComputeStatus,
    getParakeetStatusForImport = getParakeetStatus,
    getGuidedDiarizationStatusForJob = null,
    probeParakeetRuntime = null,
    runParakeetProcessForJob = null,
    consumeCapturedTranscriptionRequest = null,
    updateMeetingAiMetadata = null,
    listMeetings = async () => [],
    isQuitCommitted = () => false,
    setupParakeetImplementation = setupParakeet,
    validateParakeetImplementation = validateParakeet,
    getActiveWallClockComputeJobs: getActiveWallClockJobs = getActiveWallClockComputeJobs,
    runWallClockComputeAction = defaultRunWallClockComputeAction,
    resolveSpeakrsCliPath = null,
    checkAiAddonSetupStatus = defaultCheckAiAddonSetupStatus,
    resourcesPath = process.resourcesPath,
    distributionMode = null,
    getSystemCudaDllDirs = () => [],
    resolveDefaultParakeetAdapterId = defaultResolveDefaultParakeetAdapterId,
    // Test seam only: lets existing tests drive the Whisper runner and queue
    // mechanics until H-3 deletes Whisper. Production wiring never sets it, so
    // no new job can reach Whisper (Decision T1).
    allowLegacyWhisperJobsForTests = false,
  } = deps;

  function isStoreDistributionMode() {
    return !normalizeDistributionCapabilities(distributionMode).allowsRuntimeCodeDownload;
  }

  function getParakeetNumbaCacheDir() {
    // Always keep Numba JIT caches under userData so bundled base runtimes in
    // direct builds and Store builds never write inside read-only/signed resourcesPath.
    return path.join(app.getPath('userData'), 'ai-addons', 'cache', 'parakeet-numba');
  }

  function requiresStoreParakeetCuda(device) {
    return device === 'cuda' && process.platform === 'win32' && isStoreDistributionMode();
  }

  async function getParakeetSystemCudaDirs(device) {
    return requiresStoreParakeetCuda(device) && typeof getSystemCudaDllDirs === 'function'
      ? getSystemCudaDllDirs('parakeetGpu')
      : [];
  }

  function spawnParakeetWithStoreCache(args, options, windowsSystemCudaDirs) {
    const storeMode = isStoreDistributionMode();
    const numbaCacheDir = getParakeetNumbaCacheDir();
    return spawnParakeetPython(args, {
      ...options,
      ...(storeMode ? { storeMode: true } : {}),
      ...(numbaCacheDir ? { numbaCacheDir } : {}),
      ...(windowsSystemCudaDirs.length > 0 ? { windowsSystemCudaDirs } : {}),
    });
  }

  // Serialize cancel/delete control ops per meeting so concurrent clears cannot
  // drop a newer reservation while an older status write is still in flight.
  const meetingControlTailById = new Map();

  function enqueueMeetingControl(meetingId, fn) {
    const id = String(meetingId || '').trim();
    const previous = meetingControlTailById.get(id) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    meetingControlTailById.set(id, run.catch(() => {}));
    return run;
  }

  function getTranscriptionModelDownloadCheck(modelSize) {
    return buildModelDownloadCheck({
      platform: process.platform,
      arch: process.arch,
      homeDir: os.homedir(),
      modelSize,
    });
  }

  function isTranscriptionModelCached(modelSize, downloadCheck = getTranscriptionModelDownloadCheck(modelSize)) {
    const { cacheDir, modelPatterns } = downloadCheck;
    try {
      return cacheContainsCompleteTranscriptionModel({
        cacheDir,
        modelPatterns,
        platform: process.platform,
        arch: process.arch,
      });
    } catch (error) {
      return false;
    }
  }

  function getTranscriptionRuntimeEnv(modelSize, cudaOptions = {}) {
    const downloadCheck = getTranscriptionModelDownloadCheck(modelSize);
    const linuxCudaRequired = cudaOptions && cudaOptions.linuxCudaEnabled === true;
    // Compute never authorizes a transfer, including cache loss after recording
    // starts. Explicit preload builds its own online-capable environment below.
    return buildHuggingFaceOfflineEnv({
      ...buildTranscriptionRuntimeEnv({
        cacheDir: downloadCheck.cacheDir,
        modelCached: isTranscriptionModelCached(modelSize, downloadCheck),
        baseEnv: buildScopedCudaRuntimeEnv(
          linuxCudaRequired ? { AVANEVIS_LINUX_CUDA_REQUIRED: '1' } : {},
          cudaOptions,
        ),
      }),
      AVANEVIS_TRANSCRIPTION_LOCAL_FILES_ONLY: '1',
    });
  }

  function buildScopedCudaRuntimeEnv(extra = {}, options = {}) {
    return buildCudaRuntimeEnv({
      AVANEVIS_LINUX_CUDA_REQUIRED: undefined,
      ...extra,
    }, options);
  }

  function getTranscriberArgs(extraArgs = []) {
    return buildTranscriberArgs({
      platform: process.platform,
      arch: process.arch,
      extraArgs,
    });
  }

  function buildManagedModuleShim() {
    return 'import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = [sys.argv[2]] + sys.argv[3:]; runpy.run_module(sys.argv[0], run_name="__main__", alter_sys=False)';
  }

  function buildManagedPythonModuleArgs(moduleName, extraArgs = [], managedSitePackagesPath = null) {
    if (!managedSitePackagesPath) {
      return getBackendModuleArgs(moduleName, extraArgs);
    }

    return [
      '-c',
      buildManagedModuleShim(),
      managedSitePackagesPath,
      moduleName,
      ...extraArgs,
    ];
  }

  function appendDiarizationEngineArg(args, engine) {
    const resolvedEngine = resolveSpawnDiarizationEngine(engine);
    if (resolvedEngine) {
      args.push('--engine', resolvedEngine);
    }
    return resolvedEngine;
  }

  function throwIfPackagedSpeakrsCliMissing(engine) {
    const preflightError = getPackagedSpeakrsCliPreflightError({
      engine,
      env: process.env,
      platform: process.platform,
      resourcesPath,
      fsModule: fs,
    });
    if (preflightError) {
      throw preflightError;
    }
  }

  function buildDiarizationChildEnv({
    engine = 'speakrs',
    modelSize,
    requiredDevice,
    includeTranscriptionRuntime = false,
    windowsCudaDir = null,
    windowsSystemCudaDirs = null,
  } = {}) {
    const resolvedEngine = resolveSpawnDiarizationEngine(engine);
    assertSpeakrsOnlyEngine(resolvedEngine);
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
    const linuxCudaEnabled = process.platform === 'linux' && requiredDevice === 'cuda';
    const baseEnv = includeTranscriptionRuntime
      ? getTranscriptionRuntimeEnv(modelSize, { linuxCudaEnabled, windowsCudaDir, windowsSystemCudaDirs })
      : buildScopedCudaRuntimeEnv(
        linuxCudaEnabled ? { AVANEVIS_LINUX_CUDA_REQUIRED: '1' } : {},
      );
    return {
      ...buildSpeakrsSpawnEnv({
        userDataDir: app.getPath('userData'),
        requiredDevice,
        extra: baseEnv,
        cliPath: typeof resolveSpeakrsCliPath === 'function' ? resolveSpeakrsCliPath() : null,
      }),
      ...clearedTokens,
    };
  }

  function buildManagedDiarizationArgs({ audioPath, segmentsJsonPath, outputPath, modelRef, requiredDevice, engine = 'speakrs' }) {
    const args = [
      '--audio', audioPath,
      '--segments-json', segmentsJsonPath,
      '--output-json', outputPath,
      '--model-ref', modelRef || SPEAKRS_DIARIZATION_MODEL_ID,
      '--ffmpeg', pythonConfig.ffmpegPath,
    ];

    if (requiredDevice) {
      args.push('--require-device', requiredDevice);
    }

    appendDiarizationEngineArg(args, engine);
    return buildManagedPythonModuleArgs('diarization.diarization_pipeline', args);
  }

  function getTranscriberBackendName() {
    // Keep aligned with backend/diarization/guided_transcription.py resolve_transcriber_backend.
    if (process.platform === 'darwin' && process.arch === 'arm64') {
      return 'mlx';
    }
    return 'faster';
  }

  function buildManagedDiarizationGuidedTranscriptionArgs({ audioPath, outputTranscript, outputJson, language, modelSize, modelRef, requiredDevice, engine = 'speakrs', diarizationOnly = false }) {
    const args = ['--audio', audioPath];
    if (!diarizationOnly) {
      args.push(
        '--output-transcript', outputTranscript,
        '--language', language || 'en',
        '--model', modelSize || 'small',
        '--transcriber-backend', getTranscriberBackendName(),
      );
    }
    args.push(
      '--model-ref', modelRef || SPEAKRS_DIARIZATION_MODEL_ID,
      '--ffmpeg', pythonConfig.ffmpegPath,
    );

    if (outputJson) {
      args.push('--output-json', outputJson);
    }

    if (diarizationOnly) {
      args.push('--diarization-only');
    }

    if (requiredDevice) {
      args.push('--require-device', requiredDevice);
    }

    appendDiarizationEngineArg(args, engine);
    return buildManagedPythonModuleArgs('diarization.guided_transcription', args);
  }

  function isolatedWindowsWhisperOptions(env) {
    return {
      isolatedPythonPath: true,
      env: mergeCaseInsensitiveEnv(process.env, {
        PYTHONPATH: pythonConfig.backendPath,
        ...env,
      }),
    };
  }

  async function runAdmittedGuidedWhisper({ request, windowsCudaDir, windowsSystemCudaDirs = null, beforeSpawn, ...options }) {
    const { engine = 'speakrs', modelSize, requiredDevice } = request;
    const resolvedEngine = resolveSpawnDiarizationEngine(engine);
    assertSpeakrsOnlyEngine(resolvedEngine);
    if (beforeSpawn) beforeSpawn();
    const hasWindowsCuda = Boolean(windowsCudaDir || (Array.isArray(windowsSystemCudaDirs) && windowsSystemCudaDirs.length > 0));
    const env = buildDiarizationChildEnv({ engine: resolvedEngine, modelSize, requiredDevice, includeTranscriptionRuntime: true, windowsCudaDir, windowsSystemCudaDirs });
    return runGuidedTranscriptionProcess({
      ...options,
      modelSize,
      spawnProcess: (hasWindowsCuda || process.platform === 'win32')
        ? (args, spawnOptions) => spawnTrackedPython(['-P', ...args], {
          ...spawnOptions,
          ...isolatedWindowsWhisperOptions(env),
        })
        : spawnTrackedPython,
      args: buildManagedDiarizationGuidedTranscriptionArgs({ ...request, engine: resolvedEngine }),
      env,
      isModelCached: isTranscriptionModelCached,
      requireCudaDevice: hasWindowsCuda,
    });
  }

  function runTranscriptionProcess({
    audioFile,
    outputPath = null,
    language,
    modelSize,
    device = 'auto',
    linuxCudaEnabled = false,
    windowsCudaDir = null,
    windowsSystemCudaDirs = null,
    registerProcess,
  } = {}) {
    return new Promise((resolve, reject) => {
      const args = buildTranscriptionCliArgs({
        platform: process.platform,
        arch: process.arch,
        audioFile,
        outputPath,
        language: language || 'en',
        modelSize,
        device,
        linuxCudaEnabled,
      });
      const windows = process.platform === 'win32';
      const hasWindowsCuda = Boolean(windowsCudaDir || (Array.isArray(windowsSystemCudaDirs) && windowsSystemCudaDirs.length > 0));
      const env = getTranscriptionRuntimeEnv(modelSize, { linuxCudaEnabled, windowsCudaDir, windowsSystemCudaDirs });
      const python = spawnTrackedPython(windows ? ['-P', ...args] : args, {
        cwd: pythonConfig.backendPath,
        ...(windows ? isolatedWindowsWhisperOptions(env) : { env }),
      });

      if (typeof registerProcess === 'function') {
        registerProcess(python);
      }

      let output = '';
      let errorOutput = '';
      let hasCompleted = false;
      const stdoutOverflow = { overflowed: false };
      const progressRedactor = createLineChunkRedactor();

      python.stdout.on('data', (data) => {
        output = appendSpawnJsonStdout(output, data, stdoutOverflow);
      });

      python.stderr.on('data', (data) => {
        const stderrChunk = data.toString();
        errorOutput = appendSpawnLogBuffer(errorOutput, stderrChunk);
        sendRedactedProgress('transcription-progress', stderrChunk, progressRedactor);
      });

      python.on('close', (code) => {
        if (hasCompleted) return;
        hasCompleted = true;
        flushRedactedProgress('transcription-progress', progressRedactor);

        if (stdoutOverflow.overflowed) {
          reject(new Error('Transcription output exceeded the maximum allowed size.'));
          return;
        }

        if (output.trim()) {
          try {
            const result = JSON.parse(output);
            if (result.text !== undefined || result.segments !== undefined) {
              if (linuxCudaEnabled || hasWindowsCuda) {
                const reportedDevice = typeof result.device === 'string' ? result.device.trim().toLowerCase() : '';
                const reportedComputeType = typeof result.computeType === 'string' ? result.computeType.trim().toLowerCase() : '';
                if (reportedDevice !== 'cuda' || !['float16', 'int8_float16'].includes(reportedComputeType)) {
                  const cudaError = new Error('Admitted CUDA transcription did not report CUDA float16 execution.');
                  cudaError.code = linuxCudaEnabled ? 'LINUX_CUDA_DEVICE_MISMATCH' : 'WINDOWS_CUDA_DEVICE_MISMATCH';
                  reject(cudaError);
                  return;
                }
              }
              const actualDevice = typeof result.device === 'string' && result.device.trim()
                ? result.device.trim().toLowerCase()
                : device;
              if (actualDevice !== device) {
                sendToRenderer(
                  'transcription-progress',
                  `Transcription ran on ${actualDevice.toUpperCase()} (requested ${device}).\n`,
                );
              } else if (actualDevice === 'cpu' && device === 'auto') {
                sendToRenderer(
                  'transcription-progress',
                  'Transcription completed on CPU.\n',
                );
              }
              resolve({
                ...result,
                transcriptionDevice: actualDevice,
                requestedDevice: device,
              });
              return;
            }
          } catch (error) {
            // Continue to stderr/error classification.
          }
        }

        if (code === 0) {
          reject(new Error('Transcription produced no valid output'));
          return;
        }

        const missingError = buildMissingWhisperModelError({
          errorOutput,
          modelSize,
          isModelCached: isTranscriptionModelCached,
        });
        if (missingError) {
          reject(missingError);
          return;
        }

        reject(new Error(`Transcription failed: ${errorOutput || 'Unknown error'}`));
      });

      python.on('error', (error) => {
        if (hasCompleted) {
          return;
        }
        hasCompleted = true;
        reject(error);
      });
    });
  }

  async function cleanupGuidedTranscriptTempFiles() {
    const recordingsDir = getRecordingsDir();
    try {
      const entries = await fs.promises.readdir(recordingsDir, { withFileTypes: true });
      await Promise.all(entries
        .filter((entry) => entry.isFile() && /^\..+\.guided\.\d+\.tmp\.md$/i.test(entry.name))
        .map((entry) => fs.promises.rm(path.join(recordingsDir, entry.name), { force: true })));
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        console.warn('Could not clean up stale speaker-guided transcript temp files:', error.message);
      }
    }
  }

  async function resolveWindowsCudaTarget(registerProcess) {
    if (process.platform !== 'win32' || typeof resolveCudaStatusForTranscription !== 'function') {
      return { windowsCudaDir: null, windowsSystemCudaDirs: null };
    }
    const status = await resolveCudaStatusForTranscription({ registerProcess });
    if (!status) {
      return { windowsCudaDir: null, windowsSystemCudaDirs: null };
    }
    if (status.windowsCudaMode === 'system') {
      if (status.installed && Array.isArray(status.windowsSystemCudaDirs) && status.windowsSystemCudaDirs.length > 0) {
        return { windowsCudaDir: null, windowsSystemCudaDirs: [...status.windowsSystemCudaDirs] };
      }
      return { windowsCudaDir: null, windowsSystemCudaDirs: null };
    }
    if (!status.installed || !status.windowsCudaDir) {
      const error = new Error(status.error || 'Managed CUDA is unavailable. Repair CUDA in Settings, or uninstall it to use CPU.');
      error.code = 'WINDOWS_CUDA_UNAVAILABLE';
      throw error;
    }
    return { windowsCudaDir: status.windowsCudaDir, windowsSystemCudaDirs: null };
  }

  // Single in-flight Whisper download (FTUE / Settings). Cancel clears this ref.
  let activeModelDownload = null;
  // Service-scoped so the storage busy gate (hasActiveDownloadsOrSetup) sees
  // in-flight Parakeet setups started through registerIpc.
  const parakeetSetupControllers = new Map();

  const transcriptionQueueState = createTranscriptionQueueState();
  // meetingId → in-flight job promise (admission lock; reject duplicate retry/resume).
  const inFlightJobsByMeetingId = new Map();
  const inFlightAttemptTokenByMeetingId = new Map();
  // Bumped on cancel/delete so mid-preflight awaits observe abortion without a child yet.
  const jobEpochByMeetingId = new Map();

  function publishTranscriptionQueueState() {
    // String literal keeps Phase 0 push-channel source scans honest.
    sendToRenderer(
      'transcription-queue-state',
      buildTranscriptionQueueStatePayload(transcriptionQueueState),
    );
  }

  function getBusyTranscriptionJobCount() {
    return countBusyTranscriptionJobs(transcriptionQueueState);
  }

  function getTranscriptionQueueStatePayload() {
    return buildTranscriptionQueueStatePayload(transcriptionQueueState);
  }

  /**
   * Patch an in-memory Activity job title after History/Activity rename.
   * Metadata remains source of truth; queue title is a cache for Home.
   */
  function syncMeetingTitleToQueue(meetingId, title) {
    const id = String(meetingId || '').trim();
    if (!id || !transcriptionQueueState.jobsByMeetingId.has(id)) {
      return { updated: false };
    }
    upsertQueueJob(transcriptionQueueState, {
      meetingId: id,
      title: String(title || '').trim(),
    });
    publishTranscriptionQueueState();
    return { updated: true };
  }

  function getJobEpoch(meetingId) {
    return jobEpochByMeetingId.get(String(meetingId || '').trim()) || 0;
  }

  function bumpJobEpoch(meetingId) {
    const id = String(meetingId || '').trim();
    const next = getJobEpoch(id) + 1;
    jobEpochByMeetingId.set(id, next);
    return next;
  }

  function throwIfJobBlocked(meetingId, epoch) {
    if (isQuitCommitted()) {
      const quitError = new Error('Transcription was skipped because the app is quitting.');
      quitError.code = 'TRANSCRIPTION_QUIT_SKIPPED';
      throw quitError;
    }
    if (isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
      const deletedError = new Error('Meeting was deleted before transcription finished.');
      deletedError.code = 'TRANSCRIPTION_DELETED';
      throw deletedError;
    }
    if (
      isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
      || getJobEpoch(meetingId) !== epoch
    ) {
      const cancelError = new Error(USER_CANCELLED_TRANSCRIPTION_ERROR);
      cancelError.code = 'TRANSCRIPTION_CANCELLED';
      throw cancelError;
    }
  }

  async function terminateActiveTranscriptionComputeJobs(meetingId) {
    const targetMeetingId = String(meetingId || '').trim();
    if (!targetMeetingId) {
      return 0;
    }
    const jobs = getActiveWallClockJobs().filter((job) => {
      if (!job || typeof job.label !== 'string') {
        return false;
      }
      if (String(job.meetingId || '').trim() !== targetMeetingId) {
        return false;
      }
      return /^(Transcription|Speaker-guided transcription|Speaker identification|Transcription retry|Meeting lookup|Meeting status update)(\b|$)/i
        .test(job.label.trim());
    });
    await Promise.all(jobs.map(async (job) => {
      if (typeof job.terminate !== 'function') {
        return;
      }
      try {
        await job.terminate();
      } catch (_error) {
        // Best-effort.
      }
    }));
    return jobs.length;
  }

  async function awaitInFlightJobSettlement(meetingId) {
    const inflight = inFlightJobsByMeetingId.get(String(meetingId || '').trim());
    if (!inflight) {
      return;
    }
    try {
      await inflight;
    } catch (_error) {
      // Settlement only — errors are handled by the job catch path.
    }
  }

  /**
   * Establish a delete tombstone. Active jobs are terminated and awaited;
   * queued jobs retain the guard asynchronously so delete IPC cannot hang
   * behind an unrelated FIFO head (30–120 minute transcription).
   * Tombstone stays until clearMeetingDeleteGuard (generation-owned).
   */
  async function cancelJobForDelete(meetingId) {
    const id = String(meetingId || '').trim();
    if (!id) {
      return { cancelled: false, tombstoned: false, generation: null };
    }

    return enqueueMeetingControl(id, async () => {
      // Unconditional — even with no in-memory job — so concurrent Retry/Resume
      // cannot admit while meeting_manager delete is still running.
      const generation = markTranscriptionJobDeleted(transcriptionQueueState, id);
      bumpJobEpoch(id);

      const job = transcriptionQueueState.jobsByMeetingId.get(id);
      const hasInflight = inFlightJobsByMeetingId.has(id);
      const isActiveTarget = shouldTerminateComputeJobsForMeeting({
        activeMeetingId: transcriptionQueueState.activeMeetingId,
        targetMeetingId: id,
      });

      if (isActiveTarget) {
        await terminateActiveTranscriptionComputeJobs(id);
      }

      if (job) {
        removeQueueJob(transcriptionQueueState, id, { clearCancelFlag: false });
        publishTranscriptionQueueState();
      }

      if (isActiveTarget) {
        // Active: await settlement so artifact writes stop before meeting_manager delete.
        await awaitInFlightJobSettlement(id);
        publishTranscriptionQueueState();
        return {
          cancelled: Boolean(job || hasInflight),
          tombstoned: true,
          generation,
          deferredSettlement: false,
        };
      }

      // Queued / no active slot: return immediately. Guard stays until
      // clearMeetingDeleteGuard after delete (and deferred settlement if needed).
      publishTranscriptionQueueState();
      return {
        cancelled: Boolean(job || hasInflight),
        tombstoned: true,
        generation,
        deferredSettlement: hasInflight,
      };
    });
  }

  function clearMeetingDeleteGuard(meetingId, expectedGeneration = null) {
    const id = String(meetingId || '').trim();
    if (!id) {
      return Promise.resolve({ cleared: false, deferred: false });
    }

    return enqueueMeetingControl(id, async () => {
      const currentGeneration = getTranscriptionDeleteGuardGeneration(
        transcriptionQueueState,
        id,
      );
      if (expectedGeneration != null && currentGeneration !== expectedGeneration) {
        return { cleared: false, deferred: false, stale: true };
      }
      if (currentGeneration == null && !isTranscriptionJobDeleted(transcriptionQueueState, id)) {
        return { cleared: false, deferred: false };
      }

      const generationToClear = expectedGeneration != null
        ? expectedGeneration
        : currentGeneration;

      const finishClear = () => {
        if (generationToClear != null
          && getTranscriptionDeleteGuardGeneration(transcriptionQueueState, id) !== generationToClear) {
          return false;
        }
        const clearedTombstone = clearTranscriptionJobDeleteTombstone(
          transcriptionQueueState,
          id,
          generationToClear,
        );
        const clearedCancel = clearTranscriptionJobCancelFlag(transcriptionQueueState, id);
        if (clearedTombstone || clearedCancel) {
          publishTranscriptionQueueState();
        }
        return clearedTombstone || clearedCancel;
      };

      if (inFlightJobsByMeetingId.has(id)) {
        // Do not block delete IPC on FIFO wait — clear after the closure settles.
        void awaitInFlightJobSettlement(id).then(() => {
          void enqueueMeetingControl(id, async () => {
            finishClear();
          });
        });
        return { cleared: false, deferred: true, generation: generationToClear };
      }

      return { cleared: finishClear(), deferred: false, generation: generationToClear };
    });
  }

  /**
   * Single admission point: reject duplicate jobs and delete tombstones.
   * Queue row mutation happens only after admission checks pass.
   */
  function admitMeetingTranscriptionJob(options = {}) {
    const request = snapshotTranscriptionRequest(options.request);
    if ((!request || request.engine !== 'parakeet') && allowLegacyWhisperJobsForTests !== true) {
      // Whisper stays in the tree until H-3 but no new job may reach it.
      throw createRetiredWhisperError();
    }
    const jobOptions = request
      ? {
        ...options,
        request,
        ...(request.engine === 'whisper'
          ? { language: request.language, modelSize: request.modelSize }
          : {}),
      }
      : { ...options };
    const meetingId = String(jobOptions.meetingId || '').trim();
    if (!meetingId) {
      throw new Error('Transcription job requires meetingId');
    }
    if (isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
      const error = new Error('Meeting was deleted before transcription finished.');
      error.code = 'TRANSCRIPTION_DELETED';
      throw error;
    }
    if (isTranscriptionJobCancelled(transcriptionQueueState, meetingId)) {
      const error = new Error(USER_CANCELLED_TRANSCRIPTION_ERROR);
      error.code = 'TRANSCRIPTION_CANCELLED';
      throw error;
    }
    if (inFlightJobsByMeetingId.has(meetingId)) {
      const error = new Error('A transcription job is already in progress for this meeting.');
      error.code = 'TRANSCRIPTION_ALREADY_IN_FLIGHT';
      throw error;
    }

    upsertQueueJob(transcriptionQueueState, {
      meetingId,
      status: QUEUE_JOB_STATUSES.queued,
      phase: QUEUE_JOB_PHASES.queued,
      title: jobOptions.title || '',
      durationSeconds: Number(jobOptions.durationSeconds) || 0,
      percent: null,
    });
    publishTranscriptionQueueState();

    const epoch = getJobEpoch(meetingId);
    const attemptToken = {};
    inFlightAttemptTokenByMeetingId.set(meetingId, attemptToken);
    const promise = (request?.engine === 'parakeet'
      ? runParakeetMeetingJob({ ...jobOptions, meetingId, epoch, attemptToken })
      : runMeetingTranscriptionJob({ ...jobOptions, meetingId, epoch }))
      .finally(() => {
        const isCurrentInFlight = inFlightJobsByMeetingId.get(meetingId) === promise;
        if (isCurrentInFlight) {
          inFlightJobsByMeetingId.delete(meetingId);
          if (inFlightAttemptTokenByMeetingId.get(meetingId) === attemptToken) {
            inFlightAttemptTokenByMeetingId.delete(meetingId);
          }
          // Delete tombstones stay until clearMeetingDeleteGuard after delete settles.
          // Only clear cancel flags for the active attempt so a superseded queued-cancel
          // closure settling after an immediate Retry cannot clear the new Retry's flag.
          if (!isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
            clearTranscriptionJobCancelFlag(transcriptionQueueState, meetingId);
          }
        }
      });
    inFlightJobsByMeetingId.set(meetingId, promise);
    return promise;
  }

  function getMeetingDetails(meetingId, registerProcess = null) {
    const recordingsDir = getRecordingsDir();
    return new Promise((resolve, reject) => {
      let python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
        '--recordings-dir', recordingsDir,
        'get',
        meetingId,
      ]), { cwd: pythonConfig.backendPath });
      if (typeof registerProcess === 'function') {
        python = registerProcess(python);
      }
      const processOutput = collectPythonProcessOutput(python, { jsonResult: true });

      python.on('close', (code) => {
        try {
          processOutput.assertStdoutWithinLimit();
        } catch (error) {
          reject(error);
          return;
        }
        if (code !== 0) {
          reject(new Error(processOutput.getStderr().trim() || 'Meeting not found.'));
          return;
        }
        try {
          resolve(JSON.parse(processOutput.getStdout()));
        } catch (error) {
          reject(new Error(`Failed to parse meeting details: ${error.message}`));
        }
      });
      python.on('error', reject);
    });
  }

  /**
   * Bounded meeting lookup. Every meeting_manager child spawned inside the
   * compute-queue slot must be wall-clocked so a hung child cannot wedge the
   * queue (AGENTS.md compute-queue invariant).
   */
  function lookupMeetingById(meetingId) {
    return runWallClockComputeAction({
      timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
      label: 'Meeting lookup',
      meetingId,
      terminateProcess: terminateProcessBestEffort,
      action: (registerProcess) => getMeetingDetails(meetingId, registerProcess),
    });
  }

  function updateMeetingTranscriptionStatus(meetingId, {
    status,
    language,
    model,
    duration,
    transcriptionDevice,
    transcriptionComputeType,
    transcriptionError,
    clearError = false,
  } = {}, registerProcess = null) {
    const recordingsDir = getRecordingsDir();
    const args = [
      '--recordings-dir', recordingsDir,
      'update-transcription',
      meetingId,
      '--status', status,
    ];
    if (language) {
      args.push('--language', String(language));
    }
    if (model) {
      args.push('--model', String(model));
    }
    if (duration !== undefined && duration !== null) {
      args.push('--duration', String(duration || 0));
    }
    if (transcriptionDevice) {
      args.push('--device', String(transcriptionDevice));
    }
    if (transcriptionComputeType) {
      args.push('--compute-type', String(transcriptionComputeType));
    }
    if (clearError) {
      args.push('--clear-error');
    } else if (transcriptionError) {
      args.push('--error', sanitizeTranscriptionError(transcriptionError));
    }

    return new Promise((resolve, reject) => {
      let python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', args), {
        cwd: pythonConfig.backendPath,
      });
      if (typeof registerProcess === 'function') {
        python = registerProcess(python);
      }
      const processOutput = collectPythonProcessOutput(python, { jsonResult: true });
      python.on('close', (code) => {
        try {
          processOutput.assertStdoutWithinLimit();
        } catch (error) {
          reject(error);
          return;
        }
        if (code !== 0) {
          reject(new Error(processOutput.getStderr().trim() || 'Failed to update meeting status.'));
          return;
        }
        try {
          resolve(JSON.parse(processOutput.getStdout()));
        } catch (error) {
          reject(new Error(`Failed to parse updated meeting: ${error.message}`));
        }
      });
      python.on('error', reject);
    });
  }

  /**
   * Bounded durable-status write for use inside the compute-queue slot.
   * Same invariant as lookupMeetingById: no unbounded meeting_manager child
   * may run while holding the queue.
   */
  function updateMeetingTranscriptionStatusBounded(meetingId, updates) {
    return runWallClockComputeAction({
      timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
      label: 'Meeting status update',
      meetingId,
      terminateProcess: terminateProcessBestEffort,
      action: (registerProcess) => updateMeetingTranscriptionStatus(meetingId, updates, registerProcess),
    });
  }

  /**
   * Bounded AI-metadata write for use inside the compute-queue slot.
   * Same invariant as lookupMeetingById / updateMeetingTranscriptionStatusBounded.
   */
  function updateMeetingAiMetadataBounded(meetingId, updates) {
    if (typeof updateMeetingAiMetadata !== 'function') {
      return Promise.resolve(null);
    }
    return runWallClockComputeAction({
      timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
      label: 'Meeting AI metadata update',
      meetingId,
      terminateProcess: terminateProcessBestEffort,
      action: (registerProcess) => updateMeetingAiMetadata(meetingId, updates, registerProcess),
    });
  }

  async function resolveDiarizationAvailability({ registerProcess } = {}) {
    let cudaStatus = null;
    if (process.platform === 'linux') {
      if (typeof resolveCudaStatusForTranscription === 'function') {
        cudaStatus = await resolveCudaStatusForTranscription({ registerProcess });
      } else {
        const error = new Error('Linux speaker identification requires the live CUDA runtime resolver.');
        error.code = 'LINUX_CUDA_RESOLVER_UNAVAILABLE';
        throw error;
      }
    } else if (process.platform === 'win32' && isStoreDistributionMode() && typeof getCachedCudaStatus === 'function') {
      cudaStatus = getCachedCudaStatus({ allowStale: true }) || getCachedCudaStatus();
    }
    return {
      availability: getDiarizationAvailability(process.platform, process.arch, { cudaStatus }),
      cudaStatus,
    };
  }

  /**
   * True only when the user actually opted into speaker identification and the
   * install is expected to work. `notConfigured` / `downloading` / `validating`
   * are ordinary opt-out states, NOT failures: `packCache.reason` and
   * `runtimeCache.reason` are non-null whenever the artifacts are simply absent
   * (see `checkSpeakrsModelCache` / `checkSpeakrsRuntimeCache` in
   * `src/ai-addon/manifest-store.js`). Treating those reasons as failures makes
   * every meeting on every platform carry durable `ai.diarization` error
   * metadata for a feature the user never enabled.
   */
  function isDiarizationFailureExpectedToRun(diarizationStatus) {
    if (!diarizationStatus) {
      return false;
    }
    return diarizationStatus.status === 'error' || diarizationStatus.setupComplete === true;
  }

  /**
   * Mirrors the cache gating in `requireDiarizationComputeAdmission`: a `reason`
   * is only meaningful when the matching cache is actually invalid.
   */
  function resolveSpeakrsFailureReason(engine, diarizationStatus) {
    if (engine !== 'speakrs' || !isDiarizationFailureExpectedToRun(diarizationStatus)) {
      return null;
    }
    return diarizationStatus.error
      || (diarizationStatus.runtimeCache?.valid !== true ? diarizationStatus.runtimeCache?.reason : null)
      || (diarizationStatus.packCache?.valid !== true ? diarizationStatus.packCache?.reason : null)
      || null;
  }

  async function resolveGuidedDiarizationStatus({ registerProcess } = {}) {
    let diarizationAvailability = null;
    let diarizationStatus = null;
    let engine = null;
    let catalogModelRef = null;
    try {
      const preliminaryStatus = await checkAiAddonSetupStatus(getAiAddonRuntimeOptions({
        computeAdmission: false,
        cudaStatus: typeof getCachedCudaStatus === 'function'
          ? getCachedCudaStatus({ allowStale: true })
          : null,
      }));
      const preliminaryDiarization = preliminaryStatus && preliminaryStatus.features
        && preliminaryStatus.features.diarization;
      if (
        !canStartGuidedDiarization({
          status: preliminaryDiarization && preliminaryDiarization.status,
          setupComplete: preliminaryDiarization && preliminaryDiarization.setupComplete,
          engine: preliminaryDiarization && preliminaryDiarization.engine,
          modelRef: preliminaryDiarization ? getDiarizationModelRef(preliminaryDiarization.modelId) : null,
        })
        && !isDiarizationFailureExpectedToRun(preliminaryDiarization)
      ) {
        return null;
      }

      const availabilityResult = await resolveDiarizationAvailability({ registerProcess });
      diarizationAvailability = availabilityResult.availability;
      const cudaStatus = availabilityResult.cudaStatus;
      if (!diarizationAvailability.supported || !diarizationAvailability.runtimeDevice) {
        return null;
      }
      const needsComputeAdmission = Boolean(
        preliminaryDiarization
        && (
          preliminaryDiarization.setupComplete === true
          || canStartGuidedDiarization({
            status: preliminaryDiarization.status,
            setupComplete: preliminaryDiarization.setupComplete,
            engine: preliminaryDiarization.engine,
            modelRef: getDiarizationModelRef(preliminaryDiarization.modelId),
          })
        )
      );
      const aiStatus = needsComputeAdmission
        ? await checkAiAddonSetupStatus(getAiAddonRuntimeOptions({
          computeAdmission: true,
          cudaStatus,
        }))
        : preliminaryStatus;
      diarizationStatus = aiStatus && aiStatus.features && aiStatus.features.diarization;
      catalogModelRef = diarizationStatus ? getDiarizationModelRef(diarizationStatus.modelId) : null;
      engine = resolveSpawnDiarizationEngine(diarizationStatus && diarizationStatus.engine);
      assertSpeakrsOnlyEngine(engine);
      if (canStartGuidedDiarization({
        status: diarizationStatus && diarizationStatus.status,
        setupComplete: diarizationStatus && diarizationStatus.setupComplete,
        engine: diarizationStatus && diarizationStatus.engine,
      })) {
        return {
          engine: engine || 'speakrs',
          modelId: diarizationStatus.modelId,
          modelRef: catalogModelRef || diarizationStatus.modelId || null,
          requiredDevice: diarizationAvailability.runtimeDevice,
        };
      }
      const speakrsFailure = resolveSpeakrsFailureReason(engine, diarizationStatus);
      if (speakrsFailure) {
        sendToRenderer(
          'transcription-progress',
          `Speaker identification is unavailable; continuing with normal transcription. ${speakrsFailure}\n`,
        );
        return {
          engine,
          modelId: diarizationStatus.modelId,
          modelRef: catalogModelRef || diarizationStatus.modelId || null,
          requiredDevice: diarizationAvailability.runtimeDevice,
          error: speakrsFailure,
        };
      }
    } catch (error) {
      if (error && error.code === 'UNKNOWN_DIARIZATION_ENGINE') {
        return null;
      }
      sendToRenderer(
        'transcription-progress',
        `Speaker identification status unavailable; continuing with normal transcription. ${error.message}\n`,
      );
      // Only surface a durable failure when the user actually configured the
      // feature. If the status probe itself threw we cannot tell, so degrade
      // silently rather than inventing an error for an opt-out user.
      if (diarizationAvailability && diarizationAvailability.runtimeDevice && isDiarizationFailureExpectedToRun(diarizationStatus)) {
        return {
          engine,
          modelId: diarizationStatus && diarizationStatus.modelId || null,
          modelRef: catalogModelRef || diarizationStatus && diarizationStatus.modelId || null,
          requiredDevice: diarizationAvailability.runtimeDevice,
          error: error.message,
        };
      }
    }
    return null;
  }

  async function requireDiarizationComputeAdmission(expectedEngine, { registerProcess } = {}) {
    const { availability, cudaStatus } = await resolveDiarizationAvailability({ registerProcess });
    if (!availability.supported || !availability.runtimeDevice) {
      throw new Error(availability.reason || 'Speaker identification is not supported on this platform.');
    }
    const aiStatus = await checkAiAddonSetupStatus(getAiAddonRuntimeOptions({
      computeAdmission: true,
      cudaStatus,
    }));
    const diarizationStatus = aiStatus && aiStatus.features && aiStatus.features.diarization;
    const catalogModelRef = diarizationStatus ? getDiarizationModelRef(diarizationStatus.modelId) : null;
    const engine = resolveSpawnDiarizationEngine(diarizationStatus && diarizationStatus.engine);
    assertSpeakrsOnlyEngine(engine);
    const speakrsRuntimeError = expectedEngine === 'speakrs' && diarizationStatus?.runtimeCache?.valid !== true
      ? diarizationStatus?.runtimeCache?.reason || 'Speakrs runtime integrity validation failed.'
      : null;
    if (speakrsRuntimeError || (expectedEngine && engine !== expectedEngine) || !canStartGuidedDiarization({
      status: diarizationStatus && diarizationStatus.status,
      setupComplete: diarizationStatus && diarizationStatus.setupComplete,
      engine: diarizationStatus && diarizationStatus.engine,
    })) {
      throw new Error(
        speakrsRuntimeError
        || diarizationStatus?.error
        || diarizationStatus?.runtimeCache?.reason
        || 'Speaker identification setup is not ready.',
      );
    }
    throwIfPackagedSpeakrsCliMissing(engine);
    return { diarizationStatus, catalogModelRef, engine, requiredDevice: availability.runtimeDevice };
  }

  async function persistGuidedDiarizationArtifacts(meeting, diarizationStatus, diarizationResult) {
    if (!meeting || !meeting.id || !meeting.audioPath || !diarizationResult || typeof updateMeetingAiMetadata !== 'function') {
      return null;
    }

    const speakerSidecarPath = meeting.audioPath.replace(/\.[^/.]+$/, '.speakers.json');
    if (!isSafeRecordingsJsonPath({ filePath: speakerSidecarPath, recordingsDir: getRecordingsDir() })) {
      throw new Error('Speaker segment file must be a JSON file in the recordings directory.');
    }

    const sidecarPayload = buildSpeakerSidecarPayload({
      diarizationResult,
      audioPath: meeting.audioPath,
      segmentsPath: speakerSidecarPath,
    });
    // Bind the speaker text to the exact committed Markdown used by summaries.
    const transcriptText = await fs.promises.readFile(meeting.transcriptPath, 'utf8');
    sidecarPayload.sourceTranscriptHash = `sha256:${crypto.createHash('sha256')
      .update(transcriptText.replace(/\r\n/g, '\n').replace(/\r/g, '\n'), 'utf8').digest('hex')}`;
    await fs.promises.writeFile(
      path.resolve(speakerSidecarPath),
      `${JSON.stringify(sidecarPayload, null, 2)}\n`,
      'utf8',
    );

    const updatedMeeting = await updateMeetingAiMetadataBounded(meeting.id, {
      diarization: buildGuidedDiarizationAiMetadata({
        diarizationResult,
        diarizationStatus,
        segmentsPath: speakerSidecarPath,
        status: 'completed',
      }),
    });
    return { speakerSidecarPath, meeting: updatedMeeting };
  }

  async function persistDiarizationFailureArtifacts(meetingId, diarizationStatus, errorMessage) {
    if (!meetingId || typeof updateMeetingAiMetadata !== 'function') {
      return null;
    }
    return updateMeetingAiMetadataBounded(meetingId, {
      diarization: buildGuidedDiarizationAiMetadata({
        diarizationStatus,
        status: 'error',
        error: errorMessage,
      }),
    });
  }

  function speakerLabelSortKey(rawLabel) {
    const text = String(rawLabel || '').trim();
    const lastSep = text.lastIndexOf('_');
    const suffix = lastSep >= 0 ? text.slice(lastSep + 1) : text;
    if (/^\d+$/.test(suffix)) {
      return [0, Number(suffix), text];
    }
    return [1, 0, text];
  }

  function buildNormalizedSpeakerLabelMap(speakerSegments) {
    const rawLabels = [...new Set(
      (Array.isArray(speakerSegments) ? speakerSegments : [])
        .map((turn) => String(turn && turn.speaker || '').trim())
        .filter(Boolean),
    )].sort((a, b) => {
      const ka = speakerLabelSortKey(a);
      const kb = speakerLabelSortKey(b);
      if (ka[0] !== kb[0]) return ka[0] - kb[0];
      if (ka[0] === 0 && ka[1] !== kb[1]) return ka[1] - kb[1];
      return ka[2].localeCompare(kb[2]);
    });
    const map = new Map();
    rawLabels.forEach((raw, index) => {
      map.set(raw, `Speaker ${index + 1}`);
    });
    return map;
  }

  function attachSpeakerLabelsToCaptionCues(cues, speakerSegments) {
    const normalizedCues = normalizeSubtitleCues(cues);
    const turns = Array.isArray(speakerSegments)
      ? speakerSegments.filter((turn) => turn && Number.isFinite(Number(turn.start))
        && Number.isFinite(Number(turn.end)) && Number(turn.end) > Number(turn.start)
        && String(turn.speaker || '').trim())
      : [];
    if (turns.length === 0 || normalizedCues.length === 0) {
      return normalizedCues;
    }
    const labelMap = buildNormalizedSpeakerLabelMap(turns);
    return normalizedCues.map((cue) => {
      const cueStart = cue.startMs / 1000;
      const cueEnd = cue.endMs / 1000;
      let bestSpeaker = null;
      let bestOverlap = 0;
      let bestDuration = 0;
      for (const turn of turns) {
        const tStart = Number(turn.start);
        const tEnd = Number(turn.end);
        const overlap = Math.max(0, Math.min(cueEnd, tEnd) - Math.max(cueStart, tStart));
        const duration = Math.max(0, tEnd - tStart);
        if (overlap > bestOverlap || (overlap > 0 && overlap === bestOverlap && duration > bestDuration)) {
          bestSpeaker = String(turn.speaker).trim();
          bestOverlap = overlap;
          bestDuration = duration;
        }
      }
      if (bestSpeaker) {
        return { ...cue, speaker: labelMap.get(bestSpeaker) || 'Unknown' };
      }
      return { ...cue, speaker: cue.speaker || 'Unknown' };
    });
  }

  function resolveCaptionEngineName(transcriptionResult, fallbackEngine = 'faster-whisper') {
    const raw = String(
      (transcriptionResult && (transcriptionResult.captionEngine || transcriptionResult.engine)) || fallbackEngine,
    ).trim().toLowerCase();
    if (raw === 'parakeet') return 'parakeet';
    if (raw === 'mlx-whisper' || raw === 'lightning-whisper-mlx' || raw === 'mlx') return 'mlx-whisper';
    return 'faster-whisper';
  }

  async function writeCaptionsSidecarFile({
    targetPath,
    sourceMarkdown,
    engine,
    timingPrecision = 'segment',
    cues,
  }) {
    if (!targetPath || !sourceMarkdown || !Array.isArray(cues) || cues.length === 0) {
      return null;
    }
    const normalizedCues = normalizeSubtitleCues(cues);
    if (normalizedCues.length === 0) {
      return null;
    }
    const recordingsDir = getRecordingsDir();
    if (!isSafeRecordingsJsonPath({ filePath: targetPath, recordingsDir })) {
      throw new Error('Captions sidecar must be a JSON file in the recordings directory.');
    }
    const normalizedMarkdown = String(sourceMarkdown).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const sourceTranscriptHash = `sha256:${crypto.createHash('sha256').update(normalizedMarkdown, 'utf8').digest('hex')}`;
    const payload = {
      schemaVersion: CAPTIONS_SCHEMA_VERSION,
      sourceTranscriptHash,
      engine: resolveCaptionEngineName({ captionEngine: engine }),
      timingPrecision: timingPrecision === 'word' ? 'word' : 'segment',
      cues: normalizedCues,
    };
    const resolvedTarget = path.resolve(targetPath);
    const jsonText = `${JSON.stringify(payload, null, 2)}\n`;
    if (typeof fs.promises.rename === 'function') {
      const parsed = path.parse(resolvedTarget);
      const tempPath = path.join(parsed.dir, `.${parsed.base}.${process.pid}.${Date.now()}.tmp`);
      await fs.promises.writeFile(tempPath, jsonText, 'utf8');
      try {
        await fs.promises.rename(tempPath, resolvedTarget);
      } catch (error) {
        await fs.promises.rm(tempPath, { force: true }).catch(() => {});
        throw error;
      }
    } else {
      await fs.promises.writeFile(resolvedTarget, jsonText, 'utf8');
    }
    return resolvedTarget;
  }

  async function writeAttemptCaptionsSidecar({
    audioFile,
    attemptId = null,
    transcriptMarkdown = '',
    transcriptPath = null,
    transcriptionResult = null,
    postPassDiarizationResult = null,
  }) {
    const rawCues = transcriptionResult && Array.isArray(transcriptionResult.captionCues)
      ? transcriptionResult.captionCues
      : null;
    if (!rawCues || rawCues.length === 0 || !audioFile) {
      return null;
    }
    let markdown = transcriptMarkdown;
    if (!markdown && transcriptPath) {
      markdown = await fs.promises.readFile(transcriptPath, 'utf8');
    }
    if (!markdown || !markdown.trim()) {
      return null;
    }
    const cues = postPassDiarizationResult && Array.isArray(postPassDiarizationResult.speakerSegments)
      ? attachSpeakerLabelsToCaptionCues(rawCues, postPassDiarizationResult.speakerSegments)
      : rawCues;
    const parsedAudio = path.parse(audioFile);
    const targetPath = attemptId
      ? path.join(parsedAudio.dir, `${parsedAudio.name}.captions-${attemptId}.json`)
      : path.join(parsedAudio.dir, `${parsedAudio.name}.captions.json`);
    return writeCaptionsSidecarFile({
      targetPath,
      sourceMarkdown: markdown,
      engine: resolveCaptionEngineName(transcriptionResult, getTranscriberBackendName().includes('mlx') ? 'mlx-whisper' : 'faster-whisper'),
      timingPrecision: (transcriptionResult && transcriptionResult.captionTimingPrecision) || 'segment',
      cues,
    });
  }

  async function cleanupAttemptCaptionsSidecar(captionsPath) {
    if (!captionsPath || typeof fs?.promises?.rm !== 'function') {
      return;
    }
    await fs.promises.rm(captionsPath, { force: true }).catch(() => {});
  }

  function runPostPassDiarizationProcess({
    audioPath,
    segments,
    outputPath,
    modelRef,
    speakerCount,
    requiredDevice,
    engine,
    registerProcess,
  }) {
    return new Promise(async (resolve, reject) => {
      let tempSegmentsPath = null;
      try {
        const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'avanevis-diarization-segments-'));
        tempSegmentsPath = path.join(tempDir, 'segments.json');
        await fs.promises.writeFile(tempSegmentsPath, JSON.stringify({ segments }, null, 2), 'utf8');

        const python = spawnTrackedPython(buildManagedDiarizationArgs({
          audioPath,
          segmentsJsonPath: tempSegmentsPath,
          outputPath,
          modelRef,
          speakerCount,
          requiredDevice,
          engine,
        }), {
          cwd: pythonConfig.backendPath,
          env: buildDiarizationChildEnv({ engine, requiredDevice }),
        });
        registerProcess(python);

        let output = '';
        let errorOutput = '';
        const stdoutOverflow = { overflowed: false };

        python.stdout.on('data', (data) => {
          output = appendSpawnJsonStdout(output, data, stdoutOverflow);
        });

        python.stderr.on('data', (data) => {
          const stderrChunk = data.toString();
          errorOutput = appendSpawnLogBuffer(errorOutput, stderrChunk);
          for (const line of stderrChunk.split(/\r?\n/)) {
            const progressEvent = parseAiBackendProgressLine(line, 'diarization');
            if (progressEvent) {
              sendToRenderer('diarization-progress', progressEvent);
            }
          }
        });

        python.on('close', (code) => {
          if (tempSegmentsPath) {
            fs.promises.rm(path.dirname(tempSegmentsPath), { recursive: true, force: true }).catch(() => {});
          }
          if (stdoutOverflow.overflowed) {
            reject(new Error('Speaker diarization output exceeded the maximum allowed size.'));
            return;
          }
          if (code === 0) {
            try {
              resolve(JSON.parse(output));
            } catch (error) {
              reject(new Error(`Failed to parse diarization result: ${error.message}`));
            }
            return;
          }
          const reason = summarizeDiarizationError(errorOutput);
          reject(new Error(reason || 'Speaker diarization failed.'));
        });

        python.on('error', (error) => {
          if (tempSegmentsPath) {
            fs.promises.rm(path.dirname(tempSegmentsPath), { recursive: true, force: true }).catch(() => {});
          }
          reject(error);
        });
      } catch (error) {
        if (tempSegmentsPath) {
          fs.promises.rm(path.dirname(tempSegmentsPath), { recursive: true, force: true }).catch(() => {});
        }
        reject(error);
      }
    });
  }

  async function runNormalTranscriptionWithCudaFallback({
    audioFile,
    outputPath = null,
    language,
    modelSize,
    registerProcess,
    beforeSpawn = null,
  }) {
    if (process.platform === 'win32') {
      const { windowsCudaDir, windowsSystemCudaDirs } = await resolveWindowsCudaTarget(registerProcess);
      const hasWindowsCuda = Boolean(windowsCudaDir || (Array.isArray(windowsSystemCudaDirs) && windowsSystemCudaDirs.length > 0));
      if (typeof beforeSpawn === 'function') beforeSpawn();
      if (isStoreDistributionMode() && !windowsCudaDir && hasWindowsCuda) {
        try {
          return await runTranscriptionProcess({
            audioFile, outputPath, language, modelSize, windowsCudaDir, windowsSystemCudaDirs, registerProcess,
            device: 'cuda',
          });
        } catch (error) {
          if (!isRetryableCudaTranscriptionError(error && error.message)) {
            throw error;
          }
          sendToRenderer(
            'transcription-progress',
            'GPU transcription failed because system CUDA runtime libraries could not be loaded. Retrying on CPU; this may take significantly longer.\n',
          );
          if (typeof beforeSpawn === 'function') beforeSpawn();
          return runTranscriptionProcess({
            audioFile, outputPath, language, modelSize, registerProcess,
            device: 'cpu',
          });
        }
      }
      return runTranscriptionProcess({
        audioFile, outputPath, language, modelSize, windowsCudaDir, windowsSystemCudaDirs, registerProcess,
        device: hasWindowsCuda ? 'cuda' : 'cpu',
      });
    }
    // No managed tree keeps Linux Core Beta on CPU. A present tree with
    // a non-ready status fails closed; uninstall restores CPU.
    if (process.platform === 'linux') {
      if (process.arch !== 'x64') {
        if (typeof beforeSpawn === 'function') beforeSpawn();
        return runTranscriptionProcess({ audioFile, outputPath, language, modelSize, device: 'cpu', registerProcess });
      }
      const status = typeof resolveCudaStatusForTranscription === 'function'
        ? await resolveCudaStatusForTranscription({ registerProcess })
        : null;
      if (status) {
        if (!isLinuxCudaStatusReadyForAdmission(status)) {
          const error = new Error(status.error || `Linux CUDA runtime is unavailable (${status.statusCode || 'unknown'}).`);
          error.code = 'LINUX_CUDA_UNAVAILABLE';
          throw error;
        }
        if (typeof beforeSpawn === 'function') beforeSpawn();
        return runTranscriptionProcess({
          audioFile,
          outputPath,
          language,
          modelSize,
          device: 'cuda',
          linuxCudaEnabled: true,
          registerProcess,
        });
      }
      // Core Beta remains CPU-only until the user installs a managed CUDA runtime.
      if (typeof beforeSpawn === 'function') beforeSpawn();
      return runTranscriptionProcess({ audioFile, outputPath, language, modelSize, device: 'cpu', registerProcess });
    }
    if (typeof beforeSpawn === 'function') {
      beforeSpawn();
    }
    try {
      return await runTranscriptionProcess({
        audioFile,
        outputPath,
        language,
        modelSize,
        device: 'auto',
        registerProcess,
      });
    } catch (error) {
      if (!isRetryableCudaTranscriptionError(error && error.message)) {
        throw error;
      }
      sendToRenderer(
        'transcription-progress',
        'GPU transcription failed because CUDA runtime libraries could not be loaded. Retrying on CPU; this may take significantly longer.\n',
      );
      if (typeof beforeSpawn === 'function') {
        beforeSpawn();
      }
      return runTranscriptionProcess({
        audioFile,
        outputPath,
        language,
        modelSize,
        device: 'cpu',
        registerProcess,
      });
    }
  }

  function resolveParakeetBundledSitePackages(adapterId) {
    if (!isCpuParakeetAdapter(adapterId)) {
      return '';
    }
    return resolveBundledSitePackagesDir({
      pythonExe: pythonConfig.pythonExe,
      platform: process.platform,
      fsModule: fs,
      pathModule: path,
    }) || '';
  }

  async function probeParakeetAtRuntime(runtimePath, expectedDevice, registerProcess, { adapterId = null } = {}) {
    const windowsSystemCudaDirs = await getParakeetSystemCudaDirs(expectedDevice);
    if (requiresStoreParakeetCuda(expectedDevice) && windowsSystemCudaDirs.length === 0) {
      return { device: 'cpu', deviceAvailable: false };
    }
    const executable = resolveParakeetPythonExecutable({
      pythonExe: pythonConfig.pythonExe, backendPath: pythonConfig.backendPath,
      runtimeDir: runtimePath,
      cacheRoot: parakeetInterpreterCacheRoot(app.getPath('userData'), path),
    });
    const args = getBackendModuleArgs('transcription.parakeet_bootstrap',
      buildParakeetBootstrapArgs({
        backendPath: pythonConfig.backendPath,
        runtimeDir: runtimePath,
        pthFile: resolveEmbeddedPythonPth(executable, fs),
        bundledSitePackages: resolveParakeetBundledSitePackages(adapterId),
        commandArgs: buildParakeetDeviceProbeArgs(expectedDevice),
      }));
    const stdout = await launchParakeetBootstrap({
      spawnParakeetPython: spawnParakeetPython
        ? (args, options) => spawnParakeetWithStoreCache(args, options, windowsSystemCudaDirs)
        : spawnParakeetPython,
      args,
      runtimeDir: runtimePath,
      cwd: pythonConfig.backendPath,
      registerProcess,
    });
    return parseDeviceProbeStdout(stdout);
  }

  async function runParakeetProcess({ audioFile, candidatePath, request, runtimePath, modelPath,
    vadPath, speakerTurnsPath = null, registerProcess, beforeSpawn }) {
    const spec = getAdapterSpec(request.adapterId);
    const expectedDevice = spec.device;
    const expectedComputeType = spec.executionPrecision || 'float32';
    const windowsSystemCudaDirs = await getParakeetSystemCudaDirs(expectedDevice);
    if (requiresStoreParakeetCuda(expectedDevice) && windowsSystemCudaDirs.length === 0) {
      throw createParakeetError(
        'NVIDIA CUDA 12 Toolkit and cuDNN 9 are required for Parakeet GPU acceleration in Microsoft Store builds.',
        'PARAKEET_GPU_UNAVAILABLE',
      );
    }
    beforeSpawn();
    return new Promise((resolve, reject) => {
      const commandArgs = [
        '--run-module', 'transcription.parakeet_transcriber', '--module-args',
        '--file', audioFile, '--output', candidatePath,
        '--model-dir', modelPath, '--adapter-id', request.adapterId,
        '--artifact-revision', request.artifactRevision,
        '--runtime-lock-id', request.runtimeLockId,
        '--model-id', request.modelId,
        '--ffmpeg', pythonConfig.ffmpegPath,
      ];
      if (vadPath) commandArgs.push('--vad-dir', vadPath);
      if (speakerTurnsPath) commandArgs.push('--speaker-turns-json', speakerTurnsPath);
      const executable = resolveParakeetPythonExecutable({
        pythonExe: pythonConfig.pythonExe, backendPath: pythonConfig.backendPath,
        runtimeDir: runtimePath,
        cacheRoot: parakeetInterpreterCacheRoot(app.getPath('userData'), path),
      });
      const child = spawnParakeetWithStoreCache(
        getBackendModuleArgs('transcription.parakeet_bootstrap',
          buildParakeetBootstrapArgs({
            backendPath: pythonConfig.backendPath,
            runtimeDir: runtimePath,
            pthFile: resolveEmbeddedPythonPth(executable, fs),
            bundledSitePackages: resolveParakeetBundledSitePackages(request.adapterId),
            commandArgs,
          })),
        { runtimeDir: runtimePath, cwd: pythonConfig.backendPath },
        windowsSystemCudaDirs,
      );
      if (typeof registerProcess === 'function') registerProcess(child);
      const output = collectPythonProcessOutput(child, { jsonResult: true });
      let settled = false;
      let spawnError = null;
      child.on('error', (error) => { spawnError = error; });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        try {
          output.assertStdoutWithinLimit();
          if (spawnError) throw spawnError;
          if (code !== 0) {
            throw buildParakeetProcessError(output.getStderr(), sanitizeTranscriptionError);
          }
          const result = JSON.parse(output.getStdout());
          const resultLanguage = String(result && result.language || '').trim().toLowerCase();
          const validLanguage = resultLanguage === 'auto'
            || resultLanguage === 'en'
            || PARAKEET_SUPPORTED_LANGUAGES.includes(resultLanguage);
          if (!result || result.engine !== 'parakeet' || result.device !== expectedDevice
              || result.computeType !== expectedComputeType || !validLanguage
              || result.modelId !== request.modelId
              || result.boundaryPolicy !== request.boundaryPolicy
              || result.adapterId !== request.adapterId
              || result.artifactRevision !== request.artifactRevision
              || result.runtimeLockId !== request.runtimeLockId
              || result.output_file !== candidatePath
              || !Array.isArray(result.segments) || !Number.isFinite(result.duration)
              || result.duration < 0 || typeof result.text !== 'string') {
            const error = new Error('Parakeet returned invalid or mismatched output.');
            error.code = 'PARAKEET_INVALID_OUTPUT';
            throw error;
          }
          let previousStart = -Infinity;
          for (const segment of result.segments) {
            if (!segment || !Number.isFinite(segment.start) || !Number.isFinite(segment.end)
                || segment.start < 0 || segment.start < previousStart
                || segment.end < segment.start
                || segment.end > result.duration + .08 || typeof segment.text !== 'string') {
              const error = new Error('Parakeet returned invalid timestamps.');
              error.code = 'PARAKEET_INVALID_OUTPUT';
              throw error;
            }
            previousStart = segment.start;
          }
          resolve(result);
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  function createParakeetError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  async function admitParakeetForAttempt(request, registerProcess) {
    const spec = getAdapterSpec(request.adapterId);
    const userDataDir = app.getPath('userData');
    const status = await getParakeetStatusForJob({
      ...transcriptionTargetOptions(),
      userDataDir,
      adapterId: request.adapterId,
      distributionMode,
      resourcesPath,
    });
    const runtimePath = status.runtimeDir || resolveEffectiveRuntimeDir({
      userDataDir,
      adapterId: request.adapterId,
      lockDigest: request.runtimeLockId,
      distributionMode,
      resourcesPath,
    });
    if (status.status !== 'ready' || status.runtimeLockId !== request.runtimeLockId
        || status.artifactRevision !== request.artifactRevision) {
      throw createParakeetError(
        'The exact saved Parakeet runtime or model is unavailable.',
        status.code || 'PARAKEET_SELECTION_UNAVAILABLE',
      );
    }

    if (
      requiresStoreParakeetCuda(spec.device)
      && (await getParakeetSystemCudaDirs(spec.device)).length === 0
    ) {
      throw createParakeetError(
        'NVIDIA CUDA 12 Toolkit and cuDNN 9 are required for Parakeet GPU acceleration in Microsoft Store builds.',
        'PARAKEET_GPU_UNAVAILABLE',
      );
    }

    const probe = await (probeParakeetRuntime
      ? probeParakeetRuntime(runtimePath, { expectedDevice: spec.device, adapterId: request.adapterId, registerProcess })
      : probeParakeetAtRuntime(runtimePath, spec.device, registerProcess, { adapterId: request.adapterId }));
    if (!probe || probe.deviceAvailable !== true || probe.device !== spec.device) {
      throw createParakeetError(
        spec.device === 'cpu'
          ? 'The Parakeet CPU runtime is unavailable for this attempt.'
          : 'The Parakeet GPU is unavailable for this attempt.',
        spec.device === 'cpu' ? 'PARAKEET_RUNTIME_INVALID' : 'PARAKEET_GPU_UNAVAILABLE',
      );
    }

    return {
      spec,
      status,
      runtimePath,
      modelPath: parakeetModelDir(userDataDir, request.artifactRevision, spec.executionPrecision),
      vadPath: spec.lock.vad ? parakeetVadDir(userDataDir, spec.lock.vad.revision) : null,
    };
  }

  function runParakeetDiarizationOnlyProcess({ audioFile, diarizationStatus, registerProcess }) {
    const args = buildManagedDiarizationGuidedTranscriptionArgs({
      audioPath: audioFile,
      diarizationOnly: true,
      modelRef: diarizationStatus.modelRef,
      requiredDevice: diarizationStatus.requiredDevice,
      engine: diarizationStatus.engine,
    });
    return runDiarizationOnlyProcess({
      spawnProcess: spawnTrackedPython,
      args,
      cwd: pythonConfig.backendPath,
      env: buildDiarizationChildEnv({
        engine: diarizationStatus.engine,
        requiredDevice: diarizationStatus.requiredDevice,
      }),
      registerProcess,
      summarizeError: summarizeDiarizationError,
      onProgressLine: (line) => {
        const progressEvent = parseAiBackendProgressLine(line, 'diarization');
        if (progressEvent) sendToRenderer('diarization-progress', progressEvent);
        else if (line.trim()) sendToRenderer('transcription-progress', `${redactSensitiveText(line)}\n`);
      },
    });
  }

  async function runParakeetMeetingJob({
    meetingId,
    request,
    epoch = getJobEpoch(meetingId),
    attemptToken = null,
  }) {
    const jobRequest = Object.freeze({ ...request });
    let candidatePath = null;
    let captionsCandidatePath = null;
    let completed = false;
    let guidedDiarizationStatus = null;
    let guidedDiarizationResult = null;
    let guidanceError = null;
    let updatedMeeting = null;
    try {
      const result = await enqueueAiComputeAction(async () => {
        throwIfJobBlocked(meetingId, epoch);
        setActiveQueueMeeting(transcriptionQueueState, meetingId);
        upsertQueueJob(transcriptionQueueState, {
          meetingId, status: QUEUE_JOB_STATUSES.active, phase: QUEUE_JOB_PHASES.waiting_resource,
        });
        publishTranscriptionQueueState();
        const meeting = await lookupMeetingById(meetingId);
        throwIfJobBlocked(meetingId, epoch);
        const stored = validateStoredRequest(meeting?.transcriptionRequest, transcriptionTargetOptions());
        const exactRequest = stored.ok
          && Object.keys(jobRequest).every((key) => stored.request[key] === jobRequest[key])
          && Object.keys(stored.request).every((key) => jobRequest[key] === stored.request[key]);
        if (!exactRequest) throw createParakeetError('Saved Parakeet selection is unavailable.', 'PARAKEET_SELECTION_UNAVAILABLE');
        const audioFile = assertSafeExistingRecordingAudioPath(meeting.audioPath);
        const parsed = path.parse(audioFile);
        candidatePath = path.join(parsed.dir, `${parsed.name}.transcript-${jobRequest.attemptId}.md`);
        if (!isSafeRecordingsMarkdownPath({ filePath: candidatePath, recordingsDir: getRecordingsDir() })) {
          throw createParakeetError('Invalid candidate transcript path.', 'PARAKEET_INVALID_OUTPUT');
        }

        try {
          guidedDiarizationStatus = await runWallClockComputeAction({
            timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
            label: 'Speaker identification admission', meetingId,
            terminateProcess: terminateProcessBestEffort,
            action: (registerProcess) => (getGuidedDiarizationStatusForJob
              ? getGuidedDiarizationStatusForJob({ registerProcess })
              : resolveGuidedDiarizationStatus({ registerProcess })),
          });
          throwIfJobBlocked(meetingId, epoch);
          if (guidedDiarizationStatus && guidedDiarizationStatus.error) {
            guidanceError = new Error(guidedDiarizationStatus.error);
          }
        } catch (error) {
          throwIfJobBlocked(meetingId, epoch);
          guidanceError = error;
        }

        const canRunGuided = Boolean(guidedDiarizationStatus && !guidedDiarizationStatus.error);
        if (canRunGuided) {
          upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.identifying_speakers });
        } else {
          upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.transcribing });
        }
        publishTranscriptionQueueState();

        const childResult = await runWallClockComputeAction({
          timeoutMs: canRunGuided
            ? AI_COMPUTE_TIMEOUT_MS.guidedParakeetTranscription
            : AI_COMPUTE_TIMEOUT_MS.parakeetTranscription,
          label: canRunGuided ? 'Speaker-guided transcription' : 'Transcription',
          meetingId,
          terminateProcess: terminateProcessBestEffort,
          action: async (registerProcess, { signal } = {}) => {
            const throwIfInterrupted = () => {
              throwIfJobBlocked(meetingId, epoch);
              if (signal && signal.aborted) {
                throw signal.reason || new Error('Parakeet transcription deadline expired.');
              }
            };

            const runAttempt = async (speakerTurns = null) => {
              throwIfInterrupted();
              let admitted;
              try {
                admitted = await admitParakeetForAttempt(jobRequest, registerProcess);
              } catch (error) {
                error.parakeetStage = 'admission';
                throw error;
              }
              throwIfInterrupted();

              let turnsDirectory = null;
              let speakerTurnsPath = null;
              try {
                if (speakerTurns) {
                  turnsDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'avanevis-parakeet-turns-'));
                  speakerTurnsPath = path.join(turnsDirectory, 'speaker-turns.json');
                  await fs.promises.writeFile(speakerTurnsPath, `${JSON.stringify(speakerTurns)}\n`, 'utf8');
                }
                throwIfInterrupted();
                try {
                  const runProcess = runParakeetProcessForJob || runParakeetProcess;
                  const child = await runProcess({
                    audioFile,
                    candidatePath,
                    request: jobRequest,
                    runtimePath: admitted.runtimePath,
                    modelPath: admitted.modelPath,
                    vadPath: admitted.vadPath,
                    speakerTurnsPath,
                    registerProcess,
                    beforeSpawn: throwIfInterrupted,
                  });
                  const markdown = await fs.promises.readFile(candidatePath, 'utf8');
                  if (!markdown.trim() || !markdown.includes('## Transcript')) {
                    throw createParakeetError('Parakeet candidate transcript is invalid.', 'PARAKEET_INVALID_OUTPUT');
                  }
                  throwIfInterrupted();
                  return { ...child, transcriptContent: markdown };
                } catch (error) {
                  error.parakeetStage = error.parakeetStage || 'child';
                  throw error;
                }
              } finally {
                if (turnsDirectory) {
                  await fs.promises.rm(turnsDirectory, { recursive: true, force: true }).catch(() => {});
                }
              }
            };

            if (!canRunGuided) return runAttempt();

            // Reject invalid Parakeet content before starting even the speaker pass.
            // runAttempt re-admits afterward in case files changed during that pass.
            try {
              await admitParakeetForAttempt(jobRequest, registerProcess);
            } catch (error) {
              error.parakeetStage = 'admission';
              throw error;
            }

            try {
              throwIfInterrupted();
              const diarization = await (runParakeetDiarizationProcessForJob
                ? runParakeetDiarizationProcessForJob({
                  audioFile, diarizationStatus: guidedDiarizationStatus, registerProcess,
                })
                : runParakeetDiarizationOnlyProcess({
                  audioFile, diarizationStatus: guidedDiarizationStatus, registerProcess,
                }));
              throwIfInterrupted();
              if (!diarization || diarization.hasUsableWindows !== true
                  || !Array.isArray(diarization.speakerSegments)) {
                throw createParakeetError(
                  'Speaker identification produced no usable transcription windows.',
                  'PARAKEET_GUIDED_NO_WINDOWS',
                );
              }

              try {
                const guidedResult = await runAttempt(diarization);
                guidedDiarizationResult = guidedResult.diarization || null;
                return guidedResult;
              } catch (error) {
                if (signal?.aborted || error.parakeetStage === 'admission') throw error;
                throwIfJobBlocked(meetingId, epoch);
                guidanceError = error;
              }
            } catch (error) {
              if (signal?.aborted || error.parakeetStage === 'admission') throw error;
              throwIfJobBlocked(meetingId, epoch);
              guidanceError = error;
            }

            const safeReason = summarizeDiarizationError(guidanceError && guidanceError.message)
              || sanitizeTranscriptionError(guidanceError && guidanceError.message)
              || 'Speaker-guided transcription failed.';
            sendToRenderer(
              'transcription-progress',
              `Speaker-guided transcription failed; retrying with Parakeet on the full recording. ${safeReason}\n`,
            );
            upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.transcribing, percent: null });
            publishTranscriptionQueueState();
            return runAttempt();
          },
        });

        throwIfJobBlocked(meetingId, epoch);
        upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.persisting });
        publishTranscriptionQueueState();
        captionsCandidatePath = await writeAttemptCaptionsSidecar({
          audioFile,
          attemptId: jobRequest.attemptId,
          transcriptMarkdown: childResult.transcriptContent,
          transcriptPath: candidatePath,
          transcriptionResult: childResult,
        });
        const committed = await runWallClockComputeAction({
          timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
          label: 'Meeting status update', meetingId,
          terminateProcess: terminateProcessBestEffort,
          action: (registerProcess) => commitTranscriptionAttempt(meetingId, {
            attemptId: jobRequest.attemptId, candidatePath,
            ...(captionsCandidatePath ? { captionsCandidatePath } : {}),
            result: {
              ...jobRequest,
              language: childResult.detectedLanguage
                || (jobRequest.language && jobRequest.language !== 'auto' ? jobRequest.language : childResult.language)
                || 'auto',
              ...(childResult.detectedLanguage ? { detectedLanguage: childResult.detectedLanguage } : {}),
              ...(childResult.languageSource ? { languageSource: childResult.languageSource } : {}),
              device: childResult.device === 'metal' ? 'mps' : childResult.device,
              computeType: childResult.computeType,
            },
            cancelGeneration: getTranscriptionCancelGuardGeneration(transcriptionQueueState, meetingId),
            deleteGeneration: getTranscriptionDeleteGuardGeneration(transcriptionQueueState, meetingId),
          }, registerProcess),
        });
        completed = true;
        captionsCandidatePath = null;

        let diarizationError = null;
        if (guidedDiarizationResult) {
          try {
            throwIfJobBlocked(meetingId, epoch);
            const persisted = await persistGuidedDiarizationArtifacts(
              committed,
              guidedDiarizationStatus,
              guidedDiarizationResult,
            );
            updatedMeeting = persisted && persisted.meeting || committed;
          } catch (error) {
            if (error?.code === 'TRANSCRIPTION_DELETED') throw error;
            diarizationError = summarizeDiarizationError(error.message)
              || sanitizeTranscriptionError(error.message);
          }
        } else if (guidanceError) {
          diarizationError = summarizeDiarizationError(guidanceError.message)
            || sanitizeTranscriptionError(guidanceError.message);
          try {
            throwIfJobBlocked(meetingId, epoch);
            updatedMeeting = await persistDiarizationFailureArtifacts(
              meetingId,
              guidedDiarizationStatus,
              diarizationError,
            ) || committed;
          } catch (error) {
            if (error?.code === 'TRANSCRIPTION_DELETED') throw error;
            diarizationError = summarizeDiarizationError(error.message)
              || sanitizeTranscriptionError(error.message);
          }
        }
        // Sidecar persistence can outlive cancellation or deletion even though
        // the transcript commit succeeded. Recheck before publishing Ready.
        throwIfJobBlocked(meetingId, epoch);
        return {
          ...childResult,
          output_file: candidatePath,
          meeting: updatedMeeting || committed,
          diarization: guidedDiarizationResult,
          diarizationStatus: guidedDiarizationStatus,
          diarizationError,
        };
      });
      setActiveQueueMeeting(transcriptionQueueState, null);
      upsertQueueJob(transcriptionQueueState, { meetingId, status: QUEUE_JOB_STATUSES.ready,
        phase: QUEUE_JOB_PHASES.completed, speakerCount: result.meeting?.ai?.diarization?.speakerCount || 0 });
      publishTranscriptionQueueState();
      return result;
    } catch (error) {
      await cleanupAttemptCaptionsSidecar(captionsCandidatePath);
      if (!completed && candidatePath) {
        await fs.promises.rm(candidatePath, { force: true }).catch(() => {});
      }
      const deleted = error?.code === 'TRANSCRIPTION_DELETED'
        || isTranscriptionJobDeleted(transcriptionQueueState, meetingId);
      const currentAttemptToken = inFlightAttemptTokenByMeetingId.get(meetingId);
      const superseded = Boolean(attemptToken && currentAttemptToken && currentAttemptToken !== attemptToken);
      if (transcriptionQueueState.activeMeetingId === meetingId && !superseded) {
        setActiveQueueMeeting(transcriptionQueueState, null);
      }
      // A user cancel terminates the child through the shared wall-clock job, whose
      // rejection text is quit-oriented; record it as a cancel, like the Whisper job.
      const userCancelled = !completed && !isQuitCommitted()
        && !deleted
        && (error?.code === 'TRANSCRIPTION_CANCELLED'
          || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
          || getJobEpoch(meetingId) !== epoch);
      if (!completed && !isQuitCommitted() && !deleted
          && error?.code !== 'TRANSCRIPTION_QUIT_SKIPPED' && typeof failTranscriptionAttempt === 'function') {
        try { await failTranscriptionAttempt(meetingId, jobRequest.attemptId,
          userCancelled ? USER_CANCELLED_TRANSCRIPTION_ERROR
            : sanitizeTranscriptionError(error.code === 'PARAKEET_OUT_OF_MEMORY'
              ? error.message : error.code || error.message)); } catch (_) { /* Stale/deleted attempt. */ }
      }
      if (userCancelled) {
        if (!superseded) {
          clearTranscriptionJobCancelFlag(transcriptionQueueState, meetingId);
          upsertQueueJob(transcriptionQueueState, { meetingId, status: QUEUE_JOB_STATUSES.failed,
            phase: QUEUE_JOB_PHASES.cancelled });
          publishTranscriptionQueueState();
        }
        const cancelError = new Error(USER_CANCELLED_TRANSCRIPTION_ERROR);
        cancelError.code = 'TRANSCRIPTION_CANCELLED';
        throw cancelError;
      }
      if (!superseded) {
        if (deleted) {
          removeQueueJob(transcriptionQueueState, meetingId, { clearCancelFlag: false });
        } else if (completed) {
          if (!isQuitCommitted()) {
            upsertQueueJob(transcriptionQueueState, { meetingId, status: QUEUE_JOB_STATUSES.ready,
              phase: QUEUE_JOB_PHASES.completed, speakerCount: updatedMeeting?.ai?.diarization?.speakerCount || 0 });
          } else {
            removeQueueJob(transcriptionQueueState, meetingId);
          }
        } else if (!isQuitCommitted()) {
          upsertQueueJob(transcriptionQueueState, { meetingId, status: QUEUE_JOB_STATUSES.failed,
            phase: QUEUE_JOB_PHASES.failed });
        } else {
          removeQueueJob(transcriptionQueueState, meetingId);
        }
        publishTranscriptionQueueState();
      }
      throw error;
    }
  }

  /**
   * Per-meeting composite job: guided-or-normal Whisper → optional post-pass
   * diarization → persist transcript + AI sidecars. Owned by main (queue Phase 1).
   */
  async function runMeetingTranscriptionJob({
    meetingId,
    request = null,
    language,
    modelSize,
    speakerCount = '',
    clearPriorDiarization = false,
    jobLabel = 'Transcription',
    epoch = getJobEpoch(meetingId),
  }) {
    const jobRequest = snapshotTranscriptionRequest(request);
    if (jobRequest && jobRequest.engine === 'whisper') {
      language = jobRequest.language;
      modelSize = jobRequest.modelSize;
    }
    const preferredSpeakerCount = String(speakerCount || '').trim();
    let guidedDiarizationStatus = null;
    let guidedDiarizationResult = null;
    let guidedTranscriptionError = null;
    // Lowest-priority failure: "speaker ID could not even be admitted". Any
    // concrete downstream failure (guided run, post-pass, sidecar write) is
    // strictly more informative and must win, so this is kept separate rather
    // than pre-seeding `guidedTranscriptionError` and being masked by `||`.
    let admissionDiarizationError = null;
    const resolveDiarizationFailure = () => guidedTranscriptionError || admissionDiarizationError;
    let postPassDiarizationResult = null;
    let result = null;
    let updatedMeeting = null;
    let attemptCandidatePath = null;
    let attemptCaptionsCandidatePath = null;
    let outputTranscriptPath = null;
    // Once durable `completed` is written, the job must never downgrade the
    // meeting to `failed` — the transcript on disk is already good.
    let completedPersisted = false;

    upsertQueueJob(transcriptionQueueState, {
      meetingId,
      status: QUEUE_JOB_STATUSES.queued,
      phase: QUEUE_JOB_PHASES.queued,
    });
    publishTranscriptionQueueState();

    try {
      result = await enqueueAiComputeAction(async () => {
        if (shouldSkipJobAtHead({
          isQuitCommitted: isQuitCommitted(),
          isCancelled: isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
            || getJobEpoch(meetingId) !== epoch,
          isDeleted: isTranscriptionJobDeleted(transcriptionQueueState, meetingId),
        })) {
          const deleted = isTranscriptionJobDeleted(transcriptionQueueState, meetingId);
          const cancelled = isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
            || getJobEpoch(meetingId) !== epoch;
          if (deleted) {
            removeQueueJob(transcriptionQueueState, meetingId, { clearCancelFlag: false });
            publishTranscriptionQueueState();
            const deletedError = new Error('Meeting was deleted before transcription finished.');
            deletedError.code = 'TRANSCRIPTION_DELETED';
            throw deletedError;
          }
          if (cancelled && !isQuitCommitted()) {
            // Outer catch persists durable failed — do not clear cancel at head.
            const cancelError = new Error(USER_CANCELLED_TRANSCRIPTION_ERROR);
            cancelError.code = 'TRANSCRIPTION_CANCELLED';
            throw cancelError;
          }
          // Quit: leave durable pending; do not spawn Whisper.
          removeQueueJob(transcriptionQueueState, meetingId);
          publishTranscriptionQueueState();
          const quitError = new Error('Transcription was skipped because the app is quitting.');
          quitError.code = 'TRANSCRIPTION_QUIT_SKIPPED';
          throw quitError;
        }

        // Keep cancel flags through GPU wait / lookup / setup — recheck after each await.
        setActiveQueueMeeting(transcriptionQueueState, meetingId);
        upsertQueueJob(transcriptionQueueState, {
          meetingId,
          status: QUEUE_JOB_STATUSES.active,
          phase: QUEUE_JOB_PHASES.waiting_resource,
          percent: null,
        });
        publishTranscriptionQueueState();

        throwIfJobBlocked(meetingId, epoch);

        // Fresh get inside the queue slot so post-add audioPath / title stay
        // current. Bounded: a hung meeting_manager child must not wedge the queue.
        const meeting = await lookupMeetingById(meetingId);
        throwIfJobBlocked(meetingId, epoch);
        if (jobRequest) {
          const savedRequest = canonicalStoredRequest(meeting);
          if (!requestsHaveSameIdentity(savedRequest, jobRequest)) {
            const stale = new Error('Saved transcription request changed before the queued job started.');
            stale.code = 'TRANSCRIPTION_REQUEST_STALE';
            throw stale;
          }
        }
        if (!meeting || !meeting.audioPath || !meeting.transcriptPath) {
          throw new Error('Meeting is missing audio or transcript path.');
        }

        const audioFile = assertSafeExistingRecordingAudioPath(meeting.audioPath);
        const transcriptPath = assertSafeExistingTranscriptPath(meeting.transcriptPath);
        outputTranscriptPath = transcriptPath;
        if (jobRequest) {
          if (jobRequest.engine !== 'whisper' || !jobRequest.attemptId) {
            const invalid = new Error('Saved transcription attempt is unavailable.');
            invalid.code = 'TRANSCRIPTION_REQUEST_STALE';
            throw invalid;
          }
          const parsed = path.parse(audioFile);
          attemptCandidatePath = path.join(
            parsed.dir,
            `${parsed.name}.transcript-${jobRequest.attemptId}.md`,
          );
          if (!isSafeRecordingsMarkdownPath({
            filePath: attemptCandidatePath,
            recordingsDir: getRecordingsDir(),
          })) {
            const invalid = new Error('Invalid candidate transcript path.');
            invalid.code = 'TRANSCRIPTION_INVALID_OUTPUT';
            throw invalid;
          }
          outputTranscriptPath = attemptCandidatePath;
        }
        upsertQueueJob(transcriptionQueueState, {
          meetingId,
          title: meeting.title || '',
          durationSeconds: resolveMeetingDurationSeconds(meeting),
        });
        publishTranscriptionQueueState();

        guidedDiarizationStatus = await runWallClockComputeAction({
          timeoutMs: getGuidedTranscriptionComputeTimeoutMs(modelSize),
          label: 'Speaker identification admission',
          meetingId,
          terminateProcess: terminateProcessBestEffort,
          action: (registerProcess) => resolveGuidedDiarizationStatus({ registerProcess }),
        });
        throwIfJobBlocked(meetingId, epoch);
        if (guidedDiarizationStatus && guidedDiarizationStatus.error) {
          admissionDiarizationError = new Error(guidedDiarizationStatus.error);
        }
        const canRunGuidedTranscription = guidedDiarizationStatus && !guidedDiarizationStatus.error;
        const timeoutMs = canRunGuidedTranscription
          ? getGuidedTranscriptionComputeTimeoutMs(modelSize)
          : getTranscriptionComputeTimeoutMs(modelSize);

        // Wall clock #1: transcription only (guided path includes Speakrs and
        // budgets for it). Persistence and any post-pass run after this with
        // their own bounds so a slow speaker pass cannot burn the transcript's
        // budget or downgrade a finished transcript to `failed`.
        throwIfJobBlocked(meetingId, epoch);
        let transcriptionResult = await runWallClockComputeAction({
          timeoutMs,
          label: jobLabel,
          meetingId,
          terminateProcess: terminateProcessBestEffort,
          action: async (registerProcess, { signal } = {}) => {
            throwIfJobBlocked(meetingId, epoch);
            if (signal?.aborted) {
              throw new Error(`${jobLabel} was aborted.`);
            }
            upsertQueueJob(transcriptionQueueState, {
              meetingId,
              status: QUEUE_JOB_STATUSES.active,
              phase: canRunGuidedTranscription
                ? QUEUE_JOB_PHASES.identifying_speakers
                : QUEUE_JOB_PHASES.transcribing,
              percent: null,
            });
            publishTranscriptionQueueState();

            if (canRunGuidedTranscription) {
              try {
                const { windowsCudaDir, windowsSystemCudaDirs } = await resolveWindowsCudaTarget(registerProcess);
                const tempTranscriptPath = buildGuidedTranscriptTempPath({ finalTranscriptPath: outputTranscriptPath });
                guidedDiarizationResult = await runAdmittedGuidedWhisper({
                  request: {
                    audioPath: audioFile,
                    outputTranscript: tempTranscriptPath,
                    language,
                    modelSize,
                    modelRef: guidedDiarizationStatus.modelRef,
                    speakerCount: preferredSpeakerCount || guidedDiarizationStatus.speakerCount || 'auto',
                    requiredDevice: guidedDiarizationStatus.requiredDevice,
                    engine: guidedDiarizationStatus.engine,
                  },
                  cwd: pythonConfig.backendPath,
                  windowsCudaDir,
                  windowsSystemCudaDirs,
                  beforeSpawn: () => {
                    throwIfJobBlocked(meetingId, epoch);
                    if (signal?.aborted) {
                      throw new Error(`${jobLabel} was aborted.`);
                    }
                  },
                  finalTranscriptPath: outputTranscriptPath,
                  tempTranscriptPath,
                  modelSize,
                  fsPromises: fs.promises,
                  registerProcess,
                  terminateProcess: terminateProcessBestEffort,
                  summarizeError: summarizeDiarizationError,
                  onProgressLine: (line) => {
                    if (signal?.aborted) return;
                    try {
                      throwIfJobBlocked(meetingId, epoch);
                    } catch (_blockedError) {
                      return;
                    }
                    const progressEvent = parseAiBackendProgressLine(line, 'diarization');
                    if (progressEvent) {
                      if (Number.isFinite(Number(progressEvent.percent))) {
                        const nextPercent = Math.round(Math.max(
                          0,
                          Math.min(100, Number(progressEvent.percent)),
                        ));
                        const currentJob = transcriptionQueueState.jobsByMeetingId.get(meetingId);
                        const currentPercent = currentJob && currentJob.percent != null
                          ? Math.round(Number(currentJob.percent))
                          : null;
                        if (currentPercent !== nextPercent
                          || !currentJob
                          || currentJob.phase !== QUEUE_JOB_PHASES.identifying_speakers) {
                          upsertQueueJob(transcriptionQueueState, {
                            meetingId,
                            percent: nextPercent,
                            phase: QUEUE_JOB_PHASES.identifying_speakers,
                          });
                          publishTranscriptionQueueState();
                        }
                      }
                      sendToRenderer('diarization-progress', progressEvent);
                    } else if (line.trim()) {
                      sendToRenderer('transcription-progress', `${redactSensitiveText(line)}\n`);
                    }
                  },
                });
              } catch (error) {
                if (error && (error.code === 'TRANSCRIPTION_CANCELLED'
                  || error.code === 'TRANSCRIPTION_DELETED'
                  || error.code === 'TRANSCRIPTION_QUIT_SKIPPED'
                  || error.code === 'WHISPER_MODEL_NOT_DOWNLOADED')) {
                  throw error;
                }
                throwIfJobBlocked(meetingId, epoch);
                if (signal?.aborted) {
                  throw error;
                }
                guidedTranscriptionError = error;
                guidedDiarizationResult = null;
                sendToRenderer(
                  'transcription-progress',
                  `Speaker-guided transcription failed; retrying with standard transcription. ${error.message}\n`,
                );
                upsertQueueJob(transcriptionQueueState, {
                  meetingId,
                  phase: QUEUE_JOB_PHASES.transcribing,
                  percent: null,
                });
                publishTranscriptionQueueState();
              }
            }

            throwIfJobBlocked(meetingId, epoch);
            if (signal?.aborted) {
              throw new Error(`${jobLabel} was aborted.`);
            }
            const innerResult = guidedDiarizationResult || await runNormalTranscriptionWithCudaFallback({
              audioFile,
              outputPath: jobRequest ? outputTranscriptPath : null,
              language,
              modelSize,
              registerProcess,
              beforeSpawn: () => {
                throwIfJobBlocked(meetingId, epoch);
                if (signal?.aborted) {
                  throw new Error(`${jobLabel} was aborted.`);
                }
              },
            });
            throwIfJobBlocked(meetingId, epoch);

            const transcribedPath = assertSafeExistingTranscriptPath(
              innerResult.output_file || outputTranscriptPath,
            );
            if (jobRequest && path.resolve(transcribedPath) !== path.resolve(outputTranscriptPath)) {
              const invalid = new Error('Transcription did not write its attempt candidate.');
              invalid.code = 'TRANSCRIPTION_INVALID_OUTPUT';
              throw invalid;
            }
            if (path.resolve(transcribedPath) !== path.resolve(outputTranscriptPath)) {
              const transcriptContent = await fs.promises.readFile(transcribedPath, 'utf8');
              throwIfJobBlocked(meetingId, epoch);
              await fs.promises.writeFile(outputTranscriptPath, transcriptContent, 'utf8');
            }

            return innerResult;
          },
        });

        throwIfJobBlocked(meetingId, epoch);

        if (jobRequest) {
          const candidate = await fs.promises.readFile(outputTranscriptPath, 'utf8');
          if (!candidate.trim() || !candidate.includes('## Transcript')) {
            const invalid = new Error('Transcription candidate Markdown is invalid.');
            invalid.code = 'TRANSCRIPTION_INVALID_OUTPUT';
            throw invalid;
          }
          if (!Array.isArray(transcriptionResult.segments)
            || typeof transcriptionResult.text !== 'string'
            || !Number.isFinite(Number(transcriptionResult.duration))
            || Number(transcriptionResult.duration) < 0) {
            const invalid = new Error('Transcription returned incomplete output.');
            invalid.code = 'TRANSCRIPTION_INVALID_OUTPUT';
            throw invalid;
          }
          transcriptionResult = {
            ...transcriptionResult,
            output_file: outputTranscriptPath,
            transcriptContent: candidate,
          };
        }

        // Legacy direct jobs persist before the optional post-pass. Attempted
        // jobs defer their atomic commit until the candidate is final, keeping
        // prior output and provenance visible if the retry fails.
        upsertQueueJob(transcriptionQueueState, {
          meetingId,
          phase: QUEUE_JOB_PHASES.persisting,
          percent: null,
        });
        publishTranscriptionQueueState();
        if (jobRequest) {
          // Keep the previous transcript and provenance visible until the
          // attempt candidate has passed any optional transcript post-pass.
          updatedMeeting = meeting;
        } else {
          updatedMeeting = await updateMeetingTranscriptionStatusBounded(meetingId, {
            status: 'completed',
            language,
            model: modelSize,
            duration: transcriptionResult.duration || 0,
            transcriptionDevice: transcriptionResult.transcriptionDevice || transcriptionResult.device,
            transcriptionComputeType: transcriptionResult.transcriptionComputeType || transcriptionResult.computeType,
            clearError: true,
          });
          completedPersisted = true;
        }

        // Optional post-pass speaker labels: guided failed at head, or
        // diarization became ready while the job was queued. Runs on its own
        // wall clock with the diarization budget (like the pre-queue design),
        // and failures degrade to diarization error metadata.
        //
        // Skipped when head admission already returned a terminal failure: the
        // answer cannot change within one job, and re-probing costs another
        // CUDA probe child plus a full `computeAdmission` status hash while
        // still holding the compute-queue slot (and warns the user twice).
        if (!guidedDiarizationResult && !admissionDiarizationError) {
          throwIfJobBlocked(meetingId, epoch);
          const postPassStatus = await runWallClockComputeAction({
            timeoutMs: AI_COMPUTE_TIMEOUT_MS.diarization,
            label: 'Speaker identification admission',
            meetingId,
            terminateProcess: terminateProcessBestEffort,
            action: (registerProcess) => resolveGuidedDiarizationStatus({ registerProcess }),
          });
          throwIfJobBlocked(meetingId, epoch);
          if (
            postPassStatus
            && !postPassStatus.error
            && Array.isArray(transcriptionResult.segments)
            && transcriptionResult.segments.length > 0
          ) {
            upsertQueueJob(transcriptionQueueState, {
              meetingId,
              phase: QUEUE_JOB_PHASES.identifying_speakers,
              percent: null,
            });
            publishTranscriptionQueueState();
            try {
              const outputPath = buildDiarizationOutputPath({ audioPath: audioFile });
              postPassDiarizationResult = await runWallClockComputeAction({
                timeoutMs: AI_COMPUTE_TIMEOUT_MS.diarization,
                label: 'Speaker identification',
                meetingId,
                terminateProcess: terminateProcessBestEffort,
                action: (registerProcess) => {
                  throwIfJobBlocked(meetingId, epoch);
                  return runPostPassDiarizationProcess({
                    audioPath: audioFile,
                    segments: transcriptionResult.segments,
                    outputPath,
                    modelRef: postPassStatus.modelRef,
                    speakerCount: preferredSpeakerCount || postPassStatus.speakerCount || 'auto',
                    requiredDevice: postPassStatus.requiredDevice,
                    engine: postPassStatus.engine,
                    registerProcess,
                  });
                },
              });
              guidedDiarizationStatus = postPassStatus;
              throwIfJobBlocked(meetingId, epoch);
              if (postPassDiarizationResult && Array.isArray(postPassDiarizationResult.segments)) {
                const updatedMarkdown = buildMeetingTranscriptMarkdown({
                  audioPath: audioFile,
                  language,
                  duration: transcriptionResult.duration || meeting.duration || 0,
                  transcriptionResult,
                  diarizationResult: postPassDiarizationResult,
                });
                await fs.promises.writeFile(outputTranscriptPath, updatedMarkdown, 'utf8');
                transcriptionResult = {
                  ...transcriptionResult,
                  segments: postPassDiarizationResult.segments,
                  transcriptContent: updatedMarkdown,
                };
              }
            } catch (postPassError) {
              if (postPassError && (postPassError.code === 'TRANSCRIPTION_CANCELLED'
                || postPassError.code === 'TRANSCRIPTION_DELETED'
                || postPassError.code === 'TRANSCRIPTION_QUIT_SKIPPED')) {
                throw postPassError;
              }
              postPassDiarizationResult = null;
              guidedDiarizationStatus = postPassStatus;
              if (!isQuitCommitted() && !isTranscriptionJobBlocked(transcriptionQueueState, meetingId)) {
                guidedTranscriptionError = guidedTranscriptionError || postPassError;
                sendToRenderer(
                  'transcription-progress',
                  `Speaker identification failed; saved normal transcript. ${postPassError.message}\n`,
                );
              }
            }
          }
          if (postPassStatus && postPassStatus.error) {
            guidedDiarizationStatus = postPassStatus;
            admissionDiarizationError = admissionDiarizationError || new Error(postPassStatus.error);
          }
        }

        if (jobRequest) {
          throwIfJobBlocked(meetingId, epoch);
          attemptCaptionsCandidatePath = await writeAttemptCaptionsSidecar({
            audioFile,
            attemptId: jobRequest.attemptId,
            transcriptMarkdown: transcriptionResult.transcriptContent,
            transcriptPath: outputTranscriptPath,
            transcriptionResult,
            postPassDiarizationResult,
          });
          const committed = await runWallClockComputeAction({
            timeoutMs: AI_COMPUTE_TIMEOUT_MS.meetingPreflight,
            label: 'Meeting status update',
            meetingId,
            terminateProcess: terminateProcessBestEffort,
            action: (registerProcess) => commitTranscriptionAttempt(meetingId, {
              attemptId: jobRequest.attemptId,
              candidatePath: attemptCandidatePath,
              ...(attemptCaptionsCandidatePath ? { captionsCandidatePath: attemptCaptionsCandidatePath } : {}),
              result: {
                ...jobRequest,
                device: (transcriptionResult.transcriptionDevice || transcriptionResult.device) === 'metal'
                  ? 'mps' : (transcriptionResult.transcriptionDevice || transcriptionResult.device),
                computeType: transcriptionResult.transcriptionComputeType || transcriptionResult.computeType,
              },
              cancelGeneration: getTranscriptionCancelGuardGeneration(transcriptionQueueState, meetingId),
              deleteGeneration: getTranscriptionDeleteGuardGeneration(transcriptionQueueState, meetingId),
            }, registerProcess),
          });
          if (!committed) {
            const stale = new Error('Transcription attempt could not be committed.');
            stale.code = 'TRANSCRIPTION_ATTEMPT_SUPERSEDED';
            throw stale;
          }
          updatedMeeting = committed;
          completedPersisted = true;
          attemptCaptionsCandidatePath = null;
          throwIfJobBlocked(meetingId, epoch);
        } else {
          try {
            await writeAttemptCaptionsSidecar({
              audioFile,
              transcriptMarkdown: transcriptionResult.transcriptContent,
              transcriptPath: outputTranscriptPath,
              transcriptionResult,
              postPassDiarizationResult,
            });
          } catch (captionsError) {
            console.warn('Could not persist caption timing sidecar:', captionsError && captionsError.message);
          }
        }

        // Sidecar / AI-metadata persistence. Contained: the transcript is
        // already durable `completed`, so metadata problems degrade to error
        // metadata + progress warnings instead of failing the job. Skipped on
        // quit/delete/cancel so teardown never writes after tombstone.
        throwIfJobBlocked(meetingId, epoch);
        upsertQueueJob(transcriptionQueueState, {
          meetingId,
          phase: QUEUE_JOB_PHASES.persisting,
          percent: null,
        });
        publishTranscriptionQueueState();

        if (clearPriorDiarization && typeof updateMeetingAiMetadata === 'function' && !guidedDiarizationResult && !postPassDiarizationResult && !isQuitCommitted()) {
          try {
            throwIfJobBlocked(meetingId, epoch);
            await updateMeetingAiMetadataBounded(meetingId, { diarization: null });
          } catch (clearError) {
            if (clearError && (clearError.code === 'TRANSCRIPTION_CANCELLED'
              || clearError.code === 'TRANSCRIPTION_DELETED'
              || clearError.code === 'TRANSCRIPTION_QUIT_SKIPPED')) {
              throw clearError;
            }
            sendToRenderer(
              'transcription-progress',
              `Could not clear previous speaker identification metadata: ${clearError.message}\n`,
            );
          }
        }

        try {
          throwIfJobBlocked(meetingId, epoch);
          if (guidedDiarizationResult) {
            const persisted = await persistGuidedDiarizationArtifacts(
              updatedMeeting,
              guidedDiarizationStatus,
              guidedDiarizationResult.diarization || guidedDiarizationResult,
            );
            if (persisted && persisted.meeting) {
              updatedMeeting = persisted.meeting;
            }
          } else if (postPassDiarizationResult) {
            const persisted = await persistGuidedDiarizationArtifacts(
              updatedMeeting,
              guidedDiarizationStatus,
              postPassDiarizationResult,
            );
            if (persisted && persisted.meeting) {
              updatedMeeting = persisted.meeting;
            }
          } else if (resolveDiarizationFailure() && guidedDiarizationStatus && !isQuitCommitted()) {
            updatedMeeting = await persistDiarizationFailureArtifacts(
              meetingId,
              guidedDiarizationStatus,
              resolveDiarizationFailure().message,
            ) || updatedMeeting;
          }
        } catch (sidecarError) {
          if (sidecarError && (sidecarError.code === 'TRANSCRIPTION_CANCELLED'
            || sidecarError.code === 'TRANSCRIPTION_DELETED'
            || sidecarError.code === 'TRANSCRIPTION_QUIT_SKIPPED')) {
            throw sidecarError;
          }
          if (!isQuitCommitted() && !isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
            guidedTranscriptionError = guidedTranscriptionError || sidecarError;
            sendToRenderer(
              'transcription-progress',
              `Could not save speaker identification metadata; the transcript itself is saved. ${sidecarError.message}\n`,
            );
            try {
              // Only stamp diarization error metadata when diarization was
              // actually in play; a sidecar write failure with no diarization
              // status must not invent an `ai.diarization` record.
              if (guidedDiarizationStatus) {
                updatedMeeting = await persistDiarizationFailureArtifacts(
                  meetingId,
                  guidedDiarizationStatus,
                  sidecarError.message,
                ) || updatedMeeting;
              }
            } catch (metadataError) {
              // Best-effort only; the meeting is already completed.
            }
          }
        }

        throwIfJobBlocked(meetingId, epoch);
        return {
          ...transcriptionResult,
          output_file: outputTranscriptPath,
          transcriptPath: outputTranscriptPath,
          meeting: updatedMeeting,
          audioPath: audioFile,
        };
      });

      // Final gate: delete/cancel during sidecar persistence must not mark Ready.
      throwIfJobBlocked(meetingId, epoch);

      if (!isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
        clearTranscriptionJobCancelFlag(transcriptionQueueState, meetingId);
      }
      upsertQueueJob(transcriptionQueueState, {
        meetingId,
        status: QUEUE_JOB_STATUSES.ready,
        phase: QUEUE_JOB_PHASES.completed,
        speakerCount: result.meeting?.ai?.diarization?.speakerCount || 0,
      });
      trimSessionReadyJobs(transcriptionQueueState);
      setActiveQueueMeeting(transcriptionQueueState, null);
      publishTranscriptionQueueState();

      return {
        ...result,
        output_file: result.transcriptPath || result.output_file,
        transcriptPath: result.transcriptPath || result.output_file,
        diarization: guidedDiarizationResult
          ? (guidedDiarizationResult.diarization || guidedDiarizationResult)
          : postPassDiarizationResult,
        diarizationStatus: guidedDiarizationStatus,
        diarizationError: resolveDiarizationFailure() ? resolveDiarizationFailure().message : null,
        meeting: result.meeting || updatedMeeting,
      };
    } catch (error) {
      await cleanupAttemptCaptionsSidecar(attemptCaptionsCandidatePath);
      setActiveQueueMeeting(transcriptionQueueState, null);

      if (
        (error && error.code === 'TRANSCRIPTION_DELETED')
        || isTranscriptionJobDeleted(transcriptionQueueState, meetingId)
      ) {
        // Tombstone: never write failed metadata or recreate transcript artifacts.
        removeQueueJob(transcriptionQueueState, meetingId, { clearCancelFlag: false });
        publishTranscriptionQueueState();
        const deletedError = (error && error.code === 'TRANSCRIPTION_DELETED')
          ? error
          : Object.assign(new Error('Meeting was deleted before transcription finished.'), {
            code: 'TRANSCRIPTION_DELETED',
          });
        throw deletedError;
      }

      if (isQuitCommitted() || (error && error.code === 'TRANSCRIPTION_QUIT_SKIPPED')) {
        // Quit-killed or head-of-queue quit skip: keep durable pending — unless
        // the user already cancelled this job (cancel flag still set, or the
        // child/error is explicitly TRANSCRIPTION_CANCELLED). Do not treat epoch
        // mismatch alone as cancel here: queued cancel already stamped durable
        // failed and cleared the flag, and a second write would race the test
        // contract / overwrite History unnecessarily.
        const userCancelled = isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
          || (error && error.code === 'TRANSCRIPTION_CANCELLED');
        if (userCancelled && !completedPersisted) {
          try {
            if (jobRequest && typeof failTranscriptionAttempt === 'function') {
              updatedMeeting = await failTranscriptionAttempt(
                meetingId,
                jobRequest.attemptId,
                USER_CANCELLED_TRANSCRIPTION_ERROR,
              );
            } else {
              await updateMeetingTranscriptionStatus(meetingId, {
                status: 'failed',
                language,
                model: modelSize,
                transcriptionError: USER_CANCELLED_TRANSCRIPTION_ERROR,
              });
            }
          } catch (statusError) {
            sendToRenderer(
              'transcription-progress',
              `Could not persist cancellation status before quit: ${statusError.message}\n`,
            );
          }
        }
        removeQueueJob(transcriptionQueueState, meetingId);
        publishTranscriptionQueueState();
        throw error;
      }

      // User cancel (preflight gate, head skip, or child terminate): durable failed
      // unless the transcript is already durable completed — then Activity must
      // stay ready to match History (same as other post-completed error paths).
      if (
        (error && error.code === 'TRANSCRIPTION_CANCELLED')
        || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
        || getJobEpoch(meetingId) !== epoch
      ) {
        if (completedPersisted) {
          clearTranscriptionJobCancelFlag(transcriptionQueueState, meetingId);
          upsertQueueJob(transcriptionQueueState, {
            meetingId,
            status: QUEUE_JOB_STATUSES.ready,
            phase: QUEUE_JOB_PHASES.completed,
            speakerCount: updatedMeeting?.ai?.diarization?.speakerCount || 0,
          });
          publishTranscriptionQueueState();
          return {
            output_file: null,
            transcriptPath: null,
            diarization: null,
            diarizationStatus: guidedDiarizationStatus,
            diarizationError: null,
            meeting: updatedMeeting,
            cancelledAfterCompleted: true,
          };
        }
        try {
          if (jobRequest && typeof failTranscriptionAttempt === 'function') {
            updatedMeeting = await failTranscriptionAttempt(
              meetingId,
              jobRequest.attemptId,
              USER_CANCELLED_TRANSCRIPTION_ERROR,
            );
          } else {
            updatedMeeting = await updateMeetingTranscriptionStatus(meetingId, {
              status: 'failed',
              language,
              model: modelSize,
              transcriptionError: USER_CANCELLED_TRANSCRIPTION_ERROR,
            });
          }
        } catch (statusError) {
          sendToRenderer(
            'transcription-progress',
            `Could not persist cancellation status: ${statusError.message}\n`,
          );
        }
        upsertQueueJob(transcriptionQueueState, {
          meetingId,
          status: QUEUE_JOB_STATUSES.failed,
          phase: QUEUE_JOB_PHASES.cancelled,
        });
        publishTranscriptionQueueState();
        const cancelError = new Error(USER_CANCELLED_TRANSCRIPTION_ERROR);
        cancelError.code = 'TRANSCRIPTION_CANCELLED';
        if (updatedMeeting) {
          cancelError.meeting = updatedMeeting;
        }
        throw cancelError;
      }

      clearTranscriptionJobCancelFlag(transcriptionQueueState, meetingId);

      if (completedPersisted) {
        // The transcript is durable `completed`; a late metadata/post-pass
        // error must not downgrade it. Report the job as ready with the error
        // carried as a diarization-level warning.
        upsertQueueJob(transcriptionQueueState, {
          meetingId,
          status: QUEUE_JOB_STATUSES.ready,
          phase: QUEUE_JOB_PHASES.completed,
          speakerCount: updatedMeeting?.ai?.diarization?.speakerCount || 0,
        });
        publishTranscriptionQueueState();
        return {
          output_file: null,
          transcriptPath: null,
          diarization: null,
          diarizationStatus: guidedDiarizationStatus,
          diarizationError: (error && error.message) || null,
          meeting: updatedMeeting,
        };
      }

      try {
        if (jobRequest && typeof failTranscriptionAttempt === 'function') {
          updatedMeeting = await failTranscriptionAttempt(
            meetingId,
            jobRequest.attemptId,
            sanitizeTranscriptionError(error.code || error.message) || 'Transcription failed.',
          );
        } else {
          updatedMeeting = await updateMeetingTranscriptionStatus(meetingId, {
            status: 'failed',
            language,
            model: modelSize,
            transcriptionError: (error && error.message) || 'Transcription failed.',
          });
        }
      } catch (statusError) {
        sendToRenderer(
          'transcription-progress',
          `Could not persist transcription failure status: ${statusError.message}\n`,
        );
      }

      upsertQueueJob(transcriptionQueueState, {
        meetingId,
        status: QUEUE_JOB_STATUSES.failed,
        phase: QUEUE_JOB_PHASES.failed,
      });
      publishTranscriptionQueueState();
      if (updatedMeeting) {
        error.meeting = updatedMeeting;
      }
      throw error;
    }
  }

  function transcriptionTargetOptions() {
    return {
      platform: process.platform,
      arch: process.arch,
      osRelease: typeof os.release === 'function' ? os.release() : '',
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
    return defaultParakeetAdapterId ? { ...base, defaultParakeetAdapterId } : base;
  }

  function createRetiredWhisperError() {
    const error = new Error('Whisper has been replaced by Parakeet v3 for new transcriptions. Existing Whisper transcripts stay readable.');
    error.code = 'WHISPER_RETIRED';
    return error;
  }

  function resolveReplacementParakeetRequest(language) {
    const resolved = resolveParakeetReplacementRequest({ language }, newWorkTargetOptions());
    if (!resolved.ok) {
      const error = new Error(resolved.message);
      error.code = resolved.code;
      throw error;
    }
    return resolved.request;
  }

  function requestModelLabel(request) {
    if (request && request.engine === 'parakeet') {
      return request.modelId;
    }
    return request && request.modelSize;
  }

  function snapshotTranscriptionRequest(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) return null;
    // Requests are flat, allowlisted scalar records. Copy synchronously at the
    // admission boundary so renderer/caller mutation cannot change queued work.
    return Object.freeze({ ...request });
  }

  function requestsHaveSameIdentity(left, right) {
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
  }

  function canonicalStoredRequest(meeting) {
    if (!meeting || !meeting.transcriptionRequest) return null;
    const stored = validateStoredRequest(meeting.transcriptionRequest, transcriptionTargetOptions());
    if (!stored.ok) {
      const error = new Error(stored.message);
      error.code = stored.code;
      throw error;
    }
    return stored.request;
  }

  async function stageTranscriptionRequestForAttempt(meetingId, request) {
    if (typeof stageTranscriptionRequest !== 'function') {
      const error = new Error('Transcription request was not saved.');
      error.code = 'PENDING_MEETING_PERSIST_FAILED';
      throw error;
    }
    let staged;
    try {
      staged = await stageTranscriptionRequest(meetingId, request, {
        cancelGeneration: getTranscriptionCancelGuardGeneration(transcriptionQueueState, meetingId),
        deleteGeneration: getTranscriptionDeleteGuardGeneration(transcriptionQueueState, meetingId),
      });
    } catch (stageError) {
      if (stageError && (
        stageError.code === 'TRANSCRIPTION_DELETED'
        || stageError.code === 'TRANSCRIPTION_CANCELLED'
      )) {
        throw stageError;
      }
      const error = new Error('Transcription request was not saved.');
      error.code = 'PENDING_MEETING_PERSIST_FAILED';
      throw error;
    }
    const canonical = canonicalStoredRequest(staged);
    if (!staged || staged.id !== meetingId || !requestsHaveSameIdentity(canonical, request)) {
      const error = new Error('Transcription request was not saved.');
      error.code = 'PENDING_MEETING_PERSIST_FAILED';
      throw error;
    }
    return staged;
  }

  function choiceSelection(selection) {
    if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
      return null;
    }
    const choices = {};
    for (const key of ['engine', 'language', 'modelSize', 'model', 'adapterId', 'device']) {
      if (selection[key] != null && String(selection[key]).trim() !== '') {
        choices[key] = selection[key];
      }
    }
    return Object.keys(choices).length ? choices : null;
  }

  function resolveFinalizeTranscriptionRequest({
    audioPath,
    language,
    modelSize,
    transcriptionSelection,
  }) {
    if (typeof consumeCapturedTranscriptionRequest === 'function') {
      const captured = consumeCapturedTranscriptionRequest(audioPath);
      if (captured) {
        const stored = validateStoredRequest(captured, transcriptionTargetOptions());
        if (!stored.ok) {
          const error = new Error(stored.message);
          error.code = stored.code;
          throw error;
        }
        return stored.request;
      }
    }
    const supplied = choiceSelection(transcriptionSelection);
    if (supplied && (supplied.engine || supplied.adapterId || supplied.device)) {
      const resolved = resolveTranscriptionRequest(
        supplied.language == null && language ? { ...supplied, language } : supplied,
        newWorkTargetOptions(),
      );
      if (!resolved.ok) {
        const error = new Error(resolved.message);
        error.code = resolved.code;
        throw error;
      }
      return resolved.request;
    }
    // No engine/adapter/device named: Parakeet v3 (Decision T1). The language
    // label carries over, and a language Parakeet cannot transcribe is refused.
    return resolveReplacementParakeetRequest(supplied?.language || language);
  }

  async function validateImportSelection(options = {}) {
    const request = resolveFinalizeTranscriptionRequest({
      audioPath: '', language: options.language, modelSize: options.modelSize,
      transcriptionSelection: options.transcriptionSelection,
    });
    if (request.engine === 'parakeet') {
      const status = await getParakeetStatusForImport({
        ...parakeetTargetOptions({ adapterId: request.adapterId }),
        includeStorage: false,
      });
      if (status.status !== 'ready') throw Object.assign(new Error('Parakeet needs setup in Settings.'), { code: 'IMPORT_SETUP_REQUIRED' });
    } else if (!isTranscriptionModelCached(request.modelSize)) {
      throw Object.assign(new Error('The selected Whisper model needs setup in Settings.'), { code: 'IMPORT_SETUP_REQUIRED' });
    }
    return request;
  }

  async function finalizeRecordingTranscription({
    audioPath,
    duration = 0,
    language = 'en',
    modelSize = 'small',
    transcriptionErrorNote = '',
    title = '',
    tag = null,
    transcriptionSelection = null,
  } = {}) {
    if (typeof addMeetingToHistory !== 'function') {
      throw new Error('finalize-recording-transcription requires addMeetingToHistory');
    }
    const normalizedTag = (tag === null || tag === undefined || (typeof tag === 'string' && !tag.trim()))
      ? null
      : normalizeTagStrict(tag);

    const request = resolveFinalizeTranscriptionRequest({
      audioPath,
      language,
      modelSize,
      transcriptionSelection,
    });
    const normalizedModel = requestModelLabel(request);
    const normalizedLanguage = request.language;
    const resolvedAudioPath = assertSafeExistingRecordingAudioPath(audioPath);
    const transcriptPath = resolvedAudioPath.replace(/\.[^/.]+$/, '.md');
    if (!isSafeRecordingsMarkdownPath({ filePath: transcriptPath, recordingsDir: getRecordingsDir() })) {
      throw new Error('Transcript must be a Markdown file in the recordings directory.');
    }

    const placeholderMarkdown = buildTranscriptionPlaceholderMarkdown({
      audioPath: resolvedAudioPath,
      duration,
      status: 'pending',
      errorMessage: transcriptionErrorNote,
    });
    await fs.promises.writeFile(transcriptPath, placeholderMarkdown, 'utf8');

    let savedMeeting;
    try {
      savedMeeting = await addMeetingToHistory({
        audioPath: resolvedAudioPath,
        transcriptPath,
        duration: Number(duration) || 0,
        language: normalizedLanguage,
        model: normalizedModel,
        title: title || undefined,
        ...(normalizedTag ? { tag: normalizedTag } : {}),
        transcriptionStatus: 'pending',
        transcriptionError: transcriptionErrorNote || undefined,
        transcriptionRequest: request,
      });
    } catch (persistError) {
      return {
        success: false,
        code: persistError?.code === 'ENOSPC' ? 'ENOSPC' : 'PENDING_MEETING_PERSIST_FAILED',
        error: (persistError && persistError.message) || 'Failed to save pending meeting.',
      };
    }

    if (!savedMeeting || !savedMeeting.id || !savedMeeting.audioPath) {
      return {
        success: false,
        code: 'PENDING_MEETING_PERSIST_FAILED',
        error: 'Pending meeting save returned an incomplete meeting record.',
      };
    }

    const requestSaved = savedMeeting.transcriptionRequest
      && savedMeeting.transcriptionRequest.attemptId === request.attemptId;
    if (!requestSaved) {
      let staged = false;
      if (typeof stageTranscriptionRequest === 'function') {
        try {
          const stagedMeeting = await stageTranscriptionRequest(savedMeeting.id, request, {
            cancelGeneration: getTranscriptionCancelGuardGeneration(transcriptionQueueState, savedMeeting.id),
            deleteGeneration: getTranscriptionDeleteGuardGeneration(transcriptionQueueState, savedMeeting.id),
          });
          if (stagedMeeting && stagedMeeting.id) {
            savedMeeting = stagedMeeting;
          }
          staged = Boolean(savedMeeting.transcriptionRequest
            && savedMeeting.transcriptionRequest.attemptId === request.attemptId);
        } catch (stageError) {
          staged = false;
        }
      }
      if (!staged) {
        if (typeof excludeIncompleteTranscription === 'function') {
          try {
            const excluded = await excludeIncompleteTranscription(savedMeeting.id);
            if (excluded && excluded.id) {
              savedMeeting = excluded;
            }
          } catch (excludeError) {
            // The pending row could not be blocked. Resume also ignores
            // transcriptionResumeExcluded when that flag is already stored.
          }
        }
        return {
          success: false,
          code: 'PENDING_MEETING_PERSIST_FAILED',
          error: 'Failed to save the transcription request.',
          meeting: savedMeeting,
          pendingMeeting: savedMeeting,
        };
      }
    }

    // PR2: return as soon as pending persist succeeds so Start unlocks.
    // Admission upserts the Activity row synchronously before returning the job promise.
    try {
      const jobPromise = admitMeetingTranscriptionJob({
        meetingId: savedMeeting.id,
        language: normalizedLanguage,
        modelSize: normalizedModel,
        title: savedMeeting.title || '',
        durationSeconds: resolveMeetingDurationSeconds(savedMeeting, duration),
        jobLabel: 'Transcription',
        request,
      });
      void jobPromise.catch((jobError) => {
        if (jobError && (
          jobError.code === 'TRANSCRIPTION_QUIT_SKIPPED'
          || jobError.code === 'TRANSCRIPTION_CANCELLED'
          || jobError.code === 'TRANSCRIPTION_DELETED'
          || jobError.code === 'TRANSCRIPTION_ALREADY_IN_FLIGHT'
        )) {
          return;
        }
        console.warn(
          'Background transcription job failed:',
          (jobError && jobError.message) || jobError,
        );
      });
    } catch (admitError) {
      if (admitError && (
        admitError.code === 'TRANSCRIPTION_DELETED'
        || admitError.code === 'TRANSCRIPTION_CANCELLED'
        || admitError.code === 'TRANSCRIPTION_ALREADY_IN_FLIGHT'
      )) {
        return {
          success: false,
          code: admitError.code,
          error: admitError.message,
          meeting: savedMeeting,
          pendingMeeting: savedMeeting,
        };
      }
      return { success: false, code: admitError.code || 'TRANSCRIPTION_ADMISSION_FAILED',
        error: admitError.message || 'Transcription could not be queued.',
        meeting: savedMeeting, pendingMeeting: savedMeeting };
    }

    return {
      success: true,
      enqueued: true,
      meeting: savedMeeting,
      pendingMeeting: savedMeeting,
    };
  }

  async function resumePendingTranscriptions(_options = {}) {
    if (isQuitCommitted()) {
      return { success: true, enqueuedCount: 0, meetingIds: [], skipped: [], quitSkipped: true };
    }
    // Locked snapshot contract: always use each meeting's persisted language/model.
    // Renderer must not send Settings overrides (changing dropdowns must not rewrite old jobs).
    const meetings = await listMeetings();
    const pending = (Array.isArray(meetings) ? meetings : []).filter((meeting) => (
      meeting
      && meeting.id
      && String(meeting.transcriptionStatus || '') === 'pending'
    ));

    const enqueued = [];
    const skipped = [];
    for (const meeting of pending) {
      if (isQuitCommitted()) {
        break;
      }
      const meetingId = String(meeting.id);
      if (inFlightJobsByMeetingId.has(meetingId)) {
        continue;
      }
      if (isTranscriptionJobDeleted(transcriptionQueueState, meetingId)
        || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)) {
        continue;
      }
      if (meeting.transcriptionResumeExcluded === true) {
        skipped.push({
          meetingId,
          code: 'PENDING_MEETING_PERSIST_FAILED',
          error: 'Transcription request was not saved.',
        });
        continue;
      }
      const existing = transcriptionQueueState.jobsByMeetingId.get(meetingId);
      if (existing && (existing.status === QUEUE_JOB_STATUSES.queued
        || existing.status === QUEUE_JOB_STATUSES.active)) {
        continue;
      }

      try {
        const admission = await enqueueMeetingControl(meetingId, async () => {
          if (isQuitCommitted()
            || isTranscriptionJobDeleted(transcriptionQueueState, meetingId)
            || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
            || inFlightJobsByMeetingId.has(meetingId)) {
            return null;
          }
          const current = transcriptionQueueState.jobsByMeetingId.get(meetingId);
          if (current && (current.status === QUEUE_JOB_STATUSES.queued
            || current.status === QUEUE_JOB_STATUSES.active)) {
            return null;
          }

          // Resume uses a persisted Parakeet request exactly. A pending Whisper
          // request or an older row without one gets a durable Parakeet request
          // (H-1); a language Parakeet cannot transcribe is refused.
          const storedRequest = meeting.transcriptionRequest
            && String(meeting.transcriptionRequest.engine || '').trim().toLowerCase() === 'parakeet'
            ? canonicalStoredRequest(meeting)
            : null;
          let request = storedRequest ? { ...storedRequest } : null;
          let needsStage = !storedRequest;
          if (!request) {
            request = {
              ...resolveReplacementParakeetRequest(
                (meeting.transcriptionRequest && meeting.transcriptionRequest.language) || meeting.language || '',
              ),
            };
          }
          if (!request.attemptId) {
            request.attemptId = crypto.randomUUID();
            needsStage = true;
          }
          request = snapshotTranscriptionRequest(request);
          if (needsStage) {
            await stageTranscriptionRequestForAttempt(meetingId, request);
          }
          if (isQuitCommitted()
            || isTranscriptionJobDeleted(transcriptionQueueState, meetingId)
            || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
            || inFlightJobsByMeetingId.has(meetingId)) {
            return null;
          }
          const jobPromise = admitMeetingTranscriptionJob({
            meetingId,
            language: request.language,
            modelSize: request.engine === 'parakeet' ? request.modelId : request.modelSize,
            title: meeting.title || '',
            durationSeconds: resolveMeetingDurationSeconds(meeting),
            jobLabel: 'Transcription',
            request,
          });
          return { jobPromise };
        });
        if (!admission) continue;
        const jobPromise = admission.jobPromise;
        enqueued.push(meetingId);
        void jobPromise.catch((jobError) => {
          if (jobError && (
            jobError.code === 'TRANSCRIPTION_QUIT_SKIPPED'
            || jobError.code === 'TRANSCRIPTION_CANCELLED'
            || jobError.code === 'TRANSCRIPTION_DELETED'
            || jobError.code === 'TRANSCRIPTION_ALREADY_IN_FLIGHT'
          )) {
            return;
          }
          console.warn(
            'Resumed transcription job failed:',
            (jobError && jobError.message) || jobError,
          );
        });
      } catch (admitError) {
        if (admitError && (
          admitError.code === 'TRANSCRIPTION_ALREADY_IN_FLIGHT'
          || admitError.code === 'TRANSCRIPTION_DELETED'
          || admitError.code === 'TRANSCRIPTION_CANCELLED'
        )) {
          continue;
        }
        if (admitError && (
          admitError.code === 'UNSUPPORTED_LANGUAGE'
          || admitError.code === 'UNSUPPORTED_MODEL'
          || admitError.code === 'PARAKEET_SELECTION_UNAVAILABLE'
          || admitError.code === 'PARAKEET_UNSUPPORTED_LANGUAGE'
          || admitError.code === 'WHISPER_RETIRED'
        )) {
          // Persisted values outside even legacy compat: surface the reason
          // instead of silently retrying the row on every startup.
          skipped.push({
            meetingId,
            code: admitError.code,
            error: admitError.message,
          });
          continue;
        }
        if (admitError && admitError.code === 'PENDING_MEETING_PERSIST_FAILED') {
          skipped.push({
            meetingId,
            code: 'PENDING_MEETING_PERSIST_FAILED',
            error: 'Transcription request was not saved.',
          });
          continue;
        }
        console.warn(
          `Skipping resume for meeting ${meetingId}:`,
          (admitError && admitError.message) || admitError,
        );
        continue;
      }
    }

    return {
      success: true,
      enqueuedCount: enqueued.length,
      meetingIds: enqueued,
      skipped,
    };
  }

  function parakeetTargetOptions(options = {}) {
    return {
      userDataDir: app.getPath('userData'),
      platform: process.platform,
      arch: process.arch,
      osRelease: typeof os.release === 'function' ? os.release() : '',
      distributionMode,
      resourcesPath,
      packaged: Boolean(app && app.isPackaged),
      ...(options.adapterId ? { adapterId: options.adapterId } : {}),
      ...(options.device ? { device: options.device } : {}),
      ...(typeof options.gpuAvailable === 'boolean' ? { gpuAvailable: options.gpuAvailable } : {}),
      ...(options.preferCpu === true ? { preferCpu: true } : {}),
    };
  }

  function registerIpc(ipcMain) {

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

    function sendParakeetProgress(operationId, phase) {
      sendToRenderer('transcription-engine-setup-progress', {
        operationId,
        phase,
        downloadedBytes: 0,
        totalBytes: 0,
      });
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

    function launchParakeet(commandArgs, runtimeDir, cancelSignal = null, windowsSystemCudaDirs = [], { adapterId = null } = {}) {
      return launchParakeetBootstrap({
        spawnParakeetPython: spawnParakeetPython
          ? (args, options) => spawnParakeetWithStoreCache(args, options, windowsSystemCudaDirs)
          : spawnParakeetPython,
        args: parakeetBootstrapArgs(runtimeDir, commandArgs, { adapterId }),
        runtimeDir,
        cwd: pythonConfig.backendPath,
        cancelSignal,
      });
    }

    async function probeParakeetDevice({ runtimeDir, expectedDevice, adapterId = null, cancelSignal = null }) {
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
          { adapterId },
        );
        return parseDeviceProbeStdout(stdout);
      } catch (error) {
        if (cancelSignal && cancelSignal.aborted) throw error;
        if (error && error.code === 'AI_ADDON_SETUP_CANCELLED') throw error;
        return { device: 'cpu', deviceAvailable: false };
      }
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

    ipcMain.handle('get-transcription-engine-status', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      return requireParakeetEngine(options) || getParakeetStatus(parakeetTargetOptions(options));
    });

    ipcMain.handle('setup-transcription-engine', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const rejected = requireParakeetEngine(options);
      if (rejected) {
        return rejected;
      }
      if (isQuitCommitted()) {
        return {
          ok: false,
          code: 'QUIT_IN_PROGRESS',
          message: 'Parakeet setup was skipped because the app is quitting.',
        };
      }
      const operationId = crypto.randomUUID();
      const controller = new AbortController();
      parakeetSetupControllers.set(operationId, controller);
      try {
        const status = await setupParakeetImplementation({
          ...parakeetTargetOptions(options),
          operationId,
          operation: options.operation === 'repair' ? 'repair' : 'install',
          cancelSignal: controller.signal,
          downloader: downloadFile,
          emitProgress: (progress) => sendToRenderer('transcription-engine-setup-progress', {
            operationId,
            phase: progress.phase,
            downloadedBytes: progress.downloadedBytes || 0,
            totalBytes: progress.totalBytes || 0,
            ...(Number.isFinite(progress.speedBytesPerSec) && progress.speedBytesPerSec >= 0
              ? { speedBytesPerSec: Math.round(progress.speedBytesPerSec) }
              : {}),
            ...(Number.isFinite(progress.etaSeconds) && progress.etaSeconds >= 0
              ? { etaSeconds: Math.round(progress.etaSeconds) }
              : {}),
          }),
          materializeRuntime: materializeParakeetRuntime,
          probeDevice: probeParakeetDevice,
          isQuitCommitted,
          runValidationAndPromotion: ({ cancelSignal, onWaiting, action }) => (
            createAbortableComputeAction({
              cancelSignal,
              cancelMessage: 'Parakeet setup was canceled.',
              onWaiting: () => {
                if (typeof onWaiting === 'function') onWaiting();
              },
              action: async () => {
                assertParakeetOperationAllowed(cancelSignal, 'setup');
                return action();
              },
            })
          ),
        });
        return { ...status, operationId };
      } catch (error) {
        return {
          ok: false,
          operationId,
          code: error.code || 'PARAKEET_ARTIFACT_INVALID',
          message: error.message,
        };
      } finally {
        parakeetSetupControllers.delete(operationId);
      }
    });

    ipcMain.handle('cancel-transcription-engine-setup', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const controller = parakeetSetupControllers.get(options.operationId);
      if (controller) {
        controller.abort();
      }
      return { ok: true, operationId: options.operationId || null };
    });

    ipcMain.handle('validate-transcription-engine', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const rejected = requireParakeetEngine(options);
      if (rejected) {
        return rejected;
      }
      if (isQuitCommitted()) {
        return {
          ok: false,
          code: 'QUIT_IN_PROGRESS',
          message: 'Parakeet validation was skipped because the app is quitting.',
        };
      }
      const operationId = crypto.randomUUID();
      const controller = new AbortController();
      parakeetSetupControllers.set(operationId, controller);
      sendParakeetProgress(operationId, 'waiting-for-validation');
      try {
        const status = await createAbortableComputeAction({
          cancelSignal: controller.signal,
          cancelMessage: 'Parakeet validation was canceled.',
          onWaiting: () => sendParakeetProgress(operationId, 'waiting-for-validation'),
          action: async () => {
            assertParakeetOperationAllowed(controller.signal, 'validation');
            sendParakeetProgress(operationId, 'validating');
            return validateParakeetImplementation({
              ...parakeetTargetOptions(options),
              probeDevice: probeParakeetDevice,
              cancelSignal: controller.signal,
              isQuitCommitted,
            });
          },
        });
        return { ...status, operationId };
      } catch (error) {
        return {
          ok: false,
          operationId,
          code: error.code || 'PARAKEET_ARTIFACT_INVALID',
          message: error.message,
        };
      } finally {
        parakeetSetupControllers.delete(operationId);
      }
    });

    ipcMain.handle('remove-transcription-engine', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const rejected = requireParakeetEngine(options);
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
      try {
        return await removeParakeet({
          ...parakeetTargetOptions(options),
          hasPendingWork: () => hasPendingAiComputeWork() || parakeetSetupControllers.size > 0,
        });
      } catch (error) {
        return { ok: false, code: error.code || 'PARAKEET_SETUP_BUSY', message: error.message };
      }
    });

    /**
     * Check if Whisper model is downloaded
     */
    ipcMain.handle('check-model-downloaded', async (event, modelSize) => {
      assertTrustedRendererSender(event);
      const size = requireSelectableModelSize(modelSize);
      return new Promise((resolve) => {
        const { cacheDir, modelPatterns } = buildModelDownloadCheck({
          platform: process.platform,
          arch: process.arch,
          homeDir: os.homedir(),
          modelSize: size,
        });

        try {
          const modelExists = cacheContainsCompleteTranscriptionModel({
            cacheDir,
            modelPatterns,
            platform: process.platform,
            arch: process.arch,
          });
          resolve({ downloaded: modelExists, modelSize: size });
        } catch (e) {
          // If we can't check, assume not downloaded
          resolve({ downloaded: false, modelSize: size });
        }
      });
    });

    /**
     * Download Whisper model (preload)
     */
    ipcMain.handle('download-model', async (event, modelSize) => {
      assertTrustedRendererSender(event);
      const model = requireSelectableModelSize(modelSize);
      if (isQuitCommitted()) {
        const error = new Error('Cannot download a Whisper model while the app is quitting.');
        error.code = 'QUIT_IN_PROGRESS';
        throw error;
      }
      if (activeModelDownload) {
        throw new Error('A Whisper model download is already in progress. Cancel it or wait for it to finish.');
      }
      const preflightDownloadCheck = getTranscriptionModelDownloadCheck(model);
      if (!isTranscriptionModelCached(model, preflightDownloadCheck)) {
        assertEnoughDiskSpace({
          targetPath: preflightDownloadCheck.cacheDir,
          requiredBytes: getWhisperRequiredDiskBytes(model),
          label: `the Whisper ${model} model download`,
          code: 'INSUFFICIENT_DISK_SPACE',
          fsModule: fs,
        });
      }
      // Stay off the compute queue. Serialize with active transcription via
      // gpuResourceActionQueue so downloads run between jobs (Phase 2) without
      // overlapping loaded CUDA DLLs or using a multi-minute idle wait.
      const idleController = new AbortController();
      activeModelDownload = { process: null, controller: idleController, model };

      return enqueueGpuResourceAction(() => {
        if (isQuitCommitted()) {
          const error = new Error('Whisper model download was skipped because the app is quitting.');
          error.code = 'QUIT_IN_PROGRESS';
          throw error;
        }
        if (idleController.signal.aborted) {
          throw new Error('Model download was canceled.');
        }
        return runWallClockComputeAction({
        timeoutMs: AI_COMPUTE_TIMEOUT_MS.modelDownload,
        label: 'Whisper model download',
        terminateProcess: terminateProcessBestEffort,
        action: (registerProcess) => new Promise((resolve, reject) => {
        console.log(`Downloading Whisper model: ${model}`);

        const downloadCheck = getTranscriptionModelDownloadCheck(model);
        let settled = false;
        const finish = (callback, value) => {
          if (settled) {
            return;
          }
          settled = true;
          if (activeModelDownload && activeModelDownload.controller === idleController) {
            activeModelDownload = null;
          }
          callback(value);
        };

        let python;
        try {
          python = spawnTrackedPython(buildWhisperPreloadArgs({
            platform: process.platform,
            arch: process.arch,
            modelSize: model,
          }), {
            cwd: pythonConfig.backendPath,
            env: buildTranscriptionRuntimeEnv({
              cacheDir: downloadCheck.cacheDir,
              modelCached: false,
              baseEnv: buildScopedCudaRuntimeEnv(),
            }),
          });
        } catch (error) {
          finish(reject, error);
          return;
        }

        if (activeModelDownload && activeModelDownload.controller === idleController) {
          activeModelDownload.process = python;
        }
        registerProcess(python);

        let hasError = false;
        const progressRedactor = createLineChunkRedactor();

        const handleAbort = () => {
          terminateProcessBestEffort(python);
        };
        idleController.signal.addEventListener('abort', handleAbort, { once: true });

        python.stderr.on('data', (data) => {
          const output = data.toString();
          console.log(`[Model Download] ${output}`);

          sendRedactedProgress('model-download-progress', output, progressRedactor);

          // Check for errors
          if (isModelDownloadErrorOutput(output)) {
            hasError = true;
          }
        });

        python.on('close', (code) => {
          idleController.signal.removeEventListener('abort', handleAbort);
          flushRedactedProgress('model-download-progress', progressRedactor);
          if (idleController.signal.aborted) {
            finish(reject, new Error('Model download was canceled.'));
            return;
          }
          if (code === 0) {
            console.log('Model downloaded successfully');
            finish(resolve, { success: true });
            return;
          }
          // Non-zero exit (taskkill/quit/partial): only report success if the cache is complete.
          if (!hasError && isTranscriptionModelCached(model, downloadCheck)) {
            console.log('Model download completed with warnings; cache is complete');
            finish(resolve, { success: true });
            return;
          }
          finish(reject, new Error(
            hasError
              ? 'Failed to download model'
              : `Model download exited with code ${code} before the cache was complete.`,
          ));
        });

        python.on('error', (error) => {
          idleController.signal.removeEventListener('abort', handleAbort);
          flushRedactedProgress('model-download-progress', progressRedactor);
          finish(reject, idleController.signal.aborted
            ? new Error('Model download was canceled.')
            : error);
        });
        }),
        });
      }).finally(() => {
        if (activeModelDownload && activeModelDownload.controller === idleController) {
          activeModelDownload = null;
        }
      });
    });

    ipcMain.handle('cancel-download-model', async (event) => {
      assertTrustedRendererSender(event);
      if (!activeModelDownload) {
        return { canceled: false, message: 'No Whisper model download is currently running.' };
      }
      activeModelDownload.controller.abort();
      terminateProcessBestEffort(activeModelDownload.process);
      return { canceled: true };
    });

    /**
     * Transcribe audio file
     */
    ipcMain.handle('transcribe-audio', async (event, options) => {
      assertTrustedRendererSender(event);
      // Direct Whisper transcription has no renderer caller and is retired
      // (Decision T1). The handler body below is removed in H-3.
      if (allowLegacyWhisperJobsForTests !== true) {
        throw createRetiredWhisperError();
      }

      const request = options || {};
      let { audioFile } = request;

      // NEW work: curated Small/Medium/Large v3 + 11-language lists only. Present
      // fields validate raw ('' must reject, not fall back to English).
      const validated = rejectUnsupportedNewSelection({
        language: resolveNewSelectionField(request, 'language', 'en'),
        modelSize: resolveNewSelectionField(request, 'modelSize', 'small'),
      });
      const language = validated.language;
      const modelSize = validated.modelSize;

      const recordingsDir = getRecordingsDir();
      audioFile = resolveTranscriptionAudioFile({
        audioFile,
        recordingsDir,
        existsSync: fs.existsSync,
      });
      audioFile = assertSafeExistingRecordingAudioPath(audioFile);

      return enqueueAiComputeAction(async () => {
        return runWallClockComputeAction({
          timeoutMs: getTranscriptionComputeTimeoutMs(modelSize),
          label: 'Transcription',
          terminateProcess: terminateProcessBestEffort,
          action: async (registerProcess) => {
            const transcriptionResult = await runNormalTranscriptionWithCudaFallback({
              audioFile,
              language,
              modelSize,
              registerProcess,
            });
            try {
              await writeAttemptCaptionsSidecar({
                audioFile,
                transcriptMarkdown: transcriptionResult?.transcriptContent || '',
                transcriptPath: transcriptionResult?.output_file || null,
                transcriptionResult,
              });
            } catch (captionsError) {
              console.warn('Could not persist caption timing sidecar:', captionsError && captionsError.message);
            }
            return transcriptionResult;
          },
        });
      });
    });

    ipcMain.handle('transcribe-audio-with-speakers', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      if (allowLegacyWhisperJobsForTests !== true) {
        throw createRetiredWhisperError();
      }

      const request = options || {};
      let { audioFile, speakerCount } = request;
      // NEW work: curated Small/Medium/Large v3 + 11-language lists only. Present
      // fields validate raw ('' must reject, not fall back to English).
      const validatedSpeakers = rejectUnsupportedNewSelection({
        language: resolveNewSelectionField(request, 'language', 'en'),
        modelSize: resolveNewSelectionField(request, 'modelSize', 'small'),
      });
      const language = validatedSpeakers.language;
      const modelSize = validatedSpeakers.modelSize;

      if (!audioFile) {
        throw new Error('transcribe-audio-with-speakers requires an audioFile');
      }

      audioFile = resolveTranscriptionAudioFile({
        audioFile,
        recordingsDir: getRecordingsDir(),
        existsSync: fs.existsSync,
      });

      const resolvedAudioPath = assertSafeExistingRecordingAudioPath(audioFile);
      const passiveAiStatus = await checkAiAddonSetupStatus(getAiAddonRuntimeOptions());
      const passiveDiarizationStatus = passiveAiStatus && passiveAiStatus.features && passiveAiStatus.features.diarization;
      const passiveModelRef = passiveDiarizationStatus ? getDiarizationModelRef(passiveDiarizationStatus.modelId) : null;
      if (process.platform !== 'linux' && !canStartGuidedDiarization({
        status: passiveDiarizationStatus && passiveDiarizationStatus.status,
        setupComplete: passiveDiarizationStatus && passiveDiarizationStatus.setupComplete,
        engine: passiveDiarizationStatus && passiveDiarizationStatus.engine,
        modelRef: passiveModelRef,
      })) {
        throw new Error('Speaker identification setup is not ready.');
      }
      const guidedEngine = resolveSpawnDiarizationEngine(passiveDiarizationStatus.engine);
      throwIfPackagedSpeakrsCliMissing(guidedEngine);
      const recordingsDir = getRecordingsDir();
      const finalTranscriptPath = resolvedAudioPath.replace(/\.[^/.]+$/, '.md');
      if (!isSafeRecordingsMarkdownPath({ filePath: finalTranscriptPath, recordingsDir })) {
        throw new Error('Speaker-guided transcript must be a Markdown file in the recordings directory.');
      }
      // The temporary file keeps a .md suffix so the existing Markdown path guard can
      // validate it; startup cleanup removes orphaned hidden guided temp files.
      const tempTranscriptPath = buildGuidedTranscriptTempPath({ finalTranscriptPath });
      if (!isSafeRecordingsMarkdownPath({ filePath: tempTranscriptPath, recordingsDir })) {
        throw new Error('Temporary speaker-guided transcript path is invalid.');
      }

      return enqueueAiComputeAction(async () => {
        return runWallClockComputeAction({
          timeoutMs: getGuidedTranscriptionComputeTimeoutMs(modelSize),
          label: 'Speaker-guided transcription',
          terminateProcess: terminateProcessBestEffort,
          action: async (registerProcess) => {
            const admitted = await requireDiarizationComputeAdmission(guidedEngine, { registerProcess });
            const { windowsCudaDir, windowsSystemCudaDirs } = await resolveWindowsCudaTarget(registerProcess);
            const guidedResult = await runAdmittedGuidedWhisper({
            request: {
              audioPath: resolvedAudioPath,
              outputTranscript: tempTranscriptPath,
              language,
              modelSize,
              modelRef: admitted.catalogModelRef || admitted.diarizationStatus.modelId,
              speakerCount: speakerCount || admitted.diarizationStatus.speakerCount || 'auto',
              requiredDevice: admitted.requiredDevice,
              engine: admitted.engine,
            },
            cwd: pythonConfig.backendPath,
            windowsCudaDir,
            windowsSystemCudaDirs,
            finalTranscriptPath,
            tempTranscriptPath,
            modelSize,
            fsPromises: fs.promises,
            registerProcess,
            terminateProcess: terminateProcessBestEffort,
            summarizeError: summarizeDiarizationError,
            onProgressLine: (line) => {
              const progressEvent = parseAiBackendProgressLine(line, 'diarization');
              if (progressEvent) {
                sendToRenderer('diarization-progress', progressEvent);
              } else if (line.trim()) {
                sendToRenderer('transcription-progress', `${redactSensitiveText(line)}\n`);
              }
            },
            });
            try {
              await writeAttemptCaptionsSidecar({
                audioFile: resolvedAudioPath,
                transcriptMarkdown: guidedResult?.transcriptContent || '',
                transcriptPath: guidedResult?.output_file || finalTranscriptPath,
                transcriptionResult: guidedResult,
              });
            } catch (captionsError) {
              console.warn('Could not persist caption timing sidecar:', captionsError && captionsError.message);
            }
            return guidedResult;
          },
        });
      });
    });

    ipcMain.handle('diarize-transcript', async (event, options = {}) => {
      assertTrustedRendererSender(event);

      const { audioPath, segments, segmentsJsonPath, speakerCount } = options;

      if (!audioPath) {
        throw new Error('diarize-transcript requires an audioPath');
      }

      const passiveAiStatus = await checkAiAddonSetupStatus(getAiAddonRuntimeOptions());
      const passiveDiarizationStatus = passiveAiStatus && passiveAiStatus.features && passiveAiStatus.features.diarization;
      const passiveModelRef = passiveDiarizationStatus ? getDiarizationModelRef(passiveDiarizationStatus.modelId) : null;
      if (process.platform !== 'linux' && !canStartGuidedDiarization({
        status: passiveDiarizationStatus && passiveDiarizationStatus.status,
        setupComplete: passiveDiarizationStatus && passiveDiarizationStatus.setupComplete,
        engine: passiveDiarizationStatus && passiveDiarizationStatus.engine,
        modelRef: passiveModelRef,
      })) {
        throw new Error('Speaker identification setup is not ready.');
      }
      const diarizeEngine = resolveSpawnDiarizationEngine(passiveDiarizationStatus.engine);
      throwIfPackagedSpeakrsCliMissing(diarizeEngine);
      const resolvedAudioPath = assertSafeExistingRecordingAudioPath(audioPath);

      let tempSegmentsPath = null;
      let resolvedSegmentsJsonPath = segmentsJsonPath;
      if (!resolvedSegmentsJsonPath) {
        if (!Array.isArray(segments)) {
          throw new Error('diarize-transcript requires transcript segments');
        }
        const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'avanevis-diarization-segments-'));
        tempSegmentsPath = path.join(tempDir, 'segments.json');
        await fs.promises.writeFile(tempSegmentsPath, JSON.stringify({ segments }, null, 2), 'utf8');
        resolvedSegmentsJsonPath = tempSegmentsPath;
      } else {
        resolvedSegmentsJsonPath = assertSafeExistingSegmentsPath(resolvedSegmentsJsonPath);
      }

      const resolvedOutputPath = buildDiarizationOutputPath({ audioPath: resolvedAudioPath });
      if (!isSafeRecordingsJsonPath({ filePath: resolvedOutputPath, recordingsDir: getRecordingsDir() })) {
        throw new Error('Speaker labels output must be a JSON file in the recordings directory.');
      }
      return enqueueAiComputeAction(async () => {
        try {
          return await runWallClockComputeAction({
            timeoutMs: AI_COMPUTE_TIMEOUT_MS.diarization,
            label: 'Speaker identification',
            terminateProcess: terminateProcessBestEffort,
            action: async (registerProcess) => {
              const admitted = await requireDiarizationComputeAdmission(diarizeEngine, { registerProcess });
              return new Promise((resolve, reject) => {
              const python = spawnTrackedPython(buildManagedDiarizationArgs({
                audioPath: resolvedAudioPath,
                segmentsJsonPath: resolvedSegmentsJsonPath,
                outputPath: resolvedOutputPath,
                modelRef: admitted.catalogModelRef || admitted.diarizationStatus.modelId,
                speakerCount,
                requiredDevice: admitted.requiredDevice,
                engine: admitted.engine,
              }), {
                cwd: pythonConfig.backendPath,
                env: buildDiarizationChildEnv({ engine: admitted.engine, requiredDevice: admitted.requiredDevice }),
              });
              registerProcess(python);

              let output = '';
              let errorOutput = '';
              const stdoutOverflow = { overflowed: false };

              python.stdout.on('data', (data) => {
                output = appendSpawnJsonStdout(output, data, stdoutOverflow);
              });

              python.stderr.on('data', (data) => {
                const stderrChunk = data.toString();
                errorOutput = appendSpawnLogBuffer(errorOutput, stderrChunk);
                for (const line of stderrChunk.split(/\r?\n/)) {
                  const progressEvent = parseAiBackendProgressLine(line, 'diarization');
                  if (progressEvent) {
                    sendToRenderer('diarization-progress', progressEvent);
                  }
                }
              });

              python.on('close', (code) => {
                if (tempSegmentsPath) {
                  fs.promises.rm(path.dirname(tempSegmentsPath), { recursive: true, force: true }).catch(() => {});
                }

                if (stdoutOverflow.overflowed) {
                  reject(new Error('Speaker diarization output exceeded the maximum allowed size.'));
                  return;
                }

                if (code === 0) {
                  try {
                    resolve(JSON.parse(output));
                  } catch (error) {
                    reject(new Error(`Failed to parse diarization result: ${error.message}`));
                  }
                  return;
                }

                const reason = summarizeDiarizationError(errorOutput);
                reject(new Error(reason || 'Speaker diarization failed.'));
              });

              python.on('error', (error) => {
                if (tempSegmentsPath) {
                  fs.promises.rm(path.dirname(tempSegmentsPath), { recursive: true, force: true }).catch(() => {});
                }
                reject(error);
              });
              });
            },
          });
        } catch (error) {
          if (tempSegmentsPath) {
            await fs.promises.rm(path.dirname(tempSegmentsPath), { recursive: true, force: true }).catch(() => {});
          }
          throw error;
        }
      });
    });

    ipcMain.handle('finalize-recording-transcription', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      return finalizeRecordingTranscription(options || {});
    });

    ipcMain.handle('cancel-pending-transcription', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      const meetingId = String((options && options.meetingId) || '').trim();
      if (!meetingId) {
        throw new Error('cancel-pending-transcription requires a meetingId');
      }

      return enqueueMeetingControl(meetingId, async () => {
        let job = transcriptionQueueState.jobsByMeetingId.get(meetingId);
        let hasInflight = inFlightJobsByMeetingId.has(meetingId);
        let cancelGeneration = getTranscriptionCancelGuardGeneration(
          transcriptionQueueState,
          meetingId,
        );

        if (!job && !hasInflight) {
          // Reserve cancellation BEFORE lookup so concurrent Resume/Retry cannot
          // admit cleanly during the await, then write completed over failed.
          cancelGeneration = markTranscriptionJobCancelled(transcriptionQueueState, meetingId);
          bumpJobEpoch(meetingId);
          try {
            const meeting = await lookupMeetingById(meetingId);
            hasInflight = inFlightJobsByMeetingId.has(meetingId);
            job = transcriptionQueueState.jobsByMeetingId.get(meetingId);
            if (!hasInflight && !job) {
              if (meeting && String(meeting.transcriptionStatus || '') === 'pending') {
                const updatedMeeting = await updateMeetingTranscriptionStatus(meetingId, {
                  status: 'failed',
                  transcriptionError: USER_CANCELLED_TRANSCRIPTION_ERROR,
                });
                if (inFlightJobsByMeetingId.has(meetingId)) {
                  const racedActive = shouldTerminateComputeJobsForMeeting({
                    activeMeetingId: transcriptionQueueState.activeMeetingId,
                    targetMeetingId: meetingId,
                  });
                  if (racedActive) {
                    await terminateActiveTranscriptionComputeJobs(meetingId);
                    await awaitInFlightJobSettlement(meetingId);
                    clearTranscriptionJobCancelFlag(
                      transcriptionQueueState,
                      meetingId,
                      cancelGeneration,
                    );
                  }
                  // Queued race: keep generation-owned cancel until the closure settles.
                  return {
                    success: true,
                    cancelled: true,
                    meeting: updatedMeeting,
                    durableOnly: true,
                    deferredSettlement: !racedActive,
                    generation: cancelGeneration,
                  };
                }
                clearTranscriptionJobCancelFlag(
                  transcriptionQueueState,
                  meetingId,
                  cancelGeneration,
                );
                return {
                  success: true,
                  cancelled: true,
                  meeting: updatedMeeting,
                  durableOnly: true,
                  generation: cancelGeneration,
                };
              }
              clearTranscriptionJobCancelFlag(
                transcriptionQueueState,
                meetingId,
                cancelGeneration,
              );
              return {
                success: false,
                cancelled: false,
                code: 'NO_SUCH_JOB',
                message: 'No queued transcription job exists for that meeting.',
              };
            }
            // Fall through — concurrent admission raced the durable-only path.
          } catch (_lookupError) {
            hasInflight = inFlightJobsByMeetingId.has(meetingId);
            job = transcriptionQueueState.jobsByMeetingId.get(meetingId);
            if (!hasInflight && !job) {
              clearTranscriptionJobCancelFlag(
                transcriptionQueueState,
                meetingId,
                cancelGeneration,
              );
              return {
                success: false,
                cancelled: false,
                code: 'NO_SUCH_JOB',
                message: 'No queued transcription job exists for that meeting.',
              };
            }
          }
        }

        job = transcriptionQueueState.jobsByMeetingId.get(meetingId);
        hasInflight = inFlightJobsByMeetingId.has(meetingId);
        const isActiveTarget = shouldTerminateComputeJobsForMeeting({
          activeMeetingId: transcriptionQueueState.activeMeetingId,
          targetMeetingId: meetingId,
        });

        // Capture before markTranscriptionJobCancelled flips queued → cancelled.
        // Also treat already-cancelled rows (durable-path fallthrough) as queued-cancel.
        const wasNonActiveQueued = Boolean(
          job
          && !isActiveTarget
          && (job.status === QUEUE_JOB_STATUSES.queued
            || job.status === QUEUE_JOB_STATUSES.cancelled)
        );

        if (!isTranscriptionJobCancelled(transcriptionQueueState, meetingId)) {
          cancelGeneration = markTranscriptionJobCancelled(transcriptionQueueState, meetingId);
          bumpJobEpoch(meetingId);
        } else if (cancelGeneration == null) {
          cancelGeneration = getTranscriptionCancelGuardGeneration(
            transcriptionQueueState,
            meetingId,
          );
        }

        job = transcriptionQueueState.jobsByMeetingId.get(meetingId);
        hasInflight = inFlightJobsByMeetingId.has(meetingId);

        // Queued (not yet active): persist durable failed so quit/relaunch cannot
        // resurface this meeting as resumable pending.
        if (wasNonActiveQueued) {
          const updatedMeeting = await updateMeetingTranscriptionStatus(meetingId, {
            status: 'failed',
            transcriptionError: USER_CANCELLED_TRANSCRIPTION_ERROR,
          });
          upsertQueueJob(transcriptionQueueState, {
            meetingId,
            status: QUEUE_JOB_STATUSES.failed,
            phase: QUEUE_JOB_PHASES.cancelled,
          });
          // Drop the in-flight map entry and cancel flag so Retry can re-admit
          // immediately. The parked FIFO closure's .finally is identity-guarded
          // (`=== promise`) and the bumped epoch self-cancels when it reaches head.
          inFlightJobsByMeetingId.delete(meetingId);
          clearTranscriptionJobCancelFlag(
            transcriptionQueueState,
            meetingId,
            cancelGeneration,
          );
          publishTranscriptionQueueState();
          // Do not await settlement — cancel/epoch guards stop later writes.
          return {
            success: true,
            cancelled: true,
            meeting: updatedMeeting,
            deferredSettlement: false,
            generation: cancelGeneration,
          };
        }

        // Active for this meeting only: terminate its wall-clock child, then await settle.
        if (isActiveTarget) {
          await terminateActiveTranscriptionComputeJobs(meetingId);
          publishTranscriptionQueueState();
          await awaitInFlightJobSettlement(meetingId);
          return {
            success: true,
            cancelled: true,
            active: true,
            generation: cancelGeneration,
          };
        }

        publishTranscriptionQueueState();
        return {
          success: true,
          cancelled: true,
          active: false,
          deferredSettlement: hasInflight,
          generation: cancelGeneration,
        };
      });
    });

    ipcMain.handle('resume-pending-transcriptions', async (event, options = {}) => {
      assertTrustedRendererSender(event);
      return resumePendingTranscriptions(options || {});
    });

    ipcMain.handle('get-transcription-queue-state', async (event) => {
      assertTrustedRendererSender(event);
      return getTranscriptionQueueStatePayload();
    });

    ipcMain.handle('retry-transcription', async (event, options = {}) => {
      assertTrustedRendererSender(event);

      const meetingId = String(options.meetingId || '').trim();
      if (!meetingId) {
        throw new Error('retry-transcription requires a meetingId');
      }

      const admission = await enqueueMeetingControl(meetingId, async () => {
        if (isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
          const error = new Error('Meeting was deleted before transcription finished.');
          error.code = 'TRANSCRIPTION_DELETED';
          throw error;
        }
        if (inFlightJobsByMeetingId.has(meetingId)) {
          const error = new Error('A transcription job is already in progress for this meeting.');
          error.code = 'TRANSCRIPTION_ALREADY_IN_FLIGHT';
          throw error;
        }

        const meeting = await lookupMeetingById(meetingId);
        if (!meeting || !meeting.audioPath || !meeting.transcriptPath) {
          throw new Error('Meeting is missing audio or transcript path.');
        }
        if (isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
          const error = new Error('Meeting was deleted before transcription finished.');
          error.code = 'TRANSCRIPTION_DELETED';
          throw error;
        }
        if (inFlightJobsByMeetingId.has(meetingId)) {
          const error = new Error('A transcription job is already in progress for this meeting.');
          error.code = 'TRANSCRIPTION_ALREADY_IN_FLIGHT';
          throw error;
        }

        const explicitSelection = choiceSelection(options.transcriptionSelection);
        let nextRequest;
        if (explicitSelection) {
          const resolved = resolveTranscriptionRequest(explicitSelection, newWorkTargetOptions());
          if (!resolved.ok) {
            const error = new Error(resolved.message);
            error.code = resolved.code;
            throw error;
          }
          nextRequest = { ...resolved.request };
        } else {
          // Reuse an exact current Parakeet request when still valid. If a saved
          // Parakeet revision/lock was superseded (e.g. v2 -> v3 or future CUDA lock
          // refresh), refresh it against the same adapter when available without
          // silently substituting CPU for an explicit GPU recording. A recording
          // last transcribed by Whisper (or with no saved request) moves to Parakeet v3.
          const savedIsParakeet = meeting.transcriptionRequest
            && String(meeting.transcriptionRequest.engine || '').trim().toLowerCase() === 'parakeet';
          if (savedIsParakeet) {
            const stored = validateStoredRequest(meeting.transcriptionRequest, transcriptionTargetOptions());
            if (stored.ok) {
              nextRequest = { ...stored.request };
            } else {
              const savedLang = (meeting.transcriptionRequest && meeting.transcriptionRequest.language)
                || meeting.language || '';
              const savedAdapterId = meeting.transcriptionRequest && meeting.transcriptionRequest.adapterId;
              const refreshed = resolveTranscriptionRequest(
                {
                  engine: 'parakeet',
                  language: savedLang,
                  ...(savedAdapterId ? { adapterId: savedAdapterId } : {}),
                },
                newWorkTargetOptions(),
              );
              if (!refreshed.ok) {
                const error = new Error(refreshed.message);
                error.code = refreshed.code;
                throw error;
              }
              nextRequest = { ...refreshed.request };
            }
          } else {
            nextRequest = {
              ...resolveReplacementParakeetRequest(
                (meeting.transcriptionRequest && meeting.transcriptionRequest.language) || meeting.language || '',
              ),
            };
          }
        }
        nextRequest.attemptId = crypto.randomUUID();
        nextRequest = snapshotTranscriptionRequest(nextRequest);
        await stageTranscriptionRequestForAttempt(meetingId, nextRequest);

        if (isTranscriptionJobDeleted(transcriptionQueueState, meetingId)) {
          const error = new Error('Meeting was deleted before transcription finished.');
          error.code = 'TRANSCRIPTION_DELETED';
          throw error;
        }
        if (isTranscriptionJobCancelled(transcriptionQueueState, meetingId)) {
          const error = new Error(USER_CANCELLED_TRANSCRIPTION_ERROR);
          error.code = 'TRANSCRIPTION_CANCELLED';
          throw error;
        }
        if (inFlightJobsByMeetingId.has(meetingId)) {
          const error = new Error('A transcription job is already in progress for this meeting.');
          error.code = 'TRANSCRIPTION_ALREADY_IN_FLIGHT';
          throw error;
        }

        assertSafeExistingRecordingAudioPath(meeting.audioPath);
        assertSafeExistingTranscriptPath(meeting.transcriptPath);
        const jobPromise = admitMeetingTranscriptionJob({
          meetingId,
          language: nextRequest.language,
          modelSize: nextRequest.engine === 'parakeet' ? nextRequest.modelId : nextRequest.modelSize,
          request: nextRequest,
          title: meeting.title || '',
          durationSeconds: resolveMeetingDurationSeconds(meeting),
          clearPriorDiarization: nextRequest.engine === 'whisper',
          jobLabel: 'Transcription retry',
        });
        return { jobPromise };
      });
      return admission.jobPromise;
    });
  }

  return {
    getTranscriptionModelDownloadCheck,
    isTranscriptionModelCached,
    getTranscriptionRuntimeEnv,
    getTranscriberArgs,
    getTranscriberBackendName,
    buildManagedModuleShim,
    buildManagedPythonModuleArgs,
    buildManagedDiarizationArgs,
    buildManagedDiarizationGuidedTranscriptionArgs,
    buildDiarizationChildEnv,
    canStartGuidedDiarization,
    runTranscriptionProcess,
    runNormalTranscriptionWithCudaFallback,
    resolveGuidedDiarizationStatus,
    cleanupGuidedTranscriptTempFiles,
    runMeetingTranscriptionJob,
    admitMeetingTranscriptionJob,
    finalizeRecordingTranscription,
    validateImportSelection,
    resumePendingTranscriptions,
    getNewWorkTargetOptions: newWorkTargetOptions,
    // Slice A policy seams (wiring + tests): strict new-work validation and
    // canonical legacy-compat resolution.
    rejectUnsupportedNewSelection,
    resolveLegacyCompatibleSelection,
    requireSelectableModelSize,
    cancelJobForDelete,
    clearMeetingDeleteGuard,
    getBusyTranscriptionJobCount,
    hasActiveDownloadsOrSetup: () => Boolean(activeModelDownload) || parakeetSetupControllers.size > 0,
    getTranscriptionQueueStatePayload,
    publishTranscriptionQueueState,
    syncMeetingTitleToQueue,
    abortModelDownloadForQuit: () => {
      if (!activeModelDownload) {
        return false;
      }
      activeModelDownload.controller.abort();
      terminateProcessBestEffort(activeModelDownload.process);
      return true;
    },
    registerIpc,
  };
}

/**
 * Convenience wiring helper: build the transcription service and register IPC.
 */
function registerTranscriptionService(ipcMain, deps) {
  const service = createTranscriptionService(deps);
  service.registerIpc(ipcMain);
  return service;
}

module.exports = { createTranscriptionService, registerTranscriptionService };
