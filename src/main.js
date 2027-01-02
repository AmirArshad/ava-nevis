/**
 * Main process for AvaNevis Electron app.
 *
 * This file:
 * - Creates the application window
 * - Manages communication between UI and Python backend
 * - Handles application lifecycle
 */

const { app, BrowserWindow, ipcMain, Tray, Menu, dialog, powerSaveBlocker, shell, Notification, nativeImage, nativeTheme } = require('./main/desktop').getDesktop();
const path = require('path');
const { spawn } = require('child_process');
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
const { getOwnAppRepairAdvice, resolveDistributionMode } = require('./main/distribution-mode');
const { createAppWindow } = require('./main/app-window');
const { takeAppLock, showAlreadyOpenAndExit } = require('./main/app-lock');
const { holdAppImageMount } = require('./main/appimage-mount');
const { addActivatorToShortcut } = require('./main/windows-message-shortcut');
const { createAppState } = require('./main/app-state');
const { createStorageExportService } = require('./main/storage-export-service');
const {
  getBundledSpeakrsCliPath,
  buildSummaryRuntimeEnv,
} = require('./ai-addon/manifest-store');
const { createModelJobs } = require('./main/model-jobs');
const { createPythonRuntime } = require('./main/python-runtime');
const { createSummaryProcessSlot } = require('./main/summary-process-slot');
const { createSummaryDeviceMemory } = require('./main/summary-device-memory');
const { createStartupCleanup } = require('./main/startup-cleanup');
const { createStartupDiagnostics } = require('./main/startup-diagnostics');
const { createLibraryActions } = require('./main/meetings/library-actions');
const { createLibraryChanges } = require('./main/meetings/library-changes');
const { registerMeetingManagerClient } = require('./main/meeting-manager-client');
const { registerDeviceIpc } = require('./main/device-ipc');
const { registerFileExportIpc } = require('./main/file-export-ipc');
const { registerProblemReportIpc } = require('./main/problem-report');
const {
  createAsyncActionQueue,
  createGpuResourceQueue,
  createAiComputeQueue,
} = require('./main/ai-compute-queue');
const { createKeepAwake } = require('./main/keep-awake');
const { createWorkNotices } = require('./main/work-notices');
const { createAppearance } = require('./main/appearance');
const { createSettingsCopy } = require('./main/settings-copy');
const { createGpuRuntimeService } = require('./main/gpu-runtime-service');
const { createUpdaterWiring } = require('./main/updater-wiring');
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
const { createQuitDrain } = require('./main/quit-drain');
const { createRecordingPathGuards } = require('./main/recording-path-guards');
const { createRecordingsMaintenanceGate } = require('./main/recordings-maintenance-gate');
const {
  createRecordingPresenceService,
} = require('./main/recording-presence-service');
const linuxElectronBootstrap = process.platform === 'linux'
  ? require('./main-process/linux-electron-bootstrap')
  : null;
const {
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

// Before the locks, because a refused start ends at once and has helpers too. It touches nothing in userData.
holdAppImageMount();

// Single-instance lock before readiness. Secondary instances exit immediately
// via app.exit (does not return) so they never construct services / tray / window.
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
  return;
}
// Then the lock that a program without Electron knows too. It is taken at once, without waiting for an event. Everything
// below can read, clean or end something in userData, so a refused start returns before it, with no service, no channel
// and no listener for events such as before-quit. Nothing that touches userData may move above this line.
if (!takeAppLock({ userDataPath: app.getPath('userData') })) {
  void showAlreadyOpenAndExit({ app, dialog });
  return;
}
app.on('second-instance', () => {
  showMainWindow();
});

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
// On Windows it changes once, when the app is ready: see the cache path below.
// No need to set a custom path - Electron manages this properly

const appState = createAppState();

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
const modelJobs = createModelJobs({ fs, path, getDir: () => path.join(app.getPath('userData'), 'model-jobs') });
const pythonRuntime = createPythonRuntime({ app, spawn, path, fs, dirname: __dirname, modelJobs });
const {
  pythonConfig,
  buildPythonProcessArgs,
  buildPythonEnv,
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

/** Model processes that outlived the last session of the app. No model starts before they are gone. */
async function endLeftoverModels() {
  await modelJobs.endLeftovers();
  await appState.historyQaService?.endLeftoverServer();
}

function spawnSummaryPython(args, options) {
  return summaryProcessSlot.spawnModel((jobName) => spawnTrackedPython(
    jobName ? getBackendModuleArgs('summary_process_tree', ['python', jobName, ...args]) : args,
    { ...options, modelJob: true },
  ));
}

function spawnSummaryServer(executable, args, options) {
  return summaryProcessSlot.spawnModel((jobName) => {
    const stdio = ['ignore', 'pipe', 'pipe'];
    if (jobName) {
      return spawnTrackedPython(getBackendModuleArgs('summary_process_tree', ['server', jobName, executable, ...args]), {
        ...options, windowsHide: true, stdio, modelJob: true,
      });
    }
    const child = spawn(executable, args, { ...options, detached: true, stdio });
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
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
const keepAwake = createKeepAwake({ powerSaveBlocker, spawn });
const aiComputeQueue = createAiComputeQueue({
  createAiAddonCancelError: createAiAddonCancelErrorStandalone,
  actionQueue: createAsyncActionQueue({ keepAwake }),
});
const { aiComputeActionQueue, enqueueAiComputeAction } = aiComputeQueue;
const {
  gpuResourceActionQueue,
  runBackgroundComputeAction,
  stopBackgroundComputeAction,
  enqueueGpuResourceActionWithUnload,
  enqueueGpuExclusiveComputeAction,
  enqueueSummaryCompatibleComputeAction,
  createGpuExclusiveAbortableComputeAction,
  enqueueGpuExclusiveRemovalAction,
} = createGpuResourceQueue({
  aiComputeQueue,
  releaseSummaryModel,
  isQuitCommitted: () => appState.quitCommitted,
  createAiAddonCancelError: createAiAddonCancelErrorStandalone,
  endLeftoverModels,
  keepAwake,
});

function getSafeStorage() {
  // On macOS, Electron safeStorage can prompt Keychain access. Keep this lazy
  // so passive startup/status checks never touch Keychain.
  return require('./main/desktop').getDesktop().safeStorage;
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

const libraryChanges = createLibraryChanges();

// The import and export services and the library actions are created further down, so their calls are forwarded.
const {
  hasInFlightAiWork,
  hasWorkBeforeQuit,
  consumeAllowImmediateQuit,
  isQuitCommitted,
  markQuitCommitted,
  clearQuitCommitted,
  abortInFlightAiWork,
  getProtectedQuitProcess,
  drainAiWorkBeforeQuit,
} = createQuitDrain({
  appState, summaryProcessSlot, aiComputeActionQueue, gpuResourceActionQueue, sendToRenderer,
  stopBackgroundComputeAction,
  audioImportService: {
    hasActive: () => audioImportService.hasActive(),
    isSaving: () => audioImportService.isSaving(),
    drain: () => audioImportService.drain(),
  },
  storageExportService: {
    hasActiveWork: () => storageExportService.hasActiveWork(),
    stopForQuit: () => storageExportService.stopForQuit(),
  },
  libraryActions: {
    hasActive: () => libraryActions.hasActive(),
    whenSettled: () => libraryActions.whenSettled(),
  },
  libraryChanges,
  onQuitCancelled: () => resumeWaitingTranscriptions('quit-cancelled'),
});

const { getSummaryDeviceMemory } = createSummaryDeviceMemory({
  app, appState, isQuitCommitted,
});

const {
  scheduleRetiredWhisperCleanup,
  scheduleRetiredLinuxCudaCleanup,
  scheduleStaleParakeetStagingCleanup,
  isRecorderActiveForCleanup,
} = createStartupCleanup({
  app, appState, summaryProcessSlot, aiComputeActionQueue, gpuResourceActionQueue, isQuitCommitted,
  audioImportService: { hasActive: () => audioImportService.hasActive() },
});

const recordingsMaintenanceGate = createRecordingsMaintenanceGate();
const libraryActions = createLibraryActions({ recordingsMaintenanceGate, isQuitCommitted });
const distributionMode = resolveDistributionMode({
  isPackaged: app.isPackaged,
  platform: process.platform,
  env: process.env,
  processFlags: { windowsStore: process.windowsStore, mas: process.mas },
  resourcesPath: process.resourcesPath,
  fsModule: fs,
});

// Services that are created further down are forwarded, so they are read when they are called.
const {
  runProcessWithTimeout,
  getActivePythonVersion,
  runStartupPythonCheck,
  scheduleDeferredStartupTasks,
} = createStartupDiagnostics({
  app, dialog, appState, pythonConfig, buildPythonProcessArgs, buildPythonEnv, appendSpawnLogBuffer, linuxElectronBootstrap,
  getSafeStorage, getRecordingsDir, isQuitCommitted, distributionMode, scheduleRetiredWhisperCleanup,
  scheduleRetiredLinuxCudaCleanup, scheduleStaleParakeetStagingCleanup,
  checkDiskSpace: () => checkDiskSpace(),
  audioImportService: { cleanupStaging: () => audioImportService.cleanupStaging() },
  cleanupGuidedTranscriptTempFiles: () => cleanupGuidedTranscriptTempFiles(),
  // A job that outlived the last session still uses its folder.
  cleanupParakeetDecodeTempDirs: () => endLeftoverModels().then(cleanupParakeetDecodeTempDirs),
  cleanupQwen3AsrTempDirs: () => endLeftoverModels().then(cleanupQwen3AsrTempDirs),
  ensureUpdaterService: () => ensureUpdaterService(),
});

const workNotices = createWorkNotices({
  sendToRenderer,
  assertTrustedRendererSender,
  isQuitCommitted,
  isAppInFront: () => BrowserWindow.getAllWindows().some((win) => !win.isDestroyed() && win.isFocused()),
  isBusy: (kind) => ({
    transcript: () => appState.transcriptionService.getBusyTranscriptionJobCount() > 0,
    summary: () => appState.summaryService.hasActiveSummaryGeneration(),
    download: () => appState.aiAddonIpc.hasInFlightAiAddonSetup() || appState.transcriptionService.hasActiveDownloadsOrSetup(),
  })[kind](),
  showNotice: (copy, onClick) => appState.recordingPresenceService.showWorkNotice(copy, onClick),
});
workNotices.registerIpc(ipcMain);

const appearance = createAppearance({
  userDataPath: app.getPath('userData'),
  fs,
  nativeTheme,
  getWindows: () => BrowserWindow.getAllWindows(),
  assertTrustedRendererSender,
});
appearance.registerIpc(ipcMain);
createSettingsCopy({ userDataPath: app.getPath('userData'), fs, assertTrustedRendererSender }).registerIpc(ipcMain);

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
  assertTrustedRendererSender,
  sanitizeTranscriptionError,
  getRecordingsDir,
  assertSafeExistingRecordingAudioPath,
  assertSafeExistingTranscriptPath,
  validateAiMetadataPaths,
  terminateProcessBestEffort,
  recordingsMaintenanceGate,
  libraryActions,
  libraryChanges,
  getRecoveryFailures: () => appState.recorderService?.getRecoveryFailures() ?? {},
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
    // Phase 2: auto-resume durable pending after scan/import, never a recording that History holds as failed.
    // After a lost library the scan only knows the note beside the audio, so one that had failed waits again.
    resumeWaitingTranscriptions('post-scan');
  },
  // One that waited for its transcription when it was deleted waits again, like one that a scan found.
  onRecordingRestored: () => resumeWaitingTranscriptions('post-restore'),
  onMeetingsMutated: () => {
    historySearchService.triggerBackgroundSync();
  },
  sendToRenderer,
});
const {
  addMeetingToHistory,
  updateMeetingAiMetadata,
  stageTranscriptionRequest,
  excludeIncompleteTranscription,
  commitTranscriptionAttempt,
  saveLanguageDoubt,
  failTranscriptionAttempt,
  waitForLibraryCommands,
  isRecordingsScanInProgress,
  scanRecordings,
  listMeetings,
  getMeeting,
  getMeetingMeta,
} = meetingManagerClient;

const deviceIpc = registerDeviceIpc(ipcMain, {
  app,
  path,
  fs,
  spawn,
  spawnTrackedPython,
  pythonConfig,
  assertTrustedRendererSender,
  getBackendModuleArgs,
  appendSpawnLogBuffer,
  runProcessWithTimeout,
  buildMacOSPermissionCheckFailureStatus,
  MACOS_PERMISSION_CHECK_TIMEOUT_MS,
});
const {
  checkDiskSpace,
  getKnownDevices,
  validateSelectedDevices,
  checkAudioOutputSupport,
  getMacOSPermissionStatus,
} = deviceIpc;

registerProblemReportIpc(ipcMain, { app, shell, assertTrustedRendererSender });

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
// The transcription, summary and recorder services are created further down (Phase 3c).
// ============================================================================

appState.gpuRuntimeService = createGpuRuntimeService({
  app,
  path,
  fs,
  pythonConfig,
  spawnTrackedPython,
  getBackendModuleArgs,
  appendSpawnLogBuffer,
  getActivePythonVersion,
  terminateProcessBestEffort,
  assertTrustedRendererSender,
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
  aiAddonActionQueue: createAsyncActionQueue({ keepAwake }),
  reportWork: workNotices.report,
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
  runBackgroundComputeAction,
  stopBackgroundComputeAction,
  mayRunInBackground: () => !isQuitCommitted() && !isRecorderActiveForCleanup()
    && !summaryProcessSlot.hasOutstandingProcess() && !appState.historyQaService?.hasLoadedOrActiveWork(),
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
  trackLibraryChange: libraryChanges.track,
  addMeetingToHistory,
  updateMeetingAiMetadata,
  stageTranscriptionRequest,
  excludeIncompleteTranscription,
  commitTranscriptionAttempt,
  saveLanguageDoubt,
  failTranscriptionAttempt,
  waitForLibraryCommands,
  listMeetings,
  getMeetingMeta,
  isWindowVisible: () => Boolean(appState.mainWindow && !appState.mainWindow.isDestroyed() && appState.mainWindow.isVisible()),
  isQuitCommitted,
  resolveSpeakrsCliPath: resolveAppSpeakrsCliPath,
  distributionMode,
  keepAwake,
  reportWork: workNotices.report,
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
  waitForLibraryCommands,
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
  isTranscriptionWaitingOrRunning: (meetingId) => Boolean(appState.transcriptionService?.getTranscriptionQueueStatePayload()
    .jobs.some((job) => String(job.meetingId) === meetingId && ['queued', 'active'].includes(job.status))),
  reportWork: workNotices.report,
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
  hasInFlightAiWork: hasWorkBeforeQuit,
  drainAiWorkBeforeQuit,
  isQuitCommitted,
  isRecordingsScanInProgress,
  clearQuitCommitted,
  validateSelectedDevices,
  checkDiskSpace,
  getKnownDevices,
  checkAudioOutputSupport,
  getMacOSPermissionStatus,
  addMeetingToHistory,
  finalizeRecordingTranscription: appState.transcriptionService.finalizeRecordingTranscription,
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
    if (state.state !== 'idle') void stopBackgroundComputeAction();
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
  'set-auto-check-updates',
  'open-update-release-page',
];


const { ensureUpdaterService } = createUpdaterWiring({
  app, appState, distributionMode, sendToRenderer, assertTrustedRendererSender, audioImportService,
  hasInFlightAiWork, hasWorkBeforeQuit, drainAiWorkBeforeQuit, markQuitCommitted, clearQuitCommitted, keepAwake,
});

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

// Create the system tray via the recording presence service (Gate A menu intentionally replaced).
function createTray() {
  if (!appState.recordingPresenceService) {
    return;
  }
  appState.tray = appState.recordingPresenceService.createTray();
}


const { createWindow } = createAppWindow({
  app, BrowserWindow, Menu, dialog, appState, distributionMode, showMainWindow, getWindowIconPath,
  isDevToolsEnabled, openTrustedExternalUrl, ensureUpdaterService,
  getWindowGround: appearance.getWindowGround,
  dirname: __dirname,
});

// Initialize app
app.whenReady().then(async () => {
  // Set cache paths to userData before BrowserWindow creation to avoid permission issues.
  // On Windows this also moves `userData`: Electron has one setting for `cache` and the roaming folder there. From here
  // on it is <userData>\Cache\avanevis, and every library on Windows is in it. So never remove, move or change this line
  // (docs/development/contracts/meeting-persistence.md, "Where the library is").
  const cacheDir = path.join(app.getPath('userData'), 'Cache');
  app.setPath('cache', cacheDir);

  // Fast fail-closed existence check for packaged Python before opening the window.
  // The slower subprocess verification runs in parallel right after loadFile().
  if (app.isPackaged && !fs.existsSync(pythonConfig.pythonExe)) {
    const missingError = `Python runtime not found at: ${pythonConfig.pythonExe}`;
    console.error(`✗ Python check failed: ${missingError}`);
    dialog.showErrorBox('Installation Error', `${missingError}\n\n${getOwnAppRepairAdvice()}`);
    app.quit();
    return;
  }

  // Critical path: open the window and begin loading index.html immediately.
  appearance.apply();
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
    addActivatorToShortcut({ shell, activatorClsid: AVANEVIS_TOAST_ACTIVATOR_CLSID, isPackaged: app.isPackaged });
    createTray();
    if (appState.recordingPresenceService) {
      appState.recordingPresenceService.refreshPresentation();
    }
    void ensureUpdaterService().catch((error) => {
      console.warn('Updater initialization failed:', error?.message || error);
    });
    void runStartupPythonCheck();
    void endLeftoverModels().catch((error) => {
      console.warn('Leftover models were not ended:', error?.message || error);
    });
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
    hasInFlightAiWork: hasWorkBeforeQuit(),
    pendingUpdateInstall: appState.pendingUpdateInstall,
  });

  // Armed pass: re-check recording only (new recording during drain needs graceful
  // stop). Do NOT re-drain AI, export or clean-up — that looped forever when transcription/GPU outlived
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

// Device probes (get-audio-devices, warm-up-audio-system) are registered by
// registerDeviceIpc above. run-recording-preflight is registered by
// createRecorderService.

// Updater IPC handlers (get-update-state, check-for-updates, download-update,
// cancel-update-download, install-update-now, set-auto-download-updates,
// open-update-release-page) are registered by createUpdaterService above.

function resumeWaitingTranscriptions(reason) {
  if (appState.transcriptionService && typeof appState.transcriptionService.resumePendingTranscriptions === 'function') {
    void appState.transcriptionService.resumePendingTranscriptions({ reason }).catch((error) => {
      console.warn(`Auto-resume (${reason}) failed:`, (error && error.message) || error);
    });
  }
}

function getRecordingsDir() {
  return path.join(app.getPath('userData'), 'recordings');
}

// start-recording / stop-recording are registered by createRecorderService above.

// Transcription / diarization IPC handlers are registered by createTranscriptionService above.

// generate-summary / cancel-summary-generation are registered by createSummaryService above.

// retry-transcription is registered by createTranscriptionService above.

// update-meeting is registered by registerMeetingManagerClient above.
// save-transcript-as is registered by registerFileExportIpc above.

/**
 * Get platform information (for UI platform detection)
 */
ipcMain.handle('get-platform', async (event) => {
  assertTrustedRendererSender(event);
  return process.platform;
});

ipcMain.handle('get-arch', async (event) => {
  assertTrustedRendererSender(event);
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
  assertTrustedRendererSender(event);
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
 * Get system info: versions, and the languages of the operating system, the preferred one first. The page
 * cannot read those: its own locale is limited to the few languages the installers ship.
 */
ipcMain.handle('get-system-info', async (event) => {
  assertTrustedRendererSender(event);
  const describe = (version) => ({
    app: app.getVersion(),
    electron: process.versions.electron,
    python: version,
    systemLanguages: app.getPreferredSystemLanguages(),
  });
  if (appState.cachedPythonVersionOutput) {
    return describe(appState.cachedPythonVersionOutput.replace('Python ', '').trim() || 'unavailable');
  }
  if (appState.inFlightPythonVersionCheck) {
    const check = await appState.inFlightPythonVersionCheck;
    if (check && check.success && check.version) {
      return describe(check.version);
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
      resolve(describe(version));
    };

    python.on('error', (error) => {
      console.warn('Python version unavailable:', error.message);
      finish('unavailable');
    });

    // A process that could not start has no streams.
    python.stdout?.on('data', (data) => {
      pythonVersion += data.toString();
    });

    python.stderr?.on('data', (data) => {
      pythonVersion += data.toString();
    });

    python.on('close', (code) => {
      const trimmed = pythonVersion.trim();
      if (code === 0 && trimmed) {
        appState.cachedPythonVersionOutput = trimmed;
      }
      finish(trimmed.replace('Python ', '').trim() || 'unavailable');
    });
  });
});

// open-legal-notices is registered by registerFileExportIpc above.
// check-gpu / check-cuda / install-gpu / ensure-compatible-gpu-runtime /
// uninstall-gpu are registered by createGpuRuntimeService above.
// Updater IPC handlers are registered by createUpdaterService above.

console.log('AvaNevis - Main process started');
