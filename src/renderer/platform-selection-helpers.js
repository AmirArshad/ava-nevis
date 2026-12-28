(function initPlatformSelectionHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.platformSelectionHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildPlatformSelectionHelpers() {
  function inferRendererHostFamily(navigatorPlatform) {
    const value = String(navigatorPlatform || '');
    if (value.includes('Mac')) {
      return 'darwin';
    }
    if (value.includes('Win')) {
      return 'win32';
    }
    if (/linux/i.test(value)) {
      return 'linux';
    }
    return 'unknown';
  }

  function getEmptyMicrophoneDeviceGuidance(hostFamily) {
    if (hostFamily === 'darwin') {
      return {
        logMessage: 'No microphone devices found — permission may not be granted',
        openSettings: 'microphone',
        confirmMessage: 'No microphone devices found.\n\n'
          + 'This usually means microphone permission has not been granted.\n\n'
          + 'Open System Settings to grant permission?\n\n'
          + '1. Go to Privacy & Security → Microphone\n'
          + '2. Enable access for AvaNevis\n'
          + '3. Restart AvaNevis',
      };
    }
    return {
      logMessage: 'No microphone devices found',
      openSettings: null,
      confirmMessage: null,
    };
  }

  /** What can be offered after a start that failed for a permission. The words are the start's own. */
  function getRecordingPermissionFailureGuidance(hostFamily) {
    if (hostFamily === 'darwin') {
      return { kind: 'macos-settings', openSettings: 'screen' };
    }
    return { kind: 'alert' };
  }

  function toOpaqueDeviceId(value) {
    if (value == null) {
      return '';
    }
    return String(value);
  }

  const DESKTOP_CAPTURE_OFF_ID = 'none';

  /**
   * True for the synthetic Linux "desktop capture off" selection. A
   * desktop-only recording has no second source, so that selection must be
   * rejected before start rather than failing inside the recorder.
   * Keep in step with `LINUX_DESKTOP_OFF_ID` in main-process device helpers.
   */
  function isDesktopCaptureDisabledSelection(deviceId) {
    return toOpaqueDeviceId(deviceId) === DESKTOP_CAPTURE_OFF_ID;
  }

  function decorateDesktopDevices(loopbacks, hostFamily) {
    const devices = Array.isArray(loopbacks) ? loopbacks.slice() : [];
    if (hostFamily !== 'linux') {
      return devices;
    }
    return [
      {
        id: DESKTOP_CAPTURE_OFF_ID,
        name: 'None (microphone only)',
        // No sample rate: populateSelect omits the "(N Hz)" suffix so the
        // synthetic entry does not read "None (microphone only) (48000 Hz)".
        sample_rate: null,
        channels: 0,
        host_api: 'PulseAudio',
      },
      ...devices,
    ];
  }

  function isUsableDefaultDeviceId(id) {
    if (id === undefined || id === null || id === '') {
      return false;
    }
    // PortAudio / sounddevice error sentinels must not match a real device.
    // macOS ScreenCaptureKit loopback uses id -1, so treating -1 as a default
    // would auto-select System Audio whenever defaults failed to resolve.
    return String(id) !== '-1';
  }

  /** Windows and macOS number the devices by their place in the list. Every other ID stays with its device. */
  function isPlaceInDeviceList(id) {
    return /^\d+$/.test(toOpaqueDeviceId(id));
  }

  /**
   * The ID that a chosen device has in this list, or ''. An ID that is only a place counts when the device there
   * still has the name; otherwise the one device with that name. Two of them are not told apart by a guess, also
   * when the list shows only one of them (`shares_name`).
   * Without a saved name the ID is all there is.
   */
  function findChosenDeviceId({ savedId, savedDevice, devices }) {
    const atId = devices.find((device) => toOpaqueDeviceId(device?.id) === toOpaqueDeviceId(savedId));
    if (!savedDevice?.name || !isPlaceInDeviceList(savedId)) return toOpaqueDeviceId(atId?.id);
    const isSame = (device) => String(device?.name ?? '') === savedDevice.name
      && (!savedDevice.hostApi || String(device?.host_api ?? '') === savedDevice.hostApi);
    if (atId && isSame(atId)) return toOpaqueDeviceId(atId.id);
    const sameName = devices.filter(isSame);
    return sameName.length === 1 && !sameName[0].shares_name ? toOpaqueDeviceId(sameName[0].id) : '';
  }

  /** `savedDevice` is `{ name, hostApi }` of the device that had `savedId` when it was chosen, or nothing. */
  function resolveInitialDeviceSelection({ savedId, savedDevice = null, defaultId, devices }) {
    const list = Array.isArray(devices) ? devices : [];
    const isAvailable = (id) => list.some((device) => toOpaqueDeviceId(device?.id) === toOpaqueDeviceId(id));

    if (savedId !== undefined && savedId !== null) {
      return findChosenDeviceId({ savedId, savedDevice, devices: list });
    }
    if (!isUsableDefaultDeviceId(defaultId)) {
      return '';
    }
    return isAvailable(defaultId) ? String(defaultId) : '';
  }

  /**
   * macOS lists one virtual System Audio source with its own id, so the default
   * output id never matches it. Select it when no choice was saved; otherwise a
   * new profile cannot start a recording that includes desktop audio.
   */
  function resolveInitialDesktopSelection({ savedId, savedDevice = null, defaultId, devices, hostFamily }) {
    if (
      hostFamily === 'darwin'
      && (savedId === undefined || savedId === null)
      && Array.isArray(devices)
      && devices.length === 1
    ) {
      return toOpaqueDeviceId(devices[0]?.id);
    }
    return resolveInitialDeviceSelection({ savedId, savedDevice, defaultId, devices });
  }

  return {
    inferRendererHostFamily,
    getEmptyMicrophoneDeviceGuidance,
    getRecordingPermissionFailureGuidance,
    toOpaqueDeviceId,
    decorateDesktopDevices,
    isDesktopCaptureDisabledSelection,
    isPlaceInDeviceList,
    findChosenDeviceId,
    resolveInitialDeviceSelection,
    resolveInitialDesktopSelection,
  };
}));
