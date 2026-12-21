'use strict';

/**
 * The one object with the lifecycle state of the main process: the window, the quit and
 * update flags, the services and the start-up flags. main.js makes it once and passes it
 * on. Read a service through it at call time, because services are assigned later.
 */
function createAppState() {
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

  return appState;
}

module.exports = { createAppState };
