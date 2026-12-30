'use strict';

/**
 * Device + preflight IPC service for the AvaNevis main process.
 *
 * Owns the audio-device, disk-space, audio-output, and macOS-permission probes
 * plus their IPC channels. `run-recording-preflight` is registered by
 * `src/main/recorder/recorder-ipc.js` and calls the exported probe helpers.
 * Handler/helper bodies are moved verbatim; cross-module dependencies are
 * injected via `deps`.
 */

const DISK_WARNING_BYTES = 10 * 1000 * 1000 * 1000;
const DISK_CRITICAL_BYTES = 2 * 1000 * 1000 * 1000;
const DEVICE_MANAGER_TIMEOUT_MS = 10000;
const WARM_UP_DEVICE_CACHE_TTL_MS = 5000;
const AUDIO_OUTPUT_CACHE_TTL_MS = 15000;
/** Nobody waits longer for a volume that does not answer, least of all a start. */
const DISK_CHECK_LIMIT_MS = 2000;
/** A late answer serves the next check, which comes after up to 60 seconds, and some more for its own wait. */
const LATE_DISK_ANSWER_MS = 90 * 1000;
const DISK_SPACE_WARNING_MESSAGE =
  'Less than 10 GB is available. Long recordings may run out of space.';
const DISK_SPACE_CRITICAL_MESSAGE =
  'Less than 2 GB is available. Long recordings may run out of space.';
const LINUX_AUDIO_SESSION_ERROR =
  'Could not reach the Pulse-compatible audio server. Install pipewire-pulse (or PulseAudio), then start or sign back into your user audio session and try again.';

const {
  buildChosenDevicesArg,
  coerceIntegerDeviceId,
  evaluateSelectedDevices,
  extractDeviceManagerError,
} = require('../main-process/device-id-helpers');

/**
 * Pure disk-space classification used by checkDiskSpace and unit tests.
 * @param {number} availableBytes
 * @returns {{ success: true, availableBytes: number, availableGB: string, warning: string|null, level: 'warning'|'critical'|null }}
 */
function buildDiskSpaceResult(availableBytes) {
  const freeBytes = Number(availableBytes);
  let warning = null;
  let level = null;
  if (freeBytes < DISK_CRITICAL_BYTES) {
    warning = DISK_SPACE_CRITICAL_MESSAGE;
    level = 'critical';
  } else if (freeBytes < DISK_WARNING_BYTES) {
    warning = DISK_SPACE_WARNING_MESSAGE;
    level = 'warning';
  }

  return {
    success: true,
    availableBytes: freeBytes,
    // Rounded down: a free amount must not read as more than there is.
    availableGB: (Math.floor(freeBytes / 1e7) / 100).toFixed(2),
    warning,
    level,
  };
}

function buildUnknownDiskSpaceResult() {
  return {
    success: true,
    availableBytes: -1,
    availableGB: null,
    warning: null,
    level: null,
  };
}

/**
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {typeof import('path')} deps.path
 * @param {typeof import('fs')} deps.fs
 * @param {typeof import('child_process').spawn} deps.spawn
 * @param {Function} deps.spawnTrackedPython
 * @param {object} deps.pythonConfig
 * @param {Function} deps.getBackendModuleArgs
 * @param {Function} deps.appendSpawnLogBuffer
 * @param {Function} deps.runProcessWithTimeout
 * @param {Function} deps.buildMacOSPermissionCheckFailureStatus
 * @param {Function} deps.assertTrustedRendererSender
 * @param {number} deps.MACOS_PERMISSION_CHECK_TIMEOUT_MS
 * @param {Function} [deps.statfs] optional injectable `fs.promises.statfs`
 * @param {Function} [deps.logWarn]
 */
function createDeviceIpc(deps) {
  const {
    app,
    path,
    fs,
    spawn,
    spawnTrackedPython,
    pythonConfig,
    getBackendModuleArgs,
    appendSpawnLogBuffer,
    runProcessWithTimeout,
    assertTrustedRendererSender,
    buildMacOSPermissionCheckFailureStatus,
    MACOS_PERMISSION_CHECK_TIMEOUT_MS,
    platform = process.platform,
    logWarn = (...args) => console.warn(...args),
    now = () => Date.now(),
  } = deps;
  const deviceManagerTimeoutMs = Number.isFinite(deps.deviceManagerTimeoutMs) && deps.deviceManagerTimeoutMs > 0
    ? deps.deviceManagerTimeoutMs
    : DEVICE_MANAGER_TIMEOUT_MS;
  const warmUpDeviceCacheTtlMs = Number.isFinite(deps.warmUpDeviceCacheTtlMs) && deps.warmUpDeviceCacheTtlMs >= 0
    ? deps.warmUpDeviceCacheTtlMs
    : WARM_UP_DEVICE_CACHE_TTL_MS;
  const audioOutputCacheTtlMs = Number.isFinite(deps.audioOutputCacheTtlMs) && deps.audioOutputCacheTtlMs >= 0
    ? deps.audioOutputCacheTtlMs
    : AUDIO_OUTPUT_CACHE_TTL_MS;

  // Coalesce concurrent device_manager probes and allow the startup
  // warm-up-audio-system -> get-audio-devices handoff to reuse one Python spawn.
  let deviceEnumerationSeq = 0;
  let lastConsumedDeviceSeq = 0;
  let inFlightDeviceEnumeration = null;
  let warmedDeviceSnapshot = null;
  let newestDeviceList = null;

  let inFlightDiskCheck = null; // { answer, isLate }
  let newestDiskAnswer = null; // { result, at }
  let reportedDiskProblem = null;
  let reportedSlowDisk = false;

  // Short-TTL cache + single-flight coalescing for macOS system_profiler diagnostics.
  let cachedAudioOutput = null;
  let inFlightAudioOutputProbe = null;

  // Single-flight coalescing for concurrent macOS permission checks (never cached across time).
  const inFlightMacOSPermissionProbes = new Map();

  function invalidateCaches() {
    warmedDeviceSnapshot = null;
    cachedAudioOutput = null;
  }

  function runDeviceManagerEnumeration({ bypassInFlight = false } = {}) {
    if (!bypassInFlight && inFlightDeviceEnumeration) {
      return inFlightDeviceEnumeration;
    }

    const seq = ++deviceEnumerationSeq;
    const probe = new Promise((resolve) => {
      let settled = false;
      let output = '';
      let errorOutput = '';
      let python;

      const finish = (result) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        resolve({ seq, ...result });
      };

      const timeout = setTimeout(() => {
        try { python.kill(); } catch (e) { /* ignore */ }
        finish({ ok: false, timedOut: true, errorOutput });
      }, deviceManagerTimeoutMs);

      try {
        python = spawnTrackedPython(getBackendModuleArgs('device_manager'), { cwd: pythonConfig.backendPath });
      } catch (spawnError) {
        finish({ ok: false, spawnError, errorOutput });
        return;
      }

      // A process that could not start has no stdout, and only this event.
      python.on('error', (processError) => {
        finish({ ok: false, processError, errorOutput });
      });

      python.stdout?.on('data', (data) => {
        output = appendSpawnLogBuffer(output, data);
      });

      python.stderr?.on('data', (data) => {
        errorOutput = appendSpawnLogBuffer(errorOutput, data);
      });

      python.on('close', (code) => {
        if (code !== 0) {
          finish({ ok: false, code, errorOutput });
          return;
        }
        try {
          const data = JSON.parse(output);
          newestDeviceList = data;
          finish({ ok: true, data });
        } catch (parseError) {
          finish({ ok: false, parseError, errorOutput });
        }
      });
    }).finally(() => {
      if (inFlightDeviceEnumeration === probe) {
        inFlightDeviceEnumeration = null;
      }
    });

    inFlightDeviceEnumeration = probe;
    return probe;
  }

  function linuxDeviceManagerFailure(errorOutput) {
    const message = extractDeviceManagerError(errorOutput)
      || LINUX_AUDIO_SESSION_ERROR;
    return {
      valid: false,
      warnings: [],
      errors: [message],
    };
  }

  function proceedAnyway(warning) {
    return {
      valid: true,
      warnings: [warning],
      errors: [],
    };
  }

  const statfs = typeof deps.statfs === 'function'
    ? deps.statfs
    : (typeof fs?.promises?.statfs === 'function'
      ? (...args) => fs.promises.statfs(...args)
      : null);

  /** The recording time left asks often. The same problem is written to the log once, until it is over. */
  function reportDiskProblem(...problem) {
    const text = problem.join(' ');
    if (text !== reportedDiskProblem) logWarn(...problem);
    reportedDiskProblem = text;
  }

  function startDiskCheck() {
    const check = { answer: null, isLate: false };
    check.answer = probeDiskSpace().then((result) => {
      inFlightDiskCheck = null;
      newestDiskAnswer = { result, at: now() };
      if (!check.isLate) reportedSlowDisk = false;
      return result;
    });
    return check;
  }

  /** What stands in for an answer that takes too long: the one before it while that is recent, marked with `isLate`. */
  function giveUpWaiting(check) {
    check.isLate = true;
    if (!reportedSlowDisk) logWarn('Disk space probe did not answer in time');
    reportedSlowDisk = true;
    const isRecent = newestDiskAnswer && now() - newestDiskAnswer.at <= LATE_DISK_ANSWER_MS;
    return isRecent ? { ...newestDiskAnswer.result, isLate: true } : buildUnknownDiskSpaceResult();
  }

  /**
   * One request at a time: a volume that hangs must not take every file thread of the app. Nobody
   * waits for it longer than the limit.
   */
  async function checkDiskSpace() {
    inFlightDiskCheck ||= startDiskCheck();
    const check = inFlightDiskCheck;
    let timer;
    try {
      return await Promise.race([
        check.answer,
        new Promise((resolve) => { timer = setTimeout(() => resolve(giveUpWaiting(check)), DISK_CHECK_LIMIT_MS); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function probeDiskSpace() {
    try {
      const recordingsDir = path.join(app.getPath('userData'), 'recordings');

      // Ensure directory exists. This runs again and again while recording, so nothing here may hold up the app.
      if (!await fs.promises.access(recordingsDir).then(() => true, () => false)) {
        try {
          await fs.promises.mkdir(recordingsDir, { recursive: true });
        } catch (e) {
          // Non-fatal - directory will be created later when needed
          reportDiskProblem('Could not create recordings directory:', e.message);
          return buildUnknownDiskSpaceResult();
        }
      }

      if (typeof statfs !== 'function') {
        reportDiskProblem('Disk space probe unavailable: fs.promises.statfs is missing');
        return buildUnknownDiskSpaceResult();
      }

      let stats;
      try {
        stats = await statfs(recordingsDir);
      } catch (probeError) {
        reportDiskProblem('Disk space probe failed:', probeError?.message || probeError);
        return buildUnknownDiskSpaceResult();
      }

      const bavail = Number(stats?.bavail);
      const bsize = Number(stats?.bsize);
      if (!Number.isFinite(bavail) || !Number.isFinite(bsize) || bsize <= 0) {
        reportDiskProblem('Disk space probe returned invalid bavail/bsize; treating space as unknown');
        return buildUnknownDiskSpaceResult();
      }

      reportedDiskProblem = null;
      return buildDiskSpaceResult(bavail * bsize);
    } catch (e) {
      reportDiskProblem('Unexpected error in checkDiskSpace:', e?.message || e);
      return buildUnknownDiskSpaceResult();
    }
  }

  /**
   * Validate audio devices before recording.
   * Checks that selected devices exist and are accessible.
   * GRACEFUL: Returns valid=true with warning if check fails, allowing recording to proceed.
   */
  async function validateSelectedDevices({ micId, micDevice, loopbackId, loopbackDevice, captureMode }) {
    const result = await runDeviceManagerEnumeration();

    if (result.ok) {
      const checked = evaluateSelectedDevices(result.data, {
        micId,
        micDevice,
        loopbackId,
        loopbackDevice,
        platform,
        captureMode,
      });
      if (!checked.valid) console.warn('The selected audio devices failed the check:', { micId, loopbackId, errors: checked.errors });
      return checked;
    }

    if (result.timedOut) {
      console.warn(platform === 'linux'
        ? 'validate-devices timed out'
        : 'validate-devices timed out - allowing recording to proceed');
      return platform === 'linux'
        ? linuxDeviceManagerFailure('ERROR: Device validation timed out')
        : proceedAnyway('Device validation timed out - proceeding anyway');
    }

    if (result.spawnError) {
      console.error('Failed to spawn device_manager module:', result.spawnError);
      return platform === 'linux'
        ? linuxDeviceManagerFailure('ERROR: Could not start device validation')
        : proceedAnyway('Could not validate devices - proceeding anyway');
    }

    if (result.processError) {
      console.error('validate-devices error:', result.processError);
      return platform === 'linux'
        ? linuxDeviceManagerFailure('ERROR: Device validation error')
        : proceedAnyway('Device validation error - proceeding anyway');
    }

    if (result.parseError) {
      console.warn('Failed to parse device list:', result.parseError);
      return platform === 'linux'
        ? linuxDeviceManagerFailure('ERROR: Could not parse device list')
        : proceedAnyway('Could not parse device list - proceeding anyway');
    }

    console.warn('validate-devices failed with code', result.code);
    return platform === 'linux'
      ? linuxDeviceManagerFailure(result.errorOutput)
      : proceedAnyway('Device enumeration failed - proceeding anyway');
  }

  /**
   * Inspect the current macOS audio output device for diagnostics only.
   *
   * ScreenCaptureKit is expected to capture system audio before routing to the
   * active output device, but we still surface the current output target so
   * manual validation can confirm behavior on real hardware.
   */
  function checkAudioOutputSupport() {
    if (platform !== 'darwin') {
      // Windows WASAPI loopback works with all devices
      return { supported: true, warning: null };
    }

    if (cachedAudioOutput && (now() - cachedAudioOutput.cachedAt) < audioOutputCacheTtlMs) {
      return Promise.resolve({ ...cachedAudioOutput.result });
    }
    if (inFlightAudioOutputProbe) {
      return inFlightAudioOutputProbe.then((result) => ({ ...result }));
    }

    const TIMEOUT_MS = 5000; // 5 second timeout

    const probe = new Promise((resolve) => {
      let resolved = false;
      let output = '';

      // Timeout handler
      const timeout = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          try { proc.kill(); } catch (e) { /* ignore */ }
          console.warn('check-audio-output timed out');
          resolve({ supported: true, warning: null }); // Assume OK
        }
      }, TIMEOUT_MS);

      let proc;
      try {
        // Use system_profiler to get audio output info
        proc = spawn('system_profiler', ['SPAudioDataType', '-json']);
        proc.stdout?.setEncoding?.('utf8');
      } catch (e) {
        clearTimeout(timeout);
        console.error('Failed to spawn system_profiler:', e);
        resolve({ supported: true, warning: null }); // Assume OK
        return;
      }

      proc.on('error', (err) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeout);
        console.error('check-audio-output error:', err);
        resolve({ supported: true, warning: null });
      });

      proc.stdout?.on('data', (data) => { output = appendSpawnLogBuffer(output, data); });

      proc.on('close', (code) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeout);

        if (code !== 0) {
          resolve({ supported: true, warning: null }); // Unknown, assume OK
          return;
        }

        try {
          const data = JSON.parse(output);
          const audioData = data.SPAudioDataType || [];

          let deviceName = null;
          let deviceTransport = null;

          for (const section of audioData) {
            const items = section._items || [];
            for (const item of items) {
              // Check for default output device
              if (item.coreaudio_default_audio_output_device === 'spaudio_yes') {
                deviceName = item._name;
                deviceTransport = item.coreaudio_device_transport || null;
              }
            }
          }

          const result = {
            supported: true,
            warning: null,
            deviceName,
            deviceTransport,
          };
          cachedAudioOutput = { result, cachedAt: now() };
          resolve(result);
        } catch (e) {
          resolve({ supported: true, warning: null }); // Parse error, assume OK
        }
      });
    }).finally(() => {
      if (inFlightAudioOutputProbe === probe) {
        inFlightAudioOutputProbe = null;
      }
    });

    inFlightAudioOutputProbe = probe;
    return probe.then((result) => ({ ...result }));
  }

  /**
   * @param {*} micId Selected microphone id (ignored when `skipMicrophoneCheck`).
   * @param {{ skipMicrophoneCheck?: boolean, micDevice?: object }} [options] `micDevice` has the name of the
   *   microphone, whose number can have moved. `skipMicrophoneCheck`
   *   suppresses the microphone open-test entirely so a capture mode that does
   *   not record the microphone can never raise a macOS privacy prompt, while
   *   still collecting desktop-audio backend diagnostics.
   */
  function getMacOSPermissionStatus(micId = null, options = {}) {
    const skipMicrophoneCheck = Boolean(options?.skipMicrophoneCheck);

    if (platform !== 'darwin') {
      return Promise.resolve({
        platform,
        all_granted: true,
        microphone: skipMicrophoneCheck
          ? { granted: null, skipped: true }
          : { granted: true, skipped: false },
        screen_recording: { granted: true },
        system_audio_recording: { granted: null, probed: false },
      });
    }

    const integerMicId = coerceIntegerDeviceId(micId);
    const chosenMicArg = buildChosenDevicesArg({ mic: { id: micId, device: options?.micDevice } });
    const probeKey = skipMicrophoneCheck
      ? 'skip'
      : (integerMicId != null ? `mic:${integerMicId}:${chosenMicArg}` : 'default');
    const existingProbe = inFlightMacOSPermissionProbes.get(probeKey);
    if (existingProbe) {
      return existingProbe;
    }

    const probe = new Promise((resolve) => {
      let settled = false;
      let timeoutHandle = null;
      const extraArgs = ['--skip-screen-recording-check'];
      if (skipMicrophoneCheck) {
        extraArgs.push('--skip-microphone-check');
      } else if (integerMicId != null) {
        extraArgs.unshift('--mic-device-id', String(integerMicId));
        if (chosenMicArg) extraArgs.push('--chosen-devices', chosenMicArg);
      }
      const args = getBackendModuleArgs('check_permissions', extraArgs);

      const proc = spawnTrackedPython(args, {
        cwd: pythonConfig.backendPath,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';

      const settle = (status) => {
        if (settled) {
          return;
        }

        settled = true;
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
        resolve(status);
      };

      timeoutHandle = setTimeout(() => {
        console.warn('macOS permission status check timed out');
        try {
          proc.kill();
        } catch (error) {
          console.warn('Failed to kill timed-out macOS permission check:', error.message);
        }
        settle(buildMacOSPermissionCheckFailureStatus('macOS permission checks timed out before recording.'));
      }, MACOS_PERMISSION_CHECK_TIMEOUT_MS);

      proc.on('error', (error) => {
        if (settled) {
          return;
        }

        console.warn('Permission status check failed:', error.message);
        settle(buildMacOSPermissionCheckFailureStatus('Could not run macOS permission checks before recording.'));
      });

      proc.stdout?.on('data', (data) => {
        stdout = appendSpawnLogBuffer(stdout, data);
      });

      proc.stderr?.on('data', (data) => {
        stderr = appendSpawnLogBuffer(stderr, data);
      });

      proc.on('close', () => {
        if (settled) {
          return;
        }

        try {
          settle(JSON.parse(stdout));
        } catch (error) {
          console.warn('Failed to parse permission status:', error.message);
          if (stderr.trim()) {
            console.warn('Permission status stderr:', stderr.trim());
          }
          settle(buildMacOSPermissionCheckFailureStatus('Could not verify macOS permissions before recording.'));
        }
      });
    }).finally(() => {
      if (inFlightMacOSPermissionProbes.get(probeKey) === probe) {
        inFlightMacOSPermissionProbes.delete(probeKey);
      }
    });

    inFlightMacOSPermissionProbes.set(probeKey, probe);
    return probe;
  }

  function registerIpc(ipcMain) {
    // For the first set-up, which adds up all it wants to download before it starts.
    ipcMain.handle('get-free-disk-space', async (event) => {
      assertTrustedRendererSender(event);
      return checkDiskSpace();
    });

    // The page keeps its settings in localStorage, which Chromium writes some seconds later. Before a model is removed,
    // the choice that no longer needs it must be on the disk. Chromium does not say when it is done, so this waits.
    ipcMain.handle('write-settings-now', async (event) => {
      assertTrustedRendererSender(event);
      event.sender.session.flushStorageData();
      await new Promise((resolve) => { setTimeout(resolve, 500); });
      return { ok: true };
    });

    ipcMain.handle('get-audio-devices', async (event, options) => {
      assertTrustedRendererSender(event);
      const forceRefresh = Boolean(options && options.refresh === true);
      if (forceRefresh) {
        warmedDeviceSnapshot = null;
        cachedAudioOutput = null;
      } else if (
        warmedDeviceSnapshot
        && warmedDeviceSnapshot.seq > lastConsumedDeviceSeq
        && (now() - warmedDeviceSnapshot.cachedAt) < warmUpDeviceCacheTtlMs
      ) {
        const snapshot = warmedDeviceSnapshot;
        warmedDeviceSnapshot = null;
        lastConsumedDeviceSeq = Math.max(lastConsumedDeviceSeq, snapshot.seq);
        return {
          inputs: snapshot.data.input_devices,
          loopbacks: snapshot.data.loopback_devices,
          defaults: snapshot.data.defaults,
        };
      }

      const result = await runDeviceManagerEnumeration({ bypassInFlight: forceRefresh });
      if (result.ok) {
        lastConsumedDeviceSeq = Math.max(lastConsumedDeviceSeq, result.seq);
        if (warmedDeviceSnapshot && warmedDeviceSnapshot.seq <= lastConsumedDeviceSeq) {
          warmedDeviceSnapshot = null;
        }
        return {
          inputs: result.data.input_devices,
          loopbacks: result.data.loopback_devices,
          defaults: result.data.defaults,
        };
      }

      if (result.timedOut) {
        const detail = platform === 'linux'
          ? (extractDeviceManagerError(result.errorOutput)
            || LINUX_AUDIO_SESSION_ERROR)
          : 'Device enumeration timed out';
        throw new Error(detail);
      }

      if (result.spawnError) {
        const detail = platform === 'linux'
          ? LINUX_AUDIO_SESSION_ERROR
          : (result.spawnError?.message || 'Could not start device enumeration');
        throw new Error(detail);
      }

      if (result.processError) {
        throw result.processError;
      }

      if (result.parseError) {
        throw new Error(`Failed to parse device list: ${result.parseError.message}`);
      }

      const detail = platform === 'linux'
        ? (extractDeviceManagerError(result.errorOutput)
          || LINUX_AUDIO_SESSION_ERROR)
        : result.errorOutput;
      throw new Error(`Python process exited with code ${result.code}: ${detail}`);
    });

    /**
     * Warm up audio system (enumerate devices and test streams)
     * This should be called on app startup to initialize audio drivers
     */
    ipcMain.handle('warm-up-audio-system', async (event) => {
      assertTrustedRendererSender(event);
      const result = await runDeviceManagerEnumeration();

      if (result.ok) {
        const inputs = result.data?.input_devices;
        const loopbacks = result.data?.loopback_devices;
        if (Array.isArray(inputs) && Array.isArray(loopbacks)) {
          if (
            result.seq > lastConsumedDeviceSeq
            && (!warmedDeviceSnapshot || result.seq > warmedDeviceSnapshot.seq)
          ) {
            warmedDeviceSnapshot = {
              seq: result.seq,
              data: result.data,
              cachedAt: now(),
            };
          }
          console.log('Audio system warmed up successfully');
          console.log(`  Found ${inputs.length} input devices`);
          console.log(`  Found ${loopbacks.length} loopback devices`);
          return { success: true, deviceCount: inputs.length + loopbacks.length };
        }
        console.log('Audio system enumeration completed (with parsing error)');
        return { success: true, deviceCount: 0 };
      }

      if (result.timedOut) {
        console.log('Audio system warm-up timed out');
      } else if (result.spawnError || result.processError) {
        console.log('Audio system warm-up completed (spawn error)');
      } else if (result.parseError) {
        console.log('Audio system enumeration completed (with parsing error)');
      } else {
        console.log('Audio system warm-up completed (with error)');
      }
      return { success: true, deviceCount: 0 };
    });
  }

  /** The devices of the newest device list, or null before there is one. */
  function getKnownDevices() {
    return newestDeviceList && { mic: newestDeviceList.input_devices, desktop: newestDeviceList.loopback_devices };
  }

  return {
    checkDiskSpace,
    getKnownDevices,
    validateSelectedDevices,
    checkAudioOutputSupport,
    getMacOSPermissionStatus,
    invalidateCaches,
    registerIpc,
  };
}

/**
 * Convenience wiring helper: build the device service and register IPC.
 * Returns the service so `run-recording-preflight` (recorder/recorder-ipc.js) can call
 * the exported probe helpers.
 */
function registerDeviceIpc(ipcMain, deps) {
  const service = createDeviceIpc(deps);
  service.registerIpc(ipcMain);
  return service;
}

module.exports = {
  createDeviceIpc,
  registerDeviceIpc,
  buildDiskSpaceResult,
  buildUnknownDiskSpaceResult,
  evaluateSelectedDevices,
  extractDeviceManagerError,
  DISK_WARNING_BYTES,
  DISK_CRITICAL_BYTES,
  DEVICE_MANAGER_TIMEOUT_MS,
  WARM_UP_DEVICE_CACHE_TTL_MS,
  AUDIO_OUTPUT_CACHE_TTL_MS,
  DISK_SPACE_WARNING_MESSAGE,
  DISK_SPACE_CRITICAL_MESSAGE,
};
