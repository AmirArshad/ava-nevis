/**
 * Main process for AvaNevis Electron app.
 *
 * This file:
 * - Creates the application window
 * - Manages communication between UI and Python backend
 * - Handles application lifecycle
 */

const { app, BrowserWindow, ipcMain, Tray, Menu, dialog, powerSaveBlocker, shell, Notification, nativeImage } = require('electron');
const path = require('path');
const { pathToFileURL } = require('url');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');

// Packaged signal for the main process and any worker_threads it spawns (tar
// extractor, etc.). Python children also receive this via buildPythonEnv();
// without setting it here, workers inherit a flagless process.env and cannot
// prefer the absolute system tar over PATH lookup.
if (app.isPackaged) {
  process.env.AVANEVIS_PACKAGED = '1';
}
const {
  buildRecordingPreflightReport,
  buildMacOSPermissionCheckFailureStatus,
  buildQuitRecordingDialogOptions,
  buildDiarizationOutputPath,
  buildPythonModuleArgs,
  buildHuggingFaceOfflineEnv,
  getQuitInterceptState,
  getRecorderCloseAction,
  getRecorderEventAction,
  getRecordingStopTimeout,
  findRecorderResultPayload,
  getRecorderResultAudioPath,
  normalizeRecordingStopPayload,
  parseRecordingStopResult,
  resolveStopTimeoutAction,
  isSafeRecordingsJsonPath,
  isSafeRecordingsMarkdownPath,
  parseRecorderStdoutChunk,
  parsePythonVersion,
  parseAiBackendProgressLine,
  resolveExternalUrl,
  getLegalNoticesPath,
  resolveTranscriptionAudioFile,
  appendCappedSpawnLogBuffer,
  appendSpawnJsonResultBuffer,
  createLineChunkRedactor,
  buildRecorderBusyResponse,
  isRecorderBusy,
  SPAWN_LOG_BUFFER_MAX_CHARS,
  SPAWN_JSON_RESULT_BUFFER_MAX_CHARS,
  redactSensitiveText,
  MACOS_PERMISSION_CHECK_TIMEOUT_MS,
  AI_COMPUTE_TIMEOUT_MS,
  runWallClockComputeAction,
  getActiveWallClockComputeJob,
  shouldSkipQuitComputeDrain,
  terminateNonAbortableQuitComputeJobs,
  resolveBeforeQuitAction,
  collectProcessesToKillOnQuit,
  dispatchBeforeQuitAction,
  formatQueuedTranscriptionBusyMessage,
} = require('./main-process-helpers');
const { signalProcessTree } = require('./main-process/quit-lifecycle-helpers');
const {
  buildTranscriptionPlaceholderMarkdown,
  formatDurationForTranscript,
  sanitizeTranscriptionError,
} = require('./main-process/transcription-placeholder');
const { resolveDistributionMode } = require('./main/distribution-mode');
const { createStorageExportService } = require('./main/storage-export-service');
const {
  getBundledSpeakrsCliPath,
  buildSummaryRuntimeEnv,
} = require('./ai-addon/manifest-store');
const { createPythonRuntime } = require('./main/python-runtime');
const { createSummaryProcessSlot } = require('./main/summary-process-slot');
const { parseNvidiaMemory, classifyWindowsGpuAdapters } = require('./ai-addon/summary-device-fit');
const { registerMeetingManagerClient } = require('./main/meeting-manager-client');
const { registerDeviceIpc } = require('./main/device-ipc');
const { registerFileExportIpc } = require('./main/file-export-ipc');
const {
  createAsyncActionQueue,
  createAiComputeQueue,
} = require('./main/ai-compute-queue');
const { createGpuRuntimeService } = require('./main/gpu-runtime-service');
const { terminateProcessBestEffort } = require('./main/process-termination');
const { createManagedProcessArgs } = require('./main/managed-process-args');
const {
  createAiAddonIpc,
  createAiAddonCancelErrorStandalone,
} = require('./main/ai-addon-ipc');
const { createTranscriptionService } = require('./main/transcription-service');
const { createAudioImportService } = require('./main/audio-import-service');
const { createSummaryService } = require('./main/summary-service');
const { createHistorySearchService } = require('./main/history-search-service');
const { createChatThreadStore } = require('./main/chat-thread-store');
const { createHistoryQaService } = require('./main/history-qa-service');
const { createRecorderService } = require('./main/recorder-service');
const { createRecordingPathGuards } = require('./main/recording-path-guards');
const { createRecordingsMaintenanceGate } = require('./main/recordings-maintenance-gate');
const {
  createRecordingPresenceService,
  buildWindowCloseDialogOptions,
} = require('./main/recording-presence-service');
const linuxElectronBootstrap = process.platform === 'linux'
  ? require('./main-process/linux-electron-bootstrap')
  : null;
const {
  buildMainWindowWebPreferences,
  installSessionNetworkPrivacy,
} = require('./main-process/network-privacy');

// Ozone and password-store must be set before any other app.* call so Chromium
// does not already bind XWayland / basic_text on Hyprland.
if (linuxElectronBootstrap) {
  linuxElectronBootstrap.applyLinuxElectronCommandLineSwitches(app.commandLine, process.env);
}

// Registered before readiness so the default session and every later one
// (including electron-updater's partition) never downloads spellcheck
// dictionaries from Google.
installSessionNetworkPrivacy(app);

// Stable Windows toast activator (never use Electron's per-run generated CLSID in packaged builds).
const AVANEVIS_TOAST_ACTIVATOR_CLSID = '{A7E2C4F1-9B83-4D2E-8F61-1C0A9E5B7D33}';
const AVANEVIS_APP_USER_MODEL_ID = 'com.avanevis.app';

// Single-instance lock before readiness. Secondary instances exit immediately
// via app.exit (does not return) so they never construct services / tray / window.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.exit(0);
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });
}

if (process.platform === 'win32') {
  app.setAppUserModelId(AVANEVIS_APP_USER_MODEL_ID);
  if (typeof app.setToastActivatorCLSID === 'function') {
    try {
      app.setToastActivatorCLSID(AVANEVIS_TOAST_ACTIVATOR_CLSID);
    } catch (error) {
      console.warn('Failed to set Toast Activator CLSID:', error.message);
    }
  }
}

// Use Electron's default userData path, which handles packaging correctly
// This is typically: C:\Users\<username>\AppData\Roaming\AvaNevis
// No need to set a custom path - Electron manages this properly

const appState = { mainWindow: undefined,
  tray: null,
  isQuitting: false,
  quitWorkflowPromise: null,
  aiQuitDrainPromise: null,
  allowImmediateQuit: false,
  /** Once a quit drain begins, reject new recording/summary work until quit completes or is canceled. */
  quitCommitted: false,
  pendingUpdateInstall: false,
  // Assigned at composition root after services are constructed.
  aiAddonIpc: null,
  gpuRuntimeService: null,
  summaryService: null,
  historyQaService: null,
  transcriptionService: null,
  recorderService: null,
  recordingPresenceService: null,
  updaterService: null,
  appStartupComplete: false,
  revealWindowWhenReady: false,
  summaryDeviceMemoryProbe: null,
  summaryDeviceMemorySnapshot: null,
  summaryDeviceMemoryReadAt: 0,
  summaryWindowsGpuCompatibility: null,
  updaterServicePromise: null,
  updaterIpcHandlers: null,
  updaterDisposed: false,
  cachedPythonVersionOutput: null,
  inFlightPythonVersionCheck: null,
  deferredStartupTasksScheduled: false,
  deferredStartupTasksStarted: false,
  startupRecoveryCheckStarted: false,
  applicationMenuInitialized: false };

function showMainWindow() {
  if (!appState.appStartupComplete) {
    appState.revealWindowWhenReady = true;
    return;
  }
  if (!appState.mainWindow || appState.mainWindow.isDestroyed()) {
    createWindow();
    if (!appState.mainWindow || appState.mainWindow.isDestroyed()) {
      return;
    }
  }
  if (appState.mainWindow.isMinimized()) {
    appState.mainWindow.restore();
  }
  appState.mainWindow.show();
  appState.mainWindow.focus();
}

function toggleMainWindow() {
  if (appState.mainWindow && appState.mainWindow.isVisible() && !appState.mainWindow.isMinimized()) {
    if (
      process.platform === 'win32'
      && appState.recordingPresenceService
      && appState.recordingPresenceService.getCaptureState().state !== 'idle'
    ) {
      appState.mainWindow.minimize();
      return;
    }
    appState.mainWindow.hide();
    return;
  }
  showMainWindow();
}

// ============================================================================
// Python runtime service (owns the shared activeProcesses tracking array)
// ============================================================================
const pythonRuntime = createPythonRuntime({ app, spawn, path, fs, dirname: __dirname });
const {
  pythonConfig,
  buildPythonProcessArgs,
  spawnTrackedPython,
  spawnParakeetPython,
} = pythonRuntime;

const summaryProcessSlot = createSummaryProcessSlot({
  checkWindowsJob: (jobName) => new Promise((resolve) => {
    const probe = spawnTrackedPython(getBackendModuleArgs('summary_process_tree', ['check', jobName]), {
      windowsHide: true,
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      probe.kill();
      resolve(false);
    }, 2000);
    probe.once('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
    probe.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  }),
});


async function getSummaryDeviceMemory({ live = false, fresh = false } = {}) {
  if (fresh) {
    // A shared probe may have sampled VRAM before the model process exited.
    if (appState.summaryDeviceMemoryProbe) await appState.summaryDeviceMemoryProbe;
    if (isQuitCommitted()) return null;
  }
  const systemTotalBytes = os.totalmem();
  // Free memory is a transient, conservative reading (it may exclude reclaimable cache).
  const systemAvailableBytes = live ? os.freemem() : null;
  const withSystemMemory = async (snapshot) => {
    let gpuCompatibility = null;
    if (snapshot) {
      appState.summaryWindowsGpuCompatibility = null;
      gpuCompatibility = 'unknown';
    } else if (process.platform === 'win32') {
      if (live) {
        try {
          const gpuInfo = await app.getGPUInfo('basic');
          appState.summaryWindowsGpuCompatibility = classifyWindowsGpuAdapters(gpuInfo?.gpuDevice);
        } catch { /* An unavailable probe is not evidence of incompatible hardware. */ }
      }
      gpuCompatibility = appState.summaryWindowsGpuCompatibility;
    }
    return { ...(snapshot || {}), systemTotalBytes, systemAvailableBytes, gpuCompatibility };
  };
  if (process.platform === 'darwin') {
    return withSystemMemory({ totalBytes: systemTotalBytes, availableBytes: null });
  }
  if (!live && !fresh && Date.now() - appState.summaryDeviceMemoryReadAt < 30000) {
    const snapshot = appState.summaryDeviceMemorySnapshot;
    return withSystemMemory(snapshot && { ...snapshot, availableBytes: null });
  }
  if (!appState.summaryDeviceMemoryProbe) {
    const candidates = process.platform === 'win32'
      ? [
        process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32', 'nvidia-smi.exe'),
        process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'),
      ]
      : ['/usr/bin/nvidia-smi', '/usr/local/bin/nvidia-smi', '/opt/cuda/bin/nvidia-smi'];
    const executable = candidates.find((candidate) => candidate && fs.existsSync(candidate))
      || (process.platform === 'win32' ? 'nvidia-smi.exe' : (process.platform === 'linux' ? 'nvidia-smi' : null));
    if (!executable) {
      appState.summaryDeviceMemorySnapshot = null;
      appState.summaryDeviceMemoryReadAt = Date.now();
      return withSystemMemory(null);
    }
    appState.summaryDeviceMemoryProbe = new Promise((resolve) => {
      execFile(executable, ['--query-gpu=index,uuid,memory.total,memory.free', '--format=csv,noheader,nounits'], {
        timeout: 10000, windowsHide: true,
      }, (error, stdout) => {
        appState.summaryDeviceMemorySnapshot = error ? null : parseNvidiaMemory(stdout, process.env.CUDA_VISIBLE_DEVICES);
        appState.summaryDeviceMemoryReadAt = appState.summaryDeviceMemorySnapshot ? Date.now() : 0;
        resolve(appState.summaryDeviceMemorySnapshot);
      });
    }).finally(() => { appState.summaryDeviceMemoryProbe = null; });
  }
  const snapshot = await appState.summaryDeviceMemoryProbe;
  return withSystemMemory(live || !snapshot ? snapshot : { ...snapshot, availableBytes: null });
}

function spawnSummaryPython(args, options) {
  return summaryProcessSlot.spawnModel((jobName) => spawnTrackedPython(
    jobName ? getBackendModuleArgs('summary_process_tree', ['python', jobName, ...args]) : args,
    options,
  ));
}

function spawnSummaryServer(executable, args, options) {
  return summaryProcessSlot.spawnModel((jobName) => {
    const stdio = ['ignore', 'pipe', 'pipe'];
    if (jobName) {
      return spawnTrackedPython(getBackendModuleArgs('summary_process_tree', ['server', jobName, executable, ...args]), {
        ...options, windowsHide: true, stdio,
      });
    }
    const child = spawn(executable, args, { ...options, detached: true, stdio });
    child.avanevisProcessGroup = true;
    return child;
  });
}

async function releaseSummaryModel(reason) {
  if (appState.historyQaService) {
    await appState.historyQaService.ensureUnloadedForCompetingWork(reason);
  }
  await summaryProcessSlot.ensureExited();
}

// ============================================================================
// AI compute queue (no IPC — consumed by transcription/summary/ai-addon)
// ============================================================================
const aiComputeQueue = createAiComputeQueue({
  createAiAddonCancelError: createAiAddonCancelErrorStandalone,
  runWallClockComputeAction,
});
const {
  aiComputeActionQueue,
  enqueueAiComputeAction,
  createAbortableComputeAction,
  waitForAiComputeQueueIdle,
} = aiComputeQueue;
// GPU package mutation touches CUDA/loaded model state but deliberately stays
// outside the compute queue. GPU-exclusive compute also passes through this
// resource queue so runtime install/removal cannot race a loaded model.
const gpuResourceActionQueue = createAsyncActionQueue();
const enqueueGpuResourceActionWithUnload = (action) => (
  gpuResourceActionQueue.enqueue(async () => {
    await releaseSummaryModel('gpu_resource_action');
    return action();
  })
);
const enqueueGpuExclusiveComputeAction = (action) => (
  enqueueAiComputeAction(() => gpuResourceActionQueue.enqueue(async () => {
    await releaseSummaryModel('competing_compute');
    return action();
  }))
);
// Summaries share the resident llama-server slot with Chat when model/artifact/
// runtime match, and release/confirm exit internally on model switch or CLI fallback (M1).
const enqueueSummaryCompatibleComputeAction = (action) => (
  enqueueAiComputeAction(() => gpuResourceActionQueue.enqueue(action))
);
const createGpuExclusiveAbortableComputeAction = ({ cancelSignal, cancelMessage, onWaiting, action }) => (
  waitForAiComputeQueueIdle({ cancelSignal, cancelMessage, onWaiting })
    .then(() => {
      if (cancelSignal && cancelSignal.aborted) {
        throw createAiAddonCancelErrorStandalone(cancelMessage);
      }
      return enqueueGpuExclusiveComputeAction(action);
    })
);
const enqueueGpuExclusiveRemovalAction = (action) => {
  if (appState.quitCommitted) {
    const error = new Error('Cannot remove local AI files while the app is quitting.');
    error.code = 'QUIT_IN_PROGRESS';
    throw error;
  }
  if (aiComputeActionQueue.hasPendingWork() || gpuResourceActionQueue.hasPendingWork()) {
    const error = new Error('Wait for local AI work to finish before removing local AI files.');
    error.code = 'AI_ADDON_REMOVE_COMPUTE_BUSY';
    throw error;
  }
  // Reserve the resource queue synchronously. New compute/preload/runtime work
  // queues behind this deletion instead of racing files that are being removed.
  return gpuResourceActionQueue.enqueue(async () => {
    if (appState.quitCommitted) {
      const error = new Error('Cannot remove local AI files while the app is quitting.');
      error.code = 'QUIT_IN_PROGRESS';
      throw error;
    }
    await releaseSummaryModel('addon_removal');
    return action();
  });
};

function getSafeStorage() {
  // On macOS, Electron safeStorage can prompt Keychain access. Keep this lazy
  // so passive startup/status checks never touch Keychain.
  return require('electron').safeStorage;
}

function firstExistingPath(paths) {
  return paths.find((candidate) => fs.existsSync(candidate)) || null;
}

function getWindowIconPath() {
  if (process.platform === 'win32') {
    return firstExistingPath([
      path.join(process.resourcesPath, 'icon.ico'),
      path.join(__dirname, '../build/icon.ico'),
    ]);
  }

  return firstExistingPath([
    path.join(process.resourcesPath, 'iconTemplate.png'),
    path.join(__dirname, '../build/iconTemplate.png'),
  ]);
}

function sendToRenderer(channel, payload) {
  if (appState.mainWindow && !appState.mainWindow.isDestroyed()) {
    appState.mainWindow.webContents.send(channel, payload);
  }
}

function appendSpawnLogBuffer(buffer, chunk) {
  return appendCappedSpawnLogBuffer(buffer, chunk, SPAWN_LOG_BUFFER_MAX_CHARS);
}

function appendSpawnJsonStdout(buffer, chunk, overflowState) {
  const result = appendSpawnJsonResultBuffer(buffer, chunk, SPAWN_JSON_RESULT_BUFFER_MAX_CHARS);
  if (result.overflowed) {
    overflowState.overflowed = true;
  }
  return result.buffer;
}

function sendRedactedProgress(channel, chunk, redactor) {
  const redacted = redactor.redactChunk(chunk);
  if (redacted) {
    sendToRenderer(channel, redacted);
  }
}

function flushRedactedProgress(channel, redactor) {
  const flushed = redactor.flush();
  if (flushed) {
    sendToRenderer(channel, flushed);
  }
}

function collectPythonProcessOutput(python, { jsonResult = false } = {}) {
  let stdout = '';
  let stderr = '';
  const stdoutOverflow = { overflowed: false };

  python.stdout.on('data', (data) => {
    stdout = jsonResult
      ? appendSpawnJsonStdout(stdout, data, stdoutOverflow)
      : appendSpawnLogBuffer(stdout, data);
  });

  python.stderr.on('data', (data) => {
    stderr = appendSpawnLogBuffer(stderr, data);
  });

  return {
    getStdout: () => stdout,
    getStderr: () => stderr,
    assertStdoutWithinLimit: () => {
      if (stdoutOverflow.overflowed) {
        throw new Error('Process output exceeded the maximum allowed size.');
      }
    },
  };
}

function isDevToolsEnabled() {
  return !app.isPackaged || process.env.AVANEVIS_ENABLE_DEVTOOLS === '1';
}

function assertTrustedRendererSender(event) {
  if (!appState.mainWindow || appState.mainWindow.isDestroyed() || event.sender !== appState.mainWindow.webContents) {
    throw new Error('Untrusted IPC sender.');
  }
}

function hasInFlightAiWork() {
  return (audioImportService && audioImportService.hasActive()) || (appState.aiAddonIpc ? appState.aiAddonIpc.hasInFlightAiAddonSetup() : false)
    || (appState.summaryService ? appState.summaryService.hasActiveSummaryGeneration() : false)
    || (appState.historyQaService ? appState.historyQaService.hasLoadedOrActiveWork() : false)
    || summaryProcessSlot.hasOutstandingProcess()
    || aiComputeActionQueue.hasPendingWork()
    || gpuResourceActionQueue.hasPendingWork()
    || (appState.gpuRuntimeService ? appState.gpuRuntimeService.hasInFlightGpuRuntimeAction() : false);
}

function consumeAllowImmediateQuit() {
  if (!appState.allowImmediateQuit) {
    return false;
  }
  appState.allowImmediateQuit = false;
  return true;
}

function isQuitCommitted() {
  return appState.quitCommitted;
}

function markQuitCommitted() {
  appState.quitCommitted = true;
}

function clearQuitCommitted() {
  appState.quitCommitted = false;
  appState.pendingUpdateInstall = false;
  if (appState.updaterService && typeof appState.updaterService.cancelPendingInstall === 'function') {
    appState.updaterService.cancelPendingInstall();
  }
}

function abortInFlightAiSetup() {
  if (appState.aiAddonIpc) {
    appState.aiAddonIpc.abortInFlightAiSetup();
  }
}

function abortInFlightAiWork() {
  abortInFlightAiSetup();
  if (appState.summaryService) {
    appState.summaryService.abortActiveSummaryForQuit('Summary generation was cancelled because the app is quitting.');
  }
  if (appState.historyQaService) {
    appState.historyQaService.cancelActiveQuestion('Local Q&A was cancelled because the app is quitting.');
  }
}

function getProtectedQuitProcess() {
  if (!appState.summaryService || appState.summaryService.getActiveSummaryPhase() !== 'metadata') {
    return null;
  }
  return appState.summaryService.getActiveSummaryProcess();
}

async function drainAiWorkBeforeQuit() {
  markQuitCommitted();
  if (audioImportService) await audioImportService.drain();
  const busyTranscriptionCount = appState.transcriptionService
    && typeof appState.transcriptionService.getBusyTranscriptionJobCount === 'function'
    ? appState.transcriptionService.getBusyTranscriptionJobCount()
    : 0;
  const quitPendingDetail = busyTranscriptionCount > 0
    ? `${busyTranscriptionCount} recording${busyTranscriptionCount === 1 ? '' : 's'} will finish transcribing next time you open AvaNevis.`
    : null;

  sendToRenderer('app-quit-progress', {
    message: quitPendingDetail
      || 'Stopping local AI work before quit…',
    code: 'QUIT_DRAIN_AI',
    pendingTranscriptionCount: busyTranscriptionCount,
  });

  const metadataPhaseActive = appState.summaryService
    && appState.summaryService.getActiveSummaryPhase() === 'metadata';
  const gpuRuntimeBusy = appState.gpuRuntimeService
    && appState.gpuRuntimeService.hasInFlightGpuRuntimeAction();
  const activeComputeJob = getActiveWallClockComputeJob();
  const skipComputeDrain = shouldSkipQuitComputeDrain(activeComputeJob);

  abortInFlightAiSetup();
  if (appState.summaryService) {
    appState.summaryService.abortActiveSummaryForQuit('Summary generation was cancelled because the app is quitting.');
  }

  if (skipComputeDrain) {
    console.warn(
      `Quit drain terminating non-abortable compute job: ${activeComputeJob?.label || 'unknown'}`,
    );
    sendToRenderer('app-quit-progress', {
      message: quitPendingDetail
        || 'Stopping local transcription before quit. Unfinished recordings stay pending for next launch.',
      code: 'QUIT_DRAIN_SKIP_TRANSCRIPTION',
      pendingTranscriptionCount: busyTranscriptionCount,
    });
    // F4: actually kill — skipping the wait without terminate left hasPendingWork()
    // true and the armed pass re-drained forever.
    await terminateNonAbortableQuitComputeJobs();
  }

  // Metadata writes and GPU pip installs need longer than cancelable compute jobs.
  const drainTimeoutMs = metadataPhaseActive || gpuRuntimeBusy ? 90000 : 30000;
  try {
    const drains = [];
    if (appState.historyQaService) {
      drains.push(appState.historyQaService.abortActiveAndUnloadForQuit());
    }
    if (!skipComputeDrain) {
      drains.push(aiComputeActionQueue.drain());
    }
    if (appState.aiAddonIpc) {
      drains.push(appState.aiAddonIpc.aiAddonActionQueue.drain());
    }
    if (appState.gpuRuntimeService) {
      drains.push(appState.gpuRuntimeService.waitForGpuRuntimeIdle());
    }
    if (storageExportService && typeof storageExportService.waitForCacheMutationIdle === 'function') {
      drains.push(storageExportService.waitForCacheMutationIdle());
    }
    drains.push(gpuResourceActionQueue.drain());
    if (drains.length === 0) {
      return;
    }
    await Promise.race([
      Promise.all(drains).then(() => summaryProcessSlot.ensureExited()),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('Timed out waiting for local AI work to finish.')), drainTimeoutMs);
      }),
    ]);
  } catch (error) {
    console.warn('Quit drain for local AI work did not finish cleanly:', error.message);
    // Only mark repair when we are about to force-kill an in-flight GPU action.
    // (Armed pass falls through to force-quit, which also writes the marker.)
    if (gpuRuntimeBusy && appState.gpuRuntimeService && appState.gpuRuntimeService.hasInFlightGpuRuntimeAction()) {
      appState.gpuRuntimeService.markGpuRepairRecommendedAfterQuitKill(
        'GPU runtime setup was interrupted because the app quit.',
      );
    }
  }
}

function isLocalAiActivityBlockingCleanup() {
  const transcriptionBusy = Boolean(appState.transcriptionService && (
    (typeof appState.transcriptionService.getBusyTranscriptionJobCount === 'function'
      && appState.transcriptionService.getBusyTranscriptionJobCount() > 0)
    || (typeof appState.transcriptionService.hasActiveDownloadsOrSetup === 'function'
      && appState.transcriptionService.hasActiveDownloadsOrSetup())
  ));
  return transcriptionBusy
    || (audioImportService && audioImportService.hasActive())
    || (appState.aiAddonIpc ? appState.aiAddonIpc.hasInFlightAiAddonSetup() : false)
    || (appState.summaryService ? appState.summaryService.hasActiveSummaryGeneration() : false)
    || (appState.historyQaService ? appState.historyQaService.hasLoadedOrActiveWork() : false)
    || summaryProcessSlot.hasOutstandingProcess()
    || aiComputeActionQueue.hasPendingWork()
    || (appState.gpuRuntimeService ? appState.gpuRuntimeService.hasInFlightGpuRuntimeAction() : false);
}

function isRecorderActiveForCleanup() {
  const recorderState = appState.recorderService && typeof appState.recorderService.getQuitInterceptInputs === 'function'
    ? appState.recorderService.getQuitInterceptInputs()
    : null;
  return Boolean(recorderState && (
    recorderState.hasRecordingProcess || recorderState.stopInProgress || recorderState.cancelInProgress
  ));
}

// H-4: remove the orphaned managed Whisper CUDA 12 runtime (userData) and the
// macOS MLX Whisper cache. Runs once per start inside the GPU resource queue,
// so no model process, GPU runtime action or setup can run at the same time,
// and the quit drain waits for it. Faster-whisper folders in the shared
// Hugging Face cache are only listed in Settings > Storage.
function scheduleRetiredWhisperCleanup() {
  if (isQuitCommitted()) return;
  const canContinueCleanup = () => !isQuitCommitted()
    && !isLocalAiActivityBlockingCleanup()
    && !isRecorderActiveForCleanup();
  void gpuResourceActionQueue.enqueue(async () => {
    if (!canContinueCleanup()) {
      console.log('Retired Whisper cleanup skipped: local AI work or recording is active or the app is quitting. It runs again next start.');
      return;
    }
    const { cleanupRetiredWhisperArtifacts } = require('./main-process/retired-whisper-cleanup');
    const report = await cleanupRetiredWhisperArtifacts({
      userDataDir: app.getPath('userData'),
      homeDir: os.homedir(),
      platform: process.platform,
      shouldContinue: canContinueCleanup,
    });
    if (report.removed.length || report.refused.length || report.errors.length || report.stopped) {
      console.log('Retired Whisper cleanup:', JSON.stringify(report));
    }
  }).catch((error) => {
    console.warn('Retired Whisper cleanup failed:', error?.message || error);
  });
}

// H-7: remove leftovers of the retired Linux managed CUDA 12 runtime
// (userData/ai-addons/cuda). The tree itself stays while a legacy CUDA 12
// Summaries & Chat runtime still needs it (until Repair). Same queue and
// guards as the Whisper cleanup above.
function scheduleRetiredLinuxCudaCleanup() {
  if (process.platform !== 'linux' || isQuitCommitted()) return;
  const canContinueCleanup = () => !isQuitCommitted()
    && !isLocalAiActivityBlockingCleanup()
    && !isRecorderActiveForCleanup();
  void gpuResourceActionQueue.enqueue(async () => {
    if (!canContinueCleanup()) {
      console.log('Retired Linux CUDA cleanup skipped: local AI work or recording is active or the app is quitting. It runs again next start.');
      return;
    }
    const { cleanupRetiredLinuxCudaArtifacts } = require('./main-process/retired-linux-cuda-cleanup');
    const report = await cleanupRetiredLinuxCudaArtifacts({
      userDataDir: app.getPath('userData'),
      platform: process.platform,
      shouldContinue: canContinueCleanup,
    });
    if (report.removed.length || report.refused.length || report.errors.length || report.stopped) {
      appState.gpuRuntimeService?.invalidateCachedCudaStatus();
      console.log('Retired Linux CUDA cleanup:', JSON.stringify(report));
    }
  }).catch((error) => {
    console.warn('Retired Linux CUDA cleanup failed:', error?.message || error);
  });
}

// Remove Parakeet staging trees left by a setup that the app quit out of
// (userData/ai-addons/staging/parakeet/<operationId>). Same queue, guards and
// path jail as the two cleanups above; a tree whose operation is still in
// flight in this process is kept.
function scheduleStaleParakeetStagingCleanup() {
  if (isQuitCommitted()) return;
  const canContinueCleanup = () => !isQuitCommitted()
    && !isLocalAiActivityBlockingCleanup()
    && !isRecorderActiveForCleanup();
  void gpuResourceActionQueue.enqueue(async () => {
    if (!canContinueCleanup()) {
      console.log('Parakeet staging cleanup skipped: local AI work or recording is active or the app is quitting. It runs again next start.');
      return;
    }
    const { cleanupParakeetStagingLeftovers } = require('./main-process/parakeet-staging-cleanup');
    const report = await cleanupParakeetStagingLeftovers({
      userDataDir: app.getPath('userData'),
      activeOperationIds: () => (appState.transcriptionService
        && typeof appState.transcriptionService.getActiveDownloadsSnapshot === 'function'
        ? appState.transcriptionService.getActiveDownloadsSnapshot()
        : []),
      platform: process.platform,
      shouldContinue: canContinueCleanup,
    });
    if (report.removed.length || report.refused.length || report.errors.length || report.stopped) {
      console.log('Parakeet staging cleanup:', JSON.stringify(report));
    }
  }).catch((error) => {
    console.warn('Parakeet staging cleanup failed:', error?.message || error);
  });
}

function openTrustedExternalUrl(url) {
  const trustedUrl = resolveExternalUrl(url);
  if (!trustedUrl) {
    return Promise.reject(new Error(`Blocked untrusted external URL: ${url}`));
  }

  return shell.openExternal(trustedUrl);
}

// ============================================================================
// Composition root: register extracted main-process IPC services
// ----------------------------------------------------------------------------
// These register* calls run once at module load (same timing as the inline
// ipcMain.handle registrations they replaced). Handler bodies live in
// src/main/*.js; cross-module helpers are injected via dependency objects.
// Hoisted function-declaration deps (getBackendModuleArgs, getRecordingsDir, etc.)
// are safe to pass here even though they are defined lower in this file.
// ============================================================================
const {
  assertSafeExistingRecordingAudioPath,
  assertSafeExistingSegmentsPath,
  assertSafeExistingTranscriptPath,
  validateAiMetadataPaths,
  summarizeDiarizationError,
  summarizeSummaryValidationError,
} = createRecordingPathGuards({
  app, getRecordingsDir,
});

const {
  resolveAppSpeakrsCliPath,
  buildManagedDiarizationValidationArgs,
  buildSummaryArgs,
} = createManagedProcessArgs({
  app, getBackendModuleArgs, resolvePackagedSpeakrsCliPath,
});

const recordingsMaintenanceGate = createRecordingsMaintenanceGate();
const distributionMode = resolveDistributionMode({
  isPackaged: app.isPackaged,
  platform: process.platform,
  env: process.env,
  processFlags: { windowsStore: process.windowsStore, mas: process.mas },
  resourcesPath: process.resourcesPath,
  fsModule: fs,
});

const historySearchService = createHistorySearchService({
  app,
  path,
  fs,
  pythonConfig,
  spawnTrackedPython,
  getBackendModuleArgs,
  collectPythonProcessOutput,
  assertTrustedRendererSender,
  getRecordingsDir,
  isQuitCommitted,
  terminateProcessBestEffort,
});
historySearchService.registerIpc(ipcMain);

const meetingManagerClient = registerMeetingManagerClient(ipcMain, {
  app,
  path,
  spawnTrackedPython,
  pythonConfig,
  getBackendModuleArgs,
  collectPythonProcessOutput,
  appendSpawnLogBuffer,
  assertTrustedRendererSender,
  sanitizeTranscriptionError,
  getRecordingsDir,
  assertSafeExistingRecordingAudioPath,
  assertSafeExistingTranscriptPath,
  validateAiMetadataPaths,
  terminateProcessBestEffort,
  recordingsMaintenanceGate,
  beforeDeleteMeeting: async (meetingId) => {
    if (appState.transcriptionService && typeof appState.transcriptionService.cancelJobForDelete === 'function') {
      return appState.transcriptionService.cancelJobForDelete(meetingId);
    }
    return { cancelled: false, tombstoned: false };
  },
  afterDeleteMeeting: async (meetingId, prep = null) => {
    if (appState.transcriptionService && typeof appState.transcriptionService.clearMeetingDeleteGuard === 'function') {
      return appState.transcriptionService.clearMeetingDeleteGuard(
        meetingId,
        prep && prep.generation != null ? prep.generation : null,
      );
    }
    return { cleared: false, deferred: false };
  },
  afterUpdateMeeting: async (updatedMeeting) => {
    if (
      appState.transcriptionService
      && typeof appState.transcriptionService.syncMeetingTitleToQueue === 'function'
      && updatedMeeting
      && updatedMeeting.id
    ) {
      return appState.transcriptionService.syncMeetingTitleToQueue(updatedMeeting.id, updatedMeeting.title);
    }
    return { updated: false };
  },
  isRecorderBusy: () => {
    const state = appState.recorderService && appState.recorderService.getQuitInterceptInputs();
    return Boolean(state && (
      state.hasRecordingProcess || state.stopInProgress || state.cancelInProgress
    ));
  },
  onScanSucceeded: () => {
    if (appState.recorderService && typeof appState.recorderService.notifyScanImportSucceeded === 'function') {
      appState.recorderService.notifyScanImportSucceeded();
    }
    // Phase 2: auto-resume durable pending after scan/import (never failed).
    if (appState.transcriptionService && typeof appState.transcriptionService.resumePendingTranscriptions === 'function') {
      void appState.transcriptionService.resumePendingTranscriptions({ reason: 'post-scan' }).catch((error) => {
        console.warn(
          'Auto-resume after scan failed:',
          (error && error.message) || error,
        );
      });
    }
  },
  onMeetingsMutated: () => {
    historySearchService.triggerBackgroundSync();
  },
});
const {
  addMeetingToHistory,
  updateMeetingAiMetadata,
  stageTranscriptionRequest,
  excludeIncompleteTranscription,
  commitTranscriptionAttempt,
  failTranscriptionAttempt,
  isRecordingsScanInProgress,
  scanRecordings,
  listMeetings,
  getMeeting,
} = meetingManagerClient;

const deviceIpc = registerDeviceIpc(ipcMain, {
  app,
  path,
  fs,
  spawn,
  spawnTrackedPython,
  pythonConfig,
  getBackendModuleArgs,
  appendSpawnLogBuffer,
  runProcessWithTimeout,
  buildMacOSPermissionCheckFailureStatus,
  MACOS_PERMISSION_CHECK_TIMEOUT_MS,
});
const {
  checkDiskSpace,
  validateSelectedDevices,
  checkAudioOutputSupport,
  getMacOSPermissionStatus,
} = deviceIpc;

registerFileExportIpc(ipcMain, {
  app,
  path,
  fs,
  dialog,
  BrowserWindow,
  shell,
  isSafeRecordingsMarkdownPath,
  isSafeRecordingsJsonPath,
  getLegalNoticesPath,
  getMeeting,
  assertTrustedRendererSender,
  dirname: __dirname,
});

// ============================================================================
// Phase 3b: GPU runtime + AI add-on IPC (Pattern C)
// Depends on python-runtime + ai-compute-queue constructed above.
// Transcription/summary/recorder lifecycle handlers stay in this file (Phase 3c).
// ============================================================================

appState.gpuRuntimeService = createGpuRuntimeService({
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
  waitForAiComputeQueueIdle,
  enqueueGpuResourceAction: enqueueGpuResourceActionWithUnload,
  isQuitCommitted,
  onCudaStatusInvalidated: () => {
    appState.transcriptionService?.invalidateParakeetProbeCache?.();
  },
  distributionMode,
  // Linux has no CUDA install since H-7; the surface exists only for a leftover
  // managed CUDA 12 tree (legacy Summaries & Chat runtimes and Uninstall).
  isLinuxCudaProfileEnabled: () => process.platform === 'linux' && process.arch === 'x64'
    && require('./main-process/linux-cuda-runtime-helpers').managedLinuxCudaRuntimeExists(app.getPath('userData'), fs),
});
appState.gpuRuntimeService.registerIpc(ipcMain);
const {
  getCachedCudaStatus,
  resolveCudaStatusForTranscription,
  resolveSummaryCudaStatus,
  getCachedSummaryCudaStatus,
  buildCudaRuntimeEnv,
  getSystemCudaDllDirs,
} = appState.gpuRuntimeService;

appState.aiAddonIpc = createAiAddonIpc({
  app,
  path,
  fs,
  pythonConfig,
  spawnTrackedPython,
  spawnSummaryPython,
  ensureSummaryProcessExited: summaryProcessSlot.ensureExited,
  appendSpawnLogBuffer,
  sendToRenderer,
  getSafeStorage,
  assertTrustedRendererSender,
  buildCudaRuntimeEnv,
  createAbortableComputeAction: createGpuExclusiveAbortableComputeAction,
  terminateProcessBestEffort,
  buildManagedDiarizationValidationArgs,
  resolveSpeakrsCliPath: resolveAppSpeakrsCliPath,
  getCachedCudaStatus,
  resolveCudaStatusForTranscription,
  resolveSummaryCudaStatus,
  getCachedSummaryCudaStatus,
  getSummaryDeviceMemory,
  getResidentSummaryModelState: () => appState.historyQaService?.getModelState(),
  releaseSummaryModel,
  runExclusiveSummaryMutation: enqueueGpuResourceActionWithUnload,
  buildSummaryArgs,
  summarizeDiarizationError,
  summarizeSummaryValidationError,
  hasPendingAiComputeWork: () => aiComputeActionQueue.hasPendingWork(),
  hasPendingGpuResourceWork: () => gpuResourceActionQueue.hasPendingWork(),
  enqueueGpuResourceAction: gpuResourceActionQueue.enqueue,
  enqueueGpuExclusiveRemovalAction,
  isQuitCommitted,
  distributionMode,
  getSystemCudaDllDirs,
  getExtraActiveDownloadsSnapshots: () => (appState.transcriptionService ? appState.transcriptionService.getActiveDownloadsSnapshot() : []),
});
appState.aiAddonIpc.registerIpc(ipcMain);
const {
  createAiAddonCancelError,
  getAiAddonRuntimeOptions,
} = appState.aiAddonIpc;

// ============================================================================
// Phase 3c: transcription + summary + recorder lifecycle (Pattern C)
// ============================================================================
const capturedTranscriptionBridge = {
  consume() {
    return null;
  },
  consumeAudioOnly() {
    return false;
  },
  isAudioOnly() {
    return false;
  },
};

appState.transcriptionService = createTranscriptionService({
  app,
  path,
  fs,
  os,
  pythonConfig,
  spawnTrackedPython,
  spawnParakeetPython,
  consumeCapturedTranscriptionRequest: (audioPath) => capturedTranscriptionBridge.consume(audioPath),
  consumeCapturedAudioOnly: (audioPath) => capturedTranscriptionBridge.consumeAudioOnly(audioPath),
  isCapturedAudioOnly: (audioPath) => capturedTranscriptionBridge.isAudioOnly(audioPath),
  getBackendModuleArgs,
  enqueueAiComputeAction: enqueueGpuExclusiveComputeAction,
  enqueueGpuResourceAction: enqueueGpuResourceActionWithUnload,
  createAbortableComputeAction: createGpuExclusiveAbortableComputeAction,
  hasPendingAiComputeWork: () => aiComputeActionQueue.hasPendingWork(),
  getCachedCudaStatus,
  resolveSummaryCudaStatus,
  getCachedSummaryCudaStatus,
  buildCudaRuntimeEnv,
  getAiAddonRuntimeOptions,
  collectPythonProcessOutput,
  sendToRenderer,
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
  addMeetingToHistory,
  updateMeetingAiMetadata,
  stageTranscriptionRequest,
  excludeIncompleteTranscription,
  commitTranscriptionAttempt,
  failTranscriptionAttempt,
  listMeetings,
  isQuitCommitted,
  resolveSpeakrsCliPath: resolveAppSpeakrsCliPath,
  distributionMode,
  getSystemCudaStatus: appState.gpuRuntimeService.getSystemCudaStatus,
  getSystemCudaDllDirs,
});
appState.transcriptionService.registerIpc(ipcMain);
const audioImportService = createAudioImportService({
  dialog, getMainWindow: () => appState.mainWindow, getRecordingsDir, ffmpegPath: pythonConfig.ffmpegPath,
  finalizeRecordingTranscription: appState.transcriptionService.finalizeRecordingTranscription,
  validateImportSelection: appState.transcriptionService.validateImportSelection,
  assertTrustedRendererSender, sendToRenderer, isQuitCommitted,
});
audioImportService.registerIpc(ipcMain);
const {
  cleanupGuidedTranscriptTempFiles,
  cleanupParakeetDecodeTempDirs,
  cleanupQwen3AsrTempDirs,
} = appState.transcriptionService;

appState.summaryService = createSummaryService({
  app,
  path,
  fs,
  pythonConfig,
  spawnTrackedPython,
  spawnSummaryPython,
  ensureSummaryProcessExited: summaryProcessSlot.ensureExited,
  releaseSummaryModel,
  getSummaryDeviceMemory,
  getBackendModuleArgs,
  enqueueAiComputeAction: enqueueSummaryCompatibleComputeAction,
  createAiAddonCancelError,
  getAiAddonRuntimeOptions,
  buildSummaryRuntimeEnv,
  resolveCudaStatusForTranscription,
  resolveSummaryCudaStatus,
  buildSummaryArgs,
  collectPythonProcessOutput,
  sendToRenderer,
  appendSpawnLogBuffer,
  appendSpawnJsonStdout,
  assertTrustedRendererSender,
  assertSafeExistingTranscriptPath,
  assertSafeExistingSegmentsPath,
  terminateProcessBestEffort,
  summarizeSummaryValidationError,
  isQuitCommitted,
  distributionMode,
  getSystemCudaDllDirs,
  onSummaryCommitted: () => {
    historySearchService.triggerBackgroundSync();
  },
});
appState.summaryService.registerIpc(ipcMain);

const chatThreadStore = createChatThreadStore({
  app,
  path,
  fs,
});

appState.historyQaService = createHistoryQaService({
  app,
  path,
  fs,
  pythonConfig,
  spawnTrackedPython,
  spawnSummaryPython,
  spawnServerProcess: spawnSummaryServer,
  ensureSummaryProcessExited: summaryProcessSlot.ensureExited,
  getOutstandingSummaryProcess: summaryProcessSlot.getOutstandingProcess,
  hasActiveSummaryGeneration: (proc) => appState.summaryService.getActiveSummaryProcess() === proc,
  getSummaryDeviceMemory,
  getBackendModuleArgs,
  collectPythonProcessOutput,
  enqueueAiComputeAction,
  enqueueGpuResourceActionForQa: gpuResourceActionQueue.enqueue,
  hasPendingAiComputeWork: () => aiComputeActionQueue.hasPendingWork(),
  hasInFlightAiAddonSetup: () => Boolean(appState.aiAddonIpc?.hasInFlightAiAddonSetup()),
  getAiAddonRuntimeOptions,
  buildSummaryRuntimeEnv,
  resolveCudaStatusForTranscription,
  resolveSummaryCudaStatus,
  historySearchService,
  chatThreadStore,
  sendToRenderer,
  assertTrustedRendererSender,
  terminateProcessBestEffort,
  isQuitCommitted,
  distributionMode,
  getSystemCudaDllDirs,
});
appState.historyQaService.registerIpc(ipcMain);

appState.recorderService = createRecorderService({
  app,
  path,
  fs,
  dialog,
  powerSaveBlocker,
  pythonConfig,
  spawnTrackedPython,
  sendToRenderer,
  assertTrustedRendererSender,
  getMainWindow: () => appState.mainWindow,
  setIsQuitting: (value) => { appState.isQuitting = value; },
  getAllowImmediateQuit: () => appState.allowImmediateQuit,
  setAllowImmediateQuit: (value) => { appState.allowImmediateQuit = value; },
  getQuitWorkflowPromise: () => appState.quitWorkflowPromise,
  setQuitWorkflowPromise: (value) => { appState.quitWorkflowPromise = value; },
  hasInFlightAiWork,
  drainAiWorkBeforeQuit,
  isQuitCommitted,
  isRecordingsScanInProgress,
  clearQuitCommitted,
  validateSelectedDevices,
  checkDiskSpace,
  checkAudioOutputSupport,
  getMacOSPermissionStatus,
  addMeetingToHistory,
  stageTranscriptionRequest,
  excludeIncompleteTranscription,
  listMeetings,
  formatDurationForTranscript,
  getRecordingsDir,
  signalProcessTree,
  recordingsMaintenanceGate,
  getBackendModuleArgs,
  collectPythonProcessOutput,
  scanRecordings,
  terminateProcessBestEffort,
  getTranscriptionTargetOptions: () => appState.transcriptionService.getNewWorkTargetOptions(),
  onCaptureStateChanged: (state) => {
    if (appState.recordingPresenceService) {
      appState.recordingPresenceService.updateCaptureState(state);
    }
  },
  notifyRecordingSafety: (copy) => {
    if (appState.recordingPresenceService && typeof appState.recordingPresenceService.showSafetyNotification === 'function') {
      appState.recordingPresenceService.showSafetyNotification(copy);
    }
  },
});
capturedTranscriptionBridge.consume = (audioPath) => appState.recorderService.consumeCapturedTranscriptionRequest(audioPath);
capturedTranscriptionBridge.consumeAudioOnly = (audioPath) => appState.recorderService.consumeCapturedAudioOnly(audioPath);
capturedTranscriptionBridge.isAudioOnly = (audioPath) => appState.recorderService.isCapturedAudioOnly(audioPath);
appState.recorderService.registerIpc(ipcMain);

// Presence may be constructed before ready; tray/Dock/taskbar mutations wait for createTray().
appState.recordingPresenceService = createRecordingPresenceService({
  app,
  path,
  Tray,
  Menu,
  Notification,
  nativeImage,
  getMainWindow: () => appState.mainWindow,
  showMainWindow,
  toggleMainWindow,
  quitApp: () => app.quit(),
});

// Lazy updater construction keeps module load free of synchronous codesign/FS
// probes while registering all updater IPC channels synchronously before any
// BrowserWindow loads so renderer invokes never race.
const UPDATER_IPC_CHANNELS = [
  'get-update-state',
  'check-for-updates',
  'download-update',
  'cancel-update-download',
  'install-update-now',
  'set-auto-download-updates',
  'open-update-release-page',
];

function resolveMacAppBundlePathForSigning() {
  if (typeof process.resourcesPath === 'string' && process.resourcesPath.trim()) {
    const candidate = path.posix.resolve(process.resourcesPath.trim(), '..', '..');
    if (candidate.endsWith('.app')) {
      return candidate;
    }
  }
  if (typeof process.execPath === 'string' && process.execPath.trim()) {
    const candidate = path.posix.resolve(process.execPath.trim(), '..', '..', '..');
    if (candidate.endsWith('.app')) {
      return candidate;
    }
  }
  return null;
}

function probeMacAppDeveloperIdSignedAsync() {
  if (process.platform !== 'darwin' || !app.isPackaged || distributionMode.isStoreBuild) {
    return Promise.resolve(undefined);
  }
  const appBundlePath = resolveMacAppBundlePathForSigning();
  if (!appBundlePath) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    execFile('/usr/bin/codesign', ['-dv', '--verbose=4', appBundlePath], {
      encoding: 'utf8',
      timeout: 2000,
    }, (error, stdout, stderr) => {
      if (error) {
        resolve(false);
        return;
      }
      const output = `${stdout || ''}\n${stderr || ''}`;
      resolve(/Authority=Developer ID Application:/.test(output) && !/Signature=adhoc/.test(output));
    });
  });
}

function ensureUpdaterService() {
  if (appState.updaterService) {
    return Promise.resolve(appState.updaterService);
  }
  if (!appState.updaterServicePromise) {
    appState.updaterServicePromise = (async () => {
      const macAppDeveloperIdSigned = await probeMacAppDeveloperIdSignedAsync();
      const { createUpdaterService } = require('./main/updater-service');
      const service = createUpdaterService({
        app,
        platform: process.platform,
        env: process.env,
        distributionMode,
        macAppDeveloperIdSigned,
        userDataPath: app.getPath('userData'),
        fs,
        sendToRenderer,
        getQuitInterceptState,
        getRecorderQuitInputs: () => (
          appState.recorderService
            ? appState.recorderService.getQuitInterceptInputs()
            : { hasRecordingProcess: false, recordingStartTime: null, stopInProgress: false }
        ),
        hasActiveAudioImport: () => Boolean(audioImportService && audioImportService.hasActive()),
        hasProtectedSummaryWrite: () => Boolean(appState.summaryService && appState.summaryService.getActiveSummaryPhase() === 'metadata'),
        hasInFlightAiWork,
        drainAiWorkBeforeQuit,
        armUpdateQuit: () => {
          appState.pendingUpdateInstall = true;
          appState.allowImmediateQuit = true;
          appState.isQuitting = true;
          markQuitCommitted();
        },
        disarmUpdateQuit: () => {
          appState.pendingUpdateInstall = false;
          appState.allowImmediateQuit = false;
          appState.isQuitting = false;
          clearQuitCommitted();
          sendToRenderer('app-quit-progress', { code: 'QUIT_CANCELLED' });
        },
      });
      const captured = new Map();
      service.registerIpcHandlers({
        handle(channel, handler) {
          captured.set(channel, handler);
        },
      }, assertTrustedRendererSender);
      appState.updaterIpcHandlers = captured;
      appState.updaterService = service;
      if (appState.updaterDisposed) {
        service.dispose();
      }
      return service;
    })().catch((error) => {
      appState.updaterServicePromise = null;
      throw error;
    });
  }
  return appState.updaterServicePromise;
}

for (const channel of UPDATER_IPC_CHANNELS) {
  ipcMain.handle(channel, async (event, ...args) => {
    await ensureUpdaterService();
    const handler = appState.updaterIpcHandlers && appState.updaterIpcHandlers.get(channel);
    if (typeof handler !== 'function') {
      throw new Error(`Updater handler unavailable for channel: ${channel}`);
    }
    return handler(event, ...args);
  });
}

const storageExportService = createStorageExportService({
  app,
  path,
  fs,
  os,
  dialog,
  BrowserWindow,
  shell,
  sendToRenderer,
  assertTrustedRendererSender,
  isQuitCommitted,
  hasActiveDownloadsOrCompute: () => {
    const recorderState = appState.recorderService && typeof appState.recorderService.getQuitInterceptInputs === 'function'
      ? appState.recorderService.getQuitInterceptInputs()
      : null;
    const isRecorderActive = Boolean(recorderState && (
      recorderState.hasRecordingProcess || recorderState.stopInProgress || recorderState.cancelInProgress
    ));
    const hasBusyTranscription = Boolean(
      appState.transcriptionService && (
        (typeof appState.transcriptionService.getBusyTranscriptionJobCount === 'function'
          && appState.transcriptionService.getBusyTranscriptionJobCount() > 0)
        || (typeof appState.transcriptionService.hasActiveDownloadsOrSetup === 'function'
          && appState.transcriptionService.hasActiveDownloadsOrSetup())
      ),
    );
    return isRecorderActive || hasBusyTranscription || hasInFlightAiWork();
  },
});
storageExportService.registerIpcHandlers(ipcMain);

function getBackendModuleArgs(moduleName, extraArgs = []) {
  return buildPythonModuleArgs(moduleName, extraArgs);
}

function resolvePackagedSpeakrsCliPath() {
  return getBundledSpeakrsCliPath({
    platform: process.platform,
    resourcesPath: process.resourcesPath,
  });
}

// Add ffmpeg to PATH so Python scripts can find it
if (!app.isPackaged) {
  // In dev mode, ffmpeg should already be in PATH
} else {
  // In production, add the bundled ffmpeg directory to PATH
  const ffmpegDir = path.dirname(pythonConfig.ffmpegPath);
  const pathSeparator = process.platform === 'win32' ? ';' : ':';
  process.env.PATH = `${ffmpegDir}${pathSeparator}${process.env.PATH}`;
}

// Suppress Python warnings to reduce console noise
process.env.PYTHONWARNINGS = 'ignore::DeprecationWarning,ignore::UserWarning';

console.log('Python Configuration:', {
  ...pythonConfig,
  pythonSource: pythonConfig.pythonSource || 'unknown',
});
console.log('userData path:', app.getPath('userData'));
console.log('Recordings will be saved to:', path.join(app.getPath('userData'), 'recordings'));

// ============================================================================
// Safety Checks and Verification Functions
// ============================================================================

/**
 * Helper to run a process with timeout.
 * Returns a promise that resolves with { stdout, stderr, code } or rejects on timeout/error.
 */
function runProcessWithTimeout(command, args, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let resolved = false;

    const cleanup = () => {
      if (!resolved) {
        resolved = true;
        try { proc.kill(); } catch (e) { /* ignore */ }
      }
    };

    // Set timeout
    const timeout = setTimeout(() => {
      cleanup();
      resolve({ stdout, stderr, code: -1, timedOut: true });
    }, timeoutMs);

    let proc;
    try {
      proc = spawn(command, args);
    } catch (e) {
      clearTimeout(timeout);
      resolve({ stdout: '', stderr: e.message, code: -1, error: e });
      return;
    }

    proc.stdout.on('data', (data) => { stdout = appendSpawnLogBuffer(stdout, data); });
    proc.stderr.on('data', (data) => { stderr = appendSpawnLogBuffer(stderr, data); });

    proc.on('close', (code) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        resolve({ stdout, stderr, code: code ?? 0 });
      }
    });

    proc.on('error', (err) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeout);
        resolve({ stdout, stderr, code: -1, error: err });
      }
    });
  });
}


async function verifyPythonInstallationUncached() {
  try {
    const pythonPath = pythonConfig.pythonExe;

    // Check if file exists (only for packaged app)
    if (app.isPackaged && !fs.existsSync(pythonPath)) {
      return {
        success: false,
        error: `Python runtime not found at: ${pythonPath}`,
        help: 'Please reinstall the application.'
      };
    }

    const result = await runProcessWithTimeout(pythonPath, buildPythonProcessArgs(['--version']), 10000);

    if (result.timedOut) {
      return {
        success: false,
        error: 'Python check timed out',
        help: 'The Python runtime is not responding. Try restarting the application.'
      };
    }

    if (result.error) {
      return {
        success: false,
        error: `Python failed to start: ${result.error.message}`,
        help: 'The Python runtime may be missing or corrupted.'
      };
    }

    if (result.code === 0) {
      const output = `${result.stdout}${result.stderr}`.trim();
      const version = output.replace('Python ', '').trim();
      return { success: true, version, output };
    } else {
      return {
        success: false,
        error: `Python failed to start (exit code ${result.code})`,
        help: 'The Python runtime may be corrupted. Please reinstall the application.'
      };
    }
  } catch (e) {
    // Catch any unexpected errors - fail gracefully
    console.error('Unexpected error in verifyPythonInstallation:', e);
    return {
      success: false,
      error: `Unexpected error: ${e.message}`,
      help: 'An unexpected error occurred during startup checks.'
    };
  }
}

/**
 * Verify Python executable exists and runs correctly, caching and coalescing
 * the version probe so startup verification, GPU checks, and get-system-info
 * share one subprocess per session.
 * GRACEFUL: Always returns, never throws. Failure is non-fatal in dev mode.
 */
function verifyPythonInstallation() {
  if (appState.cachedPythonVersionOutput) {
    const version = appState.cachedPythonVersionOutput.replace('Python ', '').trim();
    return Promise.resolve({ success: true, version, output: appState.cachedPythonVersionOutput });
  }
  if (appState.inFlightPythonVersionCheck) {
    return appState.inFlightPythonVersionCheck;
  }
  const probe = verifyPythonInstallationUncached().then((result) => {
    if (result.success && result.output) {
      appState.cachedPythonVersionOutput = result.output;
    }
    return result;
  }).finally(() => {
    if (appState.inFlightPythonVersionCheck === probe) {
      appState.inFlightPythonVersionCheck = null;
    }
  });
  appState.inFlightPythonVersionCheck = probe;
  return probe;
}

async function getActivePythonVersion() {
  const result = await verifyPythonInstallation();
  if (!result.success || !result.output) {
    throw new Error(result.error || 'Could not determine Python version.');
  }
  return {
    output: result.output,
    parsed: parsePythonVersion(result.output),
  };
}

/**
 * Verify FFmpeg is available for audio compression.
 * Returns object with success status.
 * GRACEFUL: Always returns, never throws. Failure is non-fatal.
 */
async function verifyFFmpegInstallation() {
  try {
    const ffmpegPath = pythonConfig.ffmpegPath;

    // Check if file exists (only for packaged app)
    if (app.isPackaged && !fs.existsSync(ffmpegPath)) {
      return {
        success: false,
        error: `FFmpeg not found at: ${ffmpegPath}`,
        help: 'Audio compression will not work. Please reinstall the application.'
      };
    }

    const result = await runProcessWithTimeout(ffmpegPath, ['-version'], 10000);

    if (result.timedOut || result.error) {
      return {
        success: false,
        error: result.timedOut ? 'FFmpeg check timed out' : `FFmpeg error: ${result.error?.message}`,
        help: 'Audio compression may not work correctly.'
      };
    }

    if (result.code === 0) {
      const versionMatch = result.stdout.match(/ffmpeg version ([^\s]+)/);
      return {
        success: true,
        version: versionMatch ? versionMatch[1] : 'unknown'
      };
    } else {
      return {
        success: false,
        error: 'FFmpeg failed to run',
        help: 'Audio compression may not work correctly.'
      };
    }
  } catch (e) {
    console.error('Unexpected error in verifyFFmpegInstallation:', e);
    return { success: false, error: `Unexpected error: ${e.message}` };
  }
}

const DEFERRED_STARTUP_IDLE_DELAY_MS = 250;
const DEFERRED_STARTUP_FALLBACK_MS = 2500;

/**
 * Fast filesystem pre-check before spawning Python capture_recovery --list.
 * Returns true if any *.capture directory or *.recovery-request.json handoff
 * exists in recordingsDir, or on any unexpected readdir error (fail-open).
 */
async function hasStartupRecoveryCandidates(recordingsDir) {
  try {
    const entries = await fs.promises.readdir(recordingsDir);
    return entries.some((name) => {
      const lower = String(name || '').toLowerCase();
      return lower.endsWith('.capture') || lower.endsWith('.recovery-request.json');
    });
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return false;
    }
    return true;
  }
}

async function runStartupPythonCheck() {
  try {
    const pythonCheck = await verifyPythonInstallation();
    if (pythonCheck.success) {
      console.log(`✓ Python verified: ${pythonCheck.version}`);
      return true;
    }
    console.error(`✗ Python check failed: ${pythonCheck.error}`);
    // Only fatal in packaged app - in dev mode, system Python might work
    if (app.isPackaged) {
      dialog.showErrorBox('Installation Error', `${pythonCheck.error}\n\n${pythonCheck.help}`);
      app.quit();
      return false;
    }
    console.warn('⚠ Continuing in dev mode despite Python check failure');
    return true;
  } catch (e) {
    console.error('Unexpected error during Python startup check:', e);
    return true;
  }
}

async function runDeferredStartupDiagnostics() {
  console.log('=== Running Deferred Startup Safety Checks ===');
  try {
    const [ffmpegResult, diskResult] = await Promise.allSettled([
      verifyFFmpegInstallation(),
      checkDiskSpace(),
    ]);

    if (ffmpegResult.status === 'fulfilled') {
      const ffmpegCheck = ffmpegResult.value;
      if (ffmpegCheck.success) {
        console.log(`✓ FFmpeg verified: ${ffmpegCheck.version}`);
      } else {
        console.warn(`⚠ FFmpeg check failed: ${ffmpegCheck.error}`);
      }
    } else {
      console.warn('⚠ FFmpeg check failed:', ffmpegResult.reason?.message || ffmpegResult.reason);
    }

    if (diskResult.status === 'fulfilled') {
      const diskCheck = diskResult.value;
      if (diskCheck.success) {
        if (diskCheck.availableGB && diskCheck.availableBytes > 0) {
          console.log(`✓ Disk space: ${diskCheck.availableGB} GB available`);
        }
        if (diskCheck.warning) {
          console.warn(`⚠ ${diskCheck.warning}`);
        }
      }
    }
    console.log('=== Startup Checks Complete ===');
  } catch (e) {
    console.error('Unexpected error during startup checks:', e);
    console.warn('⚠ Continuing despite startup check errors');
  }
}

async function checkStartupInterruptedCaptures() {
  if (appState.startupRecoveryCheckStarted || isQuitCommitted()) {
    return;
  }
  appState.startupRecoveryCheckStarted = true;
  if (!appState.recorderService || typeof appState.recorderService.discoverInterruptedCaptures !== 'function') {
    return;
  }
  const hasCandidates = await hasStartupRecoveryCandidates(getRecordingsDir());
  if (!hasCandidates || isQuitCommitted()) {
    return;
  }
  await appState.recorderService.discoverInterruptedCaptures({ unrefTimeout: true }).catch((error) => {
    console.warn('Interrupted capture discovery failed:', error?.message || error);
  });
}

function logStartupDiagnostics() {
  console.log('=== App Path Configuration ===');
  console.log('app.getPath("userData"):', app.getPath('userData'));
  console.log('app.getPath("appData"):', app.getPath('appData'));
  console.log('app.getPath("cache"):', app.getPath('cache'));
  console.log('app.getName():', app.getName());
  console.log('app.isPackaged:', app.isPackaged);
  console.log('process.resourcesPath:', process.resourcesPath);
  if (linuxElectronBootstrap) {
    const secretBackend = linuxElectronBootstrap.getSelectedStorageBackend(getSafeStorage());
    console.log('Linux secret storage backend:', secretBackend);
    console.log(
      'Linux ozone-platform:',
      app.commandLine.getSwitchValue('ozone-platform') || '(unset)',
      'hint:',
      app.commandLine.getSwitchValue('ozone-platform-hint') || '(unset)',
    );
    console.log('Linux environment diagnostics:', JSON.stringify(linuxElectronBootstrap.buildLinuxEnvironmentDiagnostics({
      env: process.env,
      safeStorage: getSafeStorage(),
      commandLine: app.commandLine,
      argv: process.argv,
    })));
  }
  console.log('==============================');
}

function runDeferredStartupTasks() {
  if (appState.deferredStartupTasksStarted || isQuitCommitted()) {
    return;
  }
  appState.deferredStartupTasksStarted = true;

  logStartupDiagnostics();

  void runDeferredStartupDiagnostics();

  void audioImportService.cleanupStaging().catch((error) => {
    console.warn('Could not clean abandoned audio imports:', error?.message || error);
  });
  void cleanupGuidedTranscriptTempFiles().catch((error) => {
    console.warn('Could not clean guided transcript temp files:', error?.message || error);
  });
  void cleanupParakeetDecodeTempDirs().catch((error) => {
    console.warn('Could not clean Parakeet decode temp dirs:', error?.message || error);
  });
  void cleanupQwen3AsrTempDirs().catch((error) => {
    console.warn('Could not clean Qwen3-ASR temp dirs:', error?.message || error);
  });

  // Best-effort cleanup of retired legacy diarization dependencies/token files
  // without blocking startup or touching recordings/transcripts.
  const { cleanupLegacyDiarizationArtifacts } = require('./ai-addon-setup');
  void cleanupLegacyDiarizationArtifacts({ userDataDir: app.getPath('userData') })
    .catch((error) => {
      console.warn('Legacy diarization artifact cleanup failed:', error?.message || error);
    });

  scheduleRetiredWhisperCleanup();
  scheduleRetiredLinuxCudaCleanup();
  scheduleStaleParakeetStagingCleanup();

  // Passive Windows system CUDA 13 + cuDNN 9 detection once on startup in both
  // Direct and Store builds (Decision C1, H-8; never blocks launch).
  if (
    process.platform === 'win32'
    && appState.gpuRuntimeService
    && typeof appState.gpuRuntimeService.getSystemCudaStatus === 'function'
  ) {
    void appState.gpuRuntimeService.getSystemCudaStatus().then((systemCuda) => {
      console.log('Windows system CUDA startup check:', JSON.stringify({
        distributionMode: distributionMode.distributionMode,
        overallStatus: systemCuda.overallStatus,
        driverAvailable: Boolean(systemCuda.driver && systemCuda.driver.available),
        computeCapability: (systemCuda.driver && systemCuda.driver.computeCapability) || null,
        cuda12: systemCuda.cuda12 ? systemCuda.cuda12.version : null,
        cuda13: systemCuda.cuda13 ? systemCuda.cuda13.version : null,
        cudnn9: Boolean(systemCuda.cudnn9 && systemCuda.cudnn9.found),
      }));
    }).catch((error) => {
      console.warn('Windows system CUDA startup check failed:', error?.message || error);
    });
  }

  // Start periodic update checks after app loads (5 second startup delay).
  void ensureUpdaterService().then((service) => {
    if (service && !appState.updaterDisposed && !isQuitCommitted()) {
      service.startPeriodicChecks();
    }
  }).catch((error) => {
    console.warn('Updater initialization failed:', error?.message || error);
  });
}

function scheduleDeferredStartupTasks(win) {
  if (appState.deferredStartupTasksScheduled) {
    return;
  }
  appState.deferredStartupTasksScheduled = true;

  let idleTimer = null;
  const triggerDeferred = () => {
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    void checkStartupInterruptedCaptures();
    if (!idleTimer && !appState.deferredStartupTasksStarted) {
      idleTimer = setTimeout(() => {
        idleTimer = null;
        runDeferredStartupTasks();
      }, DEFERRED_STARTUP_IDLE_DELAY_MS);
      idleTimer.unref?.();
    }
  };

  let fallbackTimer = setTimeout(() => {
    fallbackTimer = null;
    void checkStartupInterruptedCaptures();
    runDeferredStartupTasks();
  }, DEFERRED_STARTUP_FALLBACK_MS);
  fallbackTimer.unref?.();

  if (win && !win.isDestroyed() && win.webContents) {
    win.webContents.once('did-finish-load', triggerDeferred);
  }
}

// Create the system tray via the recording presence service (Gate A menu intentionally replaced).
function createTray() {
  if (!appState.recordingPresenceService) {
    return;
  }
  appState.tray = appState.recordingPresenceService.createTray();
}

// Create the main application window
function createWindow() {
  if (appState.mainWindow && !appState.mainWindow.isDestroyed()) {
    showMainWindow();
    return;
  }

  const windowIcon = getWindowIconPath();
  const rendererEntryPath = path.join(__dirname, 'renderer', 'index.html');
  const rendererEntryUrl = pathToFileURL(rendererEntryPath).toString();

  appState.mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    webPreferences: buildMainWindowWebPreferences({
      preloadPath: path.join(__dirname, 'preload.js'),
    }),
    titleBarStyle: 'default',
    icon: windowIcon || undefined
  });

  appState.mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void openTrustedExternalUrl(url).catch((error) => {
      console.warn(error.message);
    });

    return { action: 'deny' };
  });

  appState.mainWindow.webContents.on('will-navigate', (event, url) => {
    const currentUrl = appState.mainWindow.webContents.getURL();
    if (url === currentUrl || url === rendererEntryUrl) {
      return;
    }

    event.preventDefault();
    void openTrustedExternalUrl(url).catch((error) => {
      console.warn(error.message);
    });
  });

  // Load the HTML file
  appState.mainWindow.loadFile(rendererEntryPath);

  // Open DevTools in development mode
  if (process.argv.includes('--dev')) {
    appState.mainWindow.webContents.openDevTools();
  }

  // Prevent window from closing; recording-aware minimize/hide vs quit.
  appState.mainWindow.on('close', (event) => {
    if (!appState.isQuitting) {
      event.preventDefault();

      const captureState = appState.recordingPresenceService
        ? appState.recordingPresenceService.getCaptureState()
        : { state: 'idle', sessionId: null, startedAt: null };
      const pendingTranscriptionCount = appState.transcriptionService
        && typeof appState.transcriptionService.getBusyTranscriptionJobCount === 'function'
        ? appState.transcriptionService.getBusyTranscriptionJobCount()
        : 0;
      const dialogOptions = buildWindowCloseDialogOptions(captureState, process.platform, {
        pendingTranscriptionCount,
        trayAvailable: appState.recordingPresenceService ? appState.recordingPresenceService.hasTray() : false,
      });
      const { keepRecordingAction, ...messageBoxOptions } = dialogOptions;

      dialog.showMessageBox(appState.mainWindow, messageBoxOptions).then(result => {
        if (result.response === 0) {
          if (keepRecordingAction === 'minimize') {
            appState.mainWindow.minimize();
          } else {
            appState.mainWindow.hide();
          }
        } else if (result.response === 1) {
          app.quit();
        }
        // Cancel does nothing
      });
    }
  });

  appState.mainWindow.on('closed', () => {
    appState.mainWindow = null;
  });

  // Set up application menu once on first window creation
  if (!appState.applicationMenuInitialized) {
    appState.applicationMenuInitialized = true;
    createApplicationMenu();
  }

  // Replacement windows must regain the taskbar overlay / Dock badge for an
  // in-progress capture (presence only reapplies on state transitions otherwise).
  if (appState.recordingPresenceService) {
    appState.recordingPresenceService.refreshPresentation();
  }
}

/**
 * Create application menu with Help > Check for Updates
 */
function createApplicationMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        { role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' }
      ]
    },
    {
      label: 'View',
      submenu: [
        ...(isDevToolsEnabled() ? [
          { role: 'reload' },
          { role: 'forceReload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
        ] : []),
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Help',
      submenu: [
        ...(distributionMode.allowsSelfUpdate ? [
          {
            label: 'Check for Updates...',
            click: () => {
              showMainWindow();
              void ensureUpdaterService().then((service) => {
                if (service && !appState.updaterDisposed) {
                  return service.checkForUpdates({ manual: true });
                }
                return null;
              }).catch((error) => {
                console.warn('Manual update check failed:', error?.message || error);
              });
            }
          },
          { type: 'separator' },
        ] : []),
        {
          label: 'View on GitHub',
          click: () => {
            void openTrustedExternalUrl('https://github.com/AmirArshad/ava-nevis').catch((error) => {
              console.warn(error.message);
            });
          }
        },
        {
          label: 'Report Issue',
          click: () => {
            void openTrustedExternalUrl('https://github.com/AmirArshad/ava-nevis/issues').catch((error) => {
              console.warn(error.message);
            });
          }
        }
      ]
    }
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

function checkMacOSPermissions() {
  console.log('Checking macOS permissions...');

  const proc = spawnTrackedPython(getBackendModuleArgs('check_permissions'), {
    cwd: pythonConfig.backendPath,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';

  proc.stdout.on('data', (data) => {
    stdout = appendSpawnLogBuffer(stdout, data);
  });

  proc.stderr.on('data', (data) => {
    stderr = appendSpawnLogBuffer(stderr, data);
  });

  proc.on('close', (code) => {
    try {
      const result = JSON.parse(stdout);

      // Log permission status
      console.log('Permission check result:', result);

      // If any permission is missing, the app will still work - permissions
      // will be requested when the user first tries to use the feature
      if (!result.all_granted) {
        console.warn('Some permissions are missing - will request on first use');

        if (!result.microphone.granted) {
          console.warn('Microphone permission:', result.microphone.error);
        }

        if (result.screen_recording?.granted === false) {
          console.warn('Screen Recording permission:', result.screen_recording.error);
        } else if (result.screen_recording?.skipped) {
          console.log('Screen Recording proactive check skipped (System Audio Recording probed at capture start)');
        }
      } else {
        console.log('All permissions granted!');
      }
    } catch (error) {
      // If we can't parse the result, it's not critical - permissions
      // will be requested when needed
      console.warn('Could not parse permission check result:', error);
      if (stderr) {
        console.warn('Permission check stderr:', stderr);
      }
    }
  });
  proc.on('error', (error) => {
    console.warn('Permission check unavailable:', error.message);
  });
}

// Initialize app
app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) {
    return;
  }

  // Set cache paths to userData before BrowserWindow creation to avoid permission issues.
  const cacheDir = path.join(app.getPath('userData'), 'Cache');
  app.setPath('cache', cacheDir);

  // Fast fail-closed existence check for packaged Python before opening the window.
  // The slower subprocess verification runs in parallel right after loadFile().
  if (app.isPackaged && !fs.existsSync(pythonConfig.pythonExe)) {
    const missingError = `Python runtime not found at: ${pythonConfig.pythonExe}`;
    console.error(`✗ Python check failed: ${missingError}`);
    dialog.showErrorBox('Installation Error', `${missingError}\n\nPlease reinstall the application.`);
    app.quit();
    return;
  }

  // Critical path: open the window and begin loading index.html immediately.
  createWindow();
  appState.appStartupComplete = true;
  if (appState.revealWindowWhenReady) {
    appState.revealWindowWhenReady = false;
    showMainWindow();
  }

  // Run tray creation, async updater initialization, and Python verification in
  // parallel while Chromium parses and paints the renderer.
  setImmediate(() => {
    if (isQuitCommitted()) {
      return;
    }
    createTray();
    if (appState.recordingPresenceService) {
      appState.recordingPresenceService.refreshPresentation();
    }
    void ensureUpdaterService().catch((error) => {
      console.warn('Updater initialization failed:', error?.message || error);
    });
    void runStartupPythonCheck();
  });

  // Defer non-critical checks, disk cleanups, and periodic update checks off
  // the first-paint / interactive critical path.
  scheduleDeferredStartupTasks(appState.mainWindow);

  // macOS Screen Recording checks can trigger OS prompts, so they run only as
  // part of recording preflight when the user explicitly starts recording.

  app.on('activate', () => {
    showMainWindow();
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

// Don't quit when all windows are closed (allow running in tray)
app.on('window-all-closed', () => {
  // Keep app running in tray even when window is closed
  // User must explicitly quit from tray menu
});

// Clean up on quit
app.on('before-quit', (event) => {
  // One-shot: a prior graceful quit path may arm this for a single pass only.
  const immediateQuitArmed = consumeAllowImmediateQuit();

  const quitState = getQuitInterceptState(
    appState.recorderService
      ? appState.recorderService.getQuitInterceptInputs()
      : { hasRecordingProcess: false, recordingStartTime: null, stopInProgress: false },
  );

  const quitAction = resolveBeforeQuitAction({
    immediateQuitArmed,
    interceptQuit: Boolean(quitState.interceptQuit),
    hasInFlightAiWork: hasInFlightAiWork(),
    pendingUpdateInstall: appState.pendingUpdateInstall,
  });

  // Armed pass: re-check recording only (new recording during drain needs graceful
  // stop). Do NOT re-drain AI — that looped forever when transcription/GPU outlived
  // the drain budget. Fall through to force-kill instead.
  dispatchBeforeQuitAction(quitAction, {
    onInterceptRecording: () => {
      event.preventDefault();
      markQuitCommitted();
      void appState.recorderService.handleQuitDuringRecording(quitState);
    },
    onDrainAi: () => {
      event.preventDefault();
      markQuitCommitted();
      if (!appState.aiQuitDrainPromise) {
        appState.aiQuitDrainPromise = (async () => {
          try {
            await drainAiWorkBeforeQuit();
          } finally {
            appState.aiQuitDrainPromise = null;
            appState.allowImmediateQuit = true;
            app.quit();
          }
        })();
      }
    },
    onForceQuit: () => {
      appState.isQuitting = true;
      markQuitCommitted();
      abortInFlightAiWork();
      // Best-effort, synchronous: never delays quit, removes a partial export ZIP.
      storageExportService.abortActiveExportForQuit();

      if (appState.recorderService) {
        appState.recorderService.forceKillRecordingOnShutdown();
      }
      if (appState.historyQaService) {
        appState.historyQaService.forceKillOnShutdown();
      }
      const summaryProcess = summaryProcessSlot.getOutstandingProcess();
      if (summaryProcess) {
        try {
          signalProcessTree(summaryProcess, 'SIGKILL');
        } catch (_error) {
          // The process may have exited during quit.
        }
      }

      const protectedProcess = getProtectedQuitProcess();

      // Kill all other spawned Python processes, but spare the summary metadata
      // update-ai child that abortActiveSummaryForQuit deliberately left running.
      for (const proc of collectProcessesToKillOnQuit(
        pythonRuntime.getActiveProcesses(),
        protectedProcess,
      )) {
        try {
          signalProcessTree(proc, 'SIGKILL');
        } catch (e) {
          // Process might already be dead, ignore
        }
      }

      if (appState.gpuRuntimeService && appState.gpuRuntimeService.hasInFlightGpuRuntimeAction()) {
        appState.gpuRuntimeService.markGpuRepairRecommendedAfterQuitKill(
          'GPU runtime setup was interrupted because the app quit.',
        );
      }

      pythonRuntime.drainActiveProcesses();

      appState.updaterDisposed = true;
      if (appState.updaterService) {
        appState.updaterService.dispose();
      }

      // Clean up tray / presence
      if (appState.recordingPresenceService) {
        appState.recordingPresenceService.destroy();
        appState.tray = null;
      } else if (appState.tray) {
        appState.tray.destroy();
        appState.tray = null;
      }
    },
  });
});

app.on('will-quit', () => {
  appState.updaterDisposed = true;
  if (appState.updaterService) {
    appState.updaterService.dispose();
  }
});

// ============================================================================
// IPC Handlers - Communication between UI and Python backend
// ============================================================================

// Device probes (validate-devices, check-disk-space, check-audio-output,
// get-audio-devices, warm-up-audio-system, get-macos-permission-status) are
// registered by registerDeviceIpc above. run-recording-preflight is registered
// by createRecorderService.

// Updater IPC handlers (get-update-state, check-for-updates, download-update,
// cancel-update-download, install-update-now, set-auto-download-updates,
// open-update-release-page) are registered by createUpdaterService above.

function getRecordingsDir() {
  return path.join(app.getPath('userData'), 'recordings');
}

// start-recording / stop-recording are registered by createRecorderService above.

// Transcription / diarization IPC handlers are registered by createTranscriptionService above.

// generate-summary / cancel-summary-generation are registered by createSummaryService above.

// retry-transcription is registered by createTranscriptionService above.

// update-meeting and update-meeting-ai are registered by
// registerMeetingManagerClient above. save-transcript-file,
// save-speaker-segments-file, and save-transcript-as are registered by
// registerFileExportIpc above.

/**
 * Get platform information (for UI platform detection)
 */
ipcMain.handle('get-platform', async () => {
  return process.platform;
});

ipcMain.handle('get-arch', async () => {
  return process.arch;
});

ipcMain.handle('get-distribution-mode', async (event) => {
  assertTrustedRendererSender(event);
  return distributionMode;
});

/**
 * Open system settings (macOS only)
 * @param {string} type - 'microphone' or 'screen'
 */
ipcMain.handle('open-system-settings', async (event, type) => {
  if (process.platform === 'darwin') {
    const urls = {
      'privacy': 'x-apple.systempreferences:com.apple.preference.security?Privacy',
      'microphone': 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
      'screen': 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
    };
    await openTrustedExternalUrl(urls[type] || urls.microphone);
    return { success: true };
  }
  return { success: false, error: 'Only supported on macOS' };
});

/**
 * Get system info (versions)
 */
ipcMain.handle('get-system-info', async () => {
  if (appState.cachedPythonVersionOutput) {
    const version = appState.cachedPythonVersionOutput.replace('Python ', '').trim() || 'unavailable';
    return {
      app: app.getVersion(),
      electron: process.versions.electron,
      python: version,
    };
  }
  if (appState.inFlightPythonVersionCheck) {
    const check = await appState.inFlightPythonVersionCheck;
    if (check && check.success && check.version) {
      return {
        app: app.getVersion(),
        electron: process.versions.electron,
        python: check.version,
      };
    }
  }

  return new Promise((resolve) => {
    const python = spawnTrackedPython(['--version']);

    let pythonVersion = '';
    let settled = false;
    const finish = (version) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({
        app: app.getVersion(),
        electron: process.versions.electron,
        python: version,
      });
    };

    python.stdout.on('data', (data) => {
      pythonVersion += data.toString();
    });

    python.stderr.on('data', (data) => {
      pythonVersion += data.toString();
    });

    python.on('close', (code) => {
      const trimmed = pythonVersion.trim();
      if (code === 0 && trimmed) {
        appState.cachedPythonVersionOutput = trimmed;
      }
      finish(trimmed.replace('Python ', '').trim() || 'unavailable');
    });
    python.on('error', (error) => {
      console.warn('Python version unavailable:', error.message);
      finish('unavailable');
    });
  });
});

// open-legal-notices is registered by registerFileExportIpc above.
// check-gpu / check-cuda / install-gpu / ensure-compatible-gpu-runtime /
// uninstall-gpu are registered by createGpuRuntimeService above.
// Updater IPC handlers are registered by createUpdaterService above.

console.log('AvaNevis - Main process started');
