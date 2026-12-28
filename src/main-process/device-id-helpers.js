'use strict';

const { findChosenDeviceId, isPlaceInDeviceList } = require('../renderer/platform-selection-helpers');

const LINUX_DESKTOP_OFF_ID = 'none';
const MACOS_SYSTEM_AUDIO_LOOPBACK_ID = -1;
// A person never reads a device ID. It goes to the log, where the selection is checked.
const DESKTOP_GONE = 'The selected desktop audio source was not found. It may have been disconnected.';

function toOpaqueDeviceId(value) {
  if (value == null) {
    return '';
  }
  return String(value);
}

function deviceIdsEqual(left, right) {
  if (left === right) {
    return true;
  }
  if (left == null || right == null) {
    return false;
  }
  return String(left) === String(right);
}

function isDesktopCaptureOffId(deviceId) {
  return toOpaqueDeviceId(deviceId) === LINUX_DESKTOP_OFF_ID;
}

function isMacOSSystemAudioLoopbackId(deviceId) {
  return deviceIdsEqual(deviceId, MACOS_SYSTEM_AUDIO_LOOPBACK_ID);
}

function coerceIntegerDeviceId(value) {
  if (Number.isInteger(value)) {
    return value;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isInteger(parsed)) {
      return parsed;
    }
  }
  return null;
}

function findDeviceById(devices, deviceId) {
  if (!Array.isArray(devices)) {
    return null;
  }
  return devices.find((device) => deviceIdsEqual(device?.id, deviceId)) || null;
}

/** `chosen` is `{ name, hostApi }` of the device that had this ID when it was chosen, or nothing. */
function findChosenDevice(devices, savedId, chosen) {
  return findDeviceById(devices, findChosenDeviceId({ savedId, savedDevice: chosen, devices }));
}

/**
 * The names of the chosen devices as an argument for a Python process, which reads the device list again
 * (`backend/audio/device_choice.py`), or null without any. Only an ID that is a place in the list needs one.
 * The JSON is plain ASCII, so that no code page of the system and no character of a name can change the argument.
 */
function buildChosenDevicesArg(devices) {
  const named = Object.entries(devices)
    .filter(([, { id, device }]) => isPlaceInDeviceList(id) && typeof device?.name === 'string' && device.name !== '')
    .map(([source, { device }]) => [source, { name: device.name, hostApi: String(device.hostApi || '') }]);
  if (!named.length) return null;
  return JSON.stringify(Object.fromEntries(named))
    .replace(/[\u007f-\uffff]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function extractDeviceManagerError(stderr) {
  const text = String(stderr || '');
  const match = text.match(/^ERROR:\s*(.+)$/m);
  return match ? match[1].trim() : null;
}

function evaluateSelectedDevices(data, { micId, micDevice: chosenMic, loopbackId, loopbackDevice: chosenLoopback, platform, captureMode }) {
  const errors = [];
  const warnings = [];
  const inputDevices = data?.input_devices || [];
  const loopbackDevices = data?.loopback_devices || [];
  const includeMic = captureMode !== 'desktop-only';
  const includeDesktop = captureMode !== 'mic-only';
  const micDevice = includeMic ? findChosenDevice(inputDevices, micId, chosenMic) : null;

  if (includeMic && !micDevice) {
    errors.push('The selected microphone was not found. It may have been disconnected.');
  }

  let loopbackDevice = null;
  if (!includeDesktop) {
    loopbackDevice = null;
  } else if (isDesktopCaptureOffId(loopbackId) && !includeMic) {
    // desktop-only with desktop capture explicitly switched off has no source
    // at all. Reject it here rather than letting the recorder fail later with
    // an internal capture-manifest error.
    errors.push('Select a desktop audio source for a desktop-only recording.');
  } else if (platform === 'darwin') {
    if (!isMacOSSystemAudioLoopbackId(loopbackId)) {
      warnings.push('Non-standard loopback device selected on macOS.');
    }
    loopbackDevice = isMacOSSystemAudioLoopbackId(loopbackId)
      ? { name: 'System Audio (ScreenCaptureKit)', id: MACOS_SYSTEM_AUDIO_LOOPBACK_ID }
      : findDeviceById(loopbackDevices, loopbackId);
  } else if (platform === 'linux') {
    if (isDesktopCaptureOffId(loopbackId)) {
      loopbackDevice = { name: 'None (microphone only)', id: LINUX_DESKTOP_OFF_ID };
    } else {
      loopbackDevice = findDeviceById(loopbackDevices, loopbackId);
      if (!loopbackDevice) {
        errors.push(DESKTOP_GONE);
      }
    }
  } else {
    loopbackDevice = findChosenDevice(loopbackDevices, loopbackId, chosenLoopback);
    const numericLoopbackId = coerceIntegerDeviceId(loopbackId);
    if (numericLoopbackId != null && numericLoopbackId >= 0 && !loopbackDevice) {
      errors.push(DESKTOP_GONE);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    devices: {
      mic: micDevice || null,
      loopback: loopbackDevice,
    },
  };
}

module.exports = {
  LINUX_DESKTOP_OFF_ID,
  MACOS_SYSTEM_AUDIO_LOOPBACK_ID,
  toOpaqueDeviceId,
  deviceIdsEqual,
  isDesktopCaptureOffId,
  isMacOSSystemAudioLoopbackId,
  coerceIntegerDeviceId,
  findDeviceById,
  buildChosenDevicesArg,
  extractDeviceManagerError,
  evaluateSelectedDevices,
};
