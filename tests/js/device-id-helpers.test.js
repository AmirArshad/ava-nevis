'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  LINUX_DESKTOP_OFF_ID,
  coerceIntegerDeviceId,
  toOpaqueDeviceId,
} = (() => {
  const main = require('../../src/main-process/device-id-helpers');
  const renderer = require('../../src/renderer/platform-selection-helpers');
  return { ...main, ...renderer };
})();

const {
  buildChosenDevicesArg,
  deviceIdsEqual,
  evaluateSelectedDevices,
  extractDeviceManagerError,
  isDesktopCaptureOffId,
} = require('../../src/main-process/device-id-helpers');


test('opaque Pulse IDs round-trip without parseInt coercion', () => {
  assert.equal(toOpaqueDeviceId('pulse-source:alsa_input.usb-mic'), 'pulse-source:alsa_input.usb-mic');
  assert.equal(toOpaqueDeviceId('pulse-monitor:alsa_output.pci-0.monitor'), 'pulse-monitor:alsa_output.pci-0.monitor');
  assert.equal(toOpaqueDeviceId(0), '0');
  assert.equal(toOpaqueDeviceId(-1), '-1');
});

test('deviceIdsEqual treats numeric strings as the same Windows/macOS id', () => {
  assert.equal(deviceIdsEqual(0, '0'), true);
  assert.equal(deviceIdsEqual(-1, '-1'), true);
  assert.equal(deviceIdsEqual('pulse-source:mic', 'pulse-source:mic'), true);
  assert.equal(deviceIdsEqual('pulse-source:mic', 'pulse-monitor:mic'), false);
});

test('coerceIntegerDeviceId only accepts integer-looking values', () => {
  assert.equal(coerceIntegerDeviceId(3), 3);
  assert.equal(coerceIntegerDeviceId('3'), 3);
  assert.equal(coerceIntegerDeviceId('-1'), -1);
  assert.equal(coerceIntegerDeviceId('pulse-source:mic'), null);
  assert.equal(coerceIntegerDeviceId('none'), null);
  assert.equal(coerceIntegerDeviceId('3.5'), null);
});

test('evaluateSelectedDevices accepts Pulse IDs and none on Linux', () => {
  const data = {
    input_devices: [{ id: 'pulse-source:avanevis_mic', name: 'Mic' }],
    loopback_devices: [{ id: 'pulse-monitor:avanevis_desktop.monitor', name: 'Desktop' }],
  };

  const ok = evaluateSelectedDevices(data, {
    micId: 'pulse-source:avanevis_mic',
    loopbackId: 'pulse-monitor:avanevis_desktop.monitor',
    platform: 'linux',
  });
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.errors, []);

  const off = evaluateSelectedDevices(data, {
    micId: 'pulse-source:avanevis_mic',
    loopbackId: LINUX_DESKTOP_OFF_ID,
    platform: 'linux',
  });
  assert.equal(off.valid, true);
  assert.equal(isDesktopCaptureOffId(off.devices.loopback.id), true);

  const missing = evaluateSelectedDevices(data, {
    micId: 'pulse-source:missing',
    loopbackId: 'pulse-monitor:missing',
    platform: 'linux',
  });
  assert.equal(missing.valid, false);
  assert.equal(missing.errors.length, 2);
});

test('a device that is gone is named by its source, never by its ID', () => {
  for (const [platform, micId, loopbackId] of [['win32', '3', '17'], ['linux', 'pulse-source:alsa_input.usb', 'pulse-monitor:alsa_output.usb']]) {
    const { errors } = evaluateSelectedDevices({ input_devices: [], loopback_devices: [] }, { micId, loopbackId, platform });
    assert.deepEqual(errors, [
      'The selected microphone was not found. It may have been disconnected.',
      'The selected desktop audio source was not found. It may have been disconnected.',
    ], platform);
  }
});

test('evaluateSelectedDevices ignores an unrequested microphone for desktop-only capture', () => {
  const result = evaluateSelectedDevices({
    input_devices: [],
    loopback_devices: [{ id: 'pulse-monitor:avanevis_desktop.monitor', name: 'Desktop' }],
  }, {
    micId: 'pulse-source:missing',
    loopbackId: 'pulse-monitor:avanevis_desktop.monitor',
    platform: 'linux',
    captureMode: 'desktop-only',
  });

  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.devices.mic, null);
  assert.equal(result.devices.loopback.name, 'Desktop');
});

test('evaluateSelectedDevices ignores an unrequested desktop source for mic-only capture', () => {
  const result = evaluateSelectedDevices({
    input_devices: [{ id: 'pulse-source:mic', name: 'Mic' }],
    loopback_devices: [],
  }, {
    micId: 'pulse-source:mic',
    loopbackId: 'pulse-monitor:gone',
    platform: 'linux',
    captureMode: 'mic-only',
  });

  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.devices.loopback, null);
  assert.equal(result.devices.mic.name, 'Mic');
});

test('evaluateSelectedDevices rejects desktop capture switched off for desktop-only', () => {
  const result = evaluateSelectedDevices({
    input_devices: [{ id: 'pulse-source:mic', name: 'Mic' }],
    loopback_devices: [{ id: 'pulse-monitor:out.monitor', name: 'Desktop' }],
  }, {
    micId: 'pulse-source:mic',
    loopbackId: 'none',
    platform: 'linux',
    captureMode: 'desktop-only',
  });

  // 'none' is the Linux "desktop capture off" sentinel. desktop-only would have
  // no source at all, so this must fail preflight rather than fail inside the
  // recorder with an internal capture-manifest error.
  assert.equal(result.valid, false);
  assert.deepEqual(result.errors, [
    'Select a desktop audio source for a desktop-only recording.',
  ]);
});

test('evaluateSelectedDevices still accepts desktop capture switched off for the default mode', () => {
  const result = evaluateSelectedDevices({
    input_devices: [{ id: 'pulse-source:mic', name: 'Mic' }],
    loopback_devices: [{ id: 'pulse-monitor:out.monitor', name: 'Desktop' }],
  }, {
    micId: 'pulse-source:mic',
    loopbackId: 'none',
    platform: 'linux',
    captureMode: 'mic-and-desktop',
  });

  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.devices.loopback.id, 'none');
});

test('evaluateSelectedDevices still matches Windows numeric ids sent as strings', () => {
  const data = {
    input_devices: [{ id: 0, name: 'Mic' }],
    loopback_devices: [{ id: 1, name: 'Loopback' }],
  };
  const result = evaluateSelectedDevices(data, {
    micId: '0',
    loopbackId: '1',
    platform: 'win32',
  });
  assert.equal(result.valid, true);
  assert.equal(result.devices.mic.name, 'Mic');
  assert.equal(result.devices.loopback.name, 'Loopback');
});

test('evaluateSelectedDevices keeps macOS ScreenCaptureKit -1 as a string-safe id', () => {
  const data = {
    input_devices: [{ id: 2, name: 'Built-in' }],
    loopback_devices: [],
  };
  const result = evaluateSelectedDevices(data, {
    micId: '2',
    loopbackId: '-1',
    platform: 'darwin',
  });
  assert.equal(result.valid, true);
  assert.equal(result.devices.loopback.id, -1);
  assert.deepEqual(result.warnings, []);
});

test('extractDeviceManagerError reads the Python ERROR: line', () => {
  assert.equal(
    extractDeviceManagerError('noise\nERROR: PulseAudio/PipeWire is not running. Start the session audio service and try again.\n'),
    'PulseAudio/PipeWire is not running. Start the session audio service and try again.',
  );
  assert.equal(extractDeviceManagerError('no structured error'), null);
  assert.equal(
    extractDeviceManagerError('Warning: Could not enumerate Pulse devices: ConnectionRefusedError(/run/user/1000/pulse/native)\n'),
    null,
  );
});


test('the check before a start takes the device with the chosen name, or none', () => {
  const mic = (id, name) => ({ id, name, host_api: 'WASAPI' });
  const chosen = { name: 'USB Mic', hostApi: 'WASAPI' };
  const check = (inputs, { micId = '1', micDevice = chosen } = {}) => {
    const { valid, devices } = evaluateSelectedDevices(
      { input_devices: inputs, loopback_devices: [mic(8, 'TV'), mic(9, 'Speakers')] },
      { micId, micDevice, loopbackId: '8', loopbackDevice: { name: 'Speakers', hostApi: 'WASAPI' }, platform: 'win32', captureMode: 'mic-and-desktop' },
    );
    return [valid, devices.mic?.id, devices.loopback?.id];
  };
  assert.deepEqual(check([mic(0, 'Headset'), mic(1, 'Webcam'), mic(2, 'USB Mic')]), [true, 2, 9]);
  assert.deepEqual(check([mic(1, 'USB Mic'), mic(2, 'USB Mic')]), [true, 1, 9], 'the number still has the name');
  assert.deepEqual(check([mic(0, 'Headset'), mic(1, 'Webcam')]), [false, undefined, 9]);
  assert.deepEqual(check([mic(0, 'USB Mic'), mic(1, 'Webcam'), mic(2, 'USB Mic')]), [false, undefined, 9]);
  assert.deepEqual(check([mic(1, 'Webcam')], { micDevice: null }), [true, 1, 9], 'without a name the number is all there is');
});

test('the names for a Python process are plain ASCII that gives the same names back, and only for a number', () => {
  const name = 'Größe "麦克风" 😀 \\ \u0000\ud800';
  const arg = buildChosenDevicesArg({
    mic: { id: '3', device: { id: '3', name, hostApi: 'MME' } },
    desktop: { id: 'pulse-monitor:3', device: { name: 'Monitor' } },
  });
  assert.match(arg, /^[ -~]+$/);
  assert.deepEqual(JSON.parse(arg), { mic: { name, hostApi: 'MME' } });
  for (const device of [undefined, null, {}, { name: '' }, { name: 3 }]) {
    assert.equal(buildChosenDevicesArg({ mic: { id: '3', device } }), null);
  }
  assert.equal(buildChosenDevicesArg({ desktop: { id: '-1', device: { name: 'System Audio' } } }), null);
});
