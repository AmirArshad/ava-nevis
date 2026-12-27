'use strict';

/**
 * The Python and FFmpeg checks, and the work that waits until the window has loaded:
 * interrupted-capture discovery, clean-ups and periodic update checks.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const { parsePythonVersion } = require('../main-process-helpers');
const { getOwnAppRepairAdvice } = require('./distribution-mode');

function createStartupDiagnostics(context) {
  const {
    app,
    dialog,
    appState,
    pythonConfig,
    buildPythonProcessArgs,
    buildPythonEnv,
    appendSpawnLogBuffer,
    linuxElectronBootstrap,
    getSafeStorage,
    getRecordingsDir,
    isQuitCommitted,
    distributionMode,
    scheduleRetiredWhisperCleanup,
    scheduleRetiredLinuxCudaCleanup,
    scheduleStaleParakeetStagingCleanup,
    checkDiskSpace,
    audioImportService,
    cleanupGuidedTranscriptTempFiles,
    cleanupParakeetDecodeTempDirs,
    cleanupQwen3AsrTempDirs,
    ensureUpdaterService,
  } = context;

  // ============================================================================
  // Safety Checks and Verification Functions
  // ============================================================================

  /**
   * Helper to run a process with timeout.
   * Returns a promise that resolves with { stdout, stderr, code } or rejects on timeout/error.
   */
  function runProcessWithTimeout(command, args, timeoutMs = 10000, options = {}) {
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
        proc = spawn(command, args, options);
      } catch (e) {
        clearTimeout(timeout);
        resolve({ stdout: '', stderr: e.message, code: -1, error: e });
        return;
      }

      // First: a program that could not start has no streams, and without a listener its error ends in an error window.
      proc.on('error', (err) => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          resolve({ stdout, stderr, code: -1, error: err });
        }
      });

      proc.stdout?.setEncoding?.('utf8');
      proc.stderr?.setEncoding?.('utf8');
      proc.stdout?.on('data', (data) => { stdout = appendSpawnLogBuffer(stdout, data); });
      proc.stderr?.on('data', (data) => { stderr = appendSpawnLogBuffer(stderr, data); });

      proc.on('close', (code) => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          resolve({ stdout, stderr, code: code ?? 0 });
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
          help: getOwnAppRepairAdvice()
        };
      }

      const options = {};
      try {
        options.env = buildPythonEnv();
      } catch (error) {
        console.warn('The Python check runs without the environment of the app:', error);
      }
      const result = await runProcessWithTimeout(pythonPath, buildPythonProcessArgs(['--version']), 10000, options);

      if (result.timedOut) {
        return {
          success: false,
          timedOut: true,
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
          help: `The Python runtime may be corrupted. ${getOwnAppRepairAdvice()}`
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
          help: `Audio compression will not work. ${getOwnAppRepairAdvice()}`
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
      // A virus scanner or a busy disk can make the first start slow. Nothing is wrong with the installation then.
      if (pythonCheck.timedOut) {
        console.warn('⚠ Continuing although the Python check took too long');
        return true;
      }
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
    const { cleanupLegacyDiarizationArtifacts } = require('../ai-addon-setup');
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
          probeError: (systemCuda.driver && systemCuda.driver.probeError) || null,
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

  return {
    runProcessWithTimeout,
    getActivePythonVersion,
    runStartupPythonCheck,
    scheduleDeferredStartupTasks,
  };
}

module.exports = { createStartupDiagnostics };
