'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  inferRendererHostFamily,
  getEmptyMicrophoneDeviceGuidance,
  getRecordingPermissionFailureGuidance,
  decorateDesktopDevices,
  isDesktopCaptureDisabledSelection,
} = require('../../src/renderer/platform-selection-helpers');

test('isDesktopCaptureDisabledSelection matches only the synthetic desktop-off entry', () => {
  assert.equal(isDesktopCaptureDisabledSelection('none'), true);

  // Real device ids, sentinels, and empty selections are not "desktop off".
  for (const value of [
    'pulse-monitor:alsa_output.pci.monitor',
    'pulse-source:alsa_input.usb-mic',
    '',
    '-1',
    -1,
    0,
    null,
    undefined,
    'None',
  ]) {
    assert.equal(isDesktopCaptureDisabledSelection(value), false, String(value));
  }
});

test('the Linux desktop-off option id matches isDesktopCaptureDisabledSelection', () => {
  // The sentinel is defined once; keep the option and the predicate in step.
  const [first] = decorateDesktopDevices(
    [{ id: 'pulse-monitor:out.monitor', name: 'Desktop' }],
    'linux',
  );
  assert.equal(isDesktopCaptureDisabledSelection(first.id), true);

  const windowsDevices = decorateDesktopDevices(
    [{ id: 3, name: 'Loopback' }],
    'win32',
  );
  assert.equal(windowsDevices.length, 1);
  assert.equal(isDesktopCaptureDisabledSelection(windowsDevices[0].id), false);
});

test('inferRendererHostFamily distinguishes Mac, Windows, and Linux navigator platforms', () => {
  assert.equal(inferRendererHostFamily('MacIntel'), 'darwin');
  assert.equal(inferRendererHostFamily('Win32'), 'win32');
  assert.equal(inferRendererHostFamily('Linux x86_64'), 'linux');
  assert.equal(inferRendererHostFamily('Unknown'), 'unknown');
});

test('empty-microphone guidance opens System Settings only on macOS', () => {
  const mac = getEmptyMicrophoneDeviceGuidance('darwin');
  assert.match(mac.logMessage, /permission may not be granted/);
  assert.equal(mac.openSettings, 'microphone');
  assert.match(mac.confirmMessage, /System Settings/);

  const windows = getEmptyMicrophoneDeviceGuidance('win32');
  assert.equal(windows.openSettings, null);
  assert.equal(windows.confirmMessage, null);
  assert.match(windows.logMessage, /No microphone devices found/);

  const linux = getEmptyMicrophoneDeviceGuidance('linux');
  assert.equal(linux.openSettings, null);
  assert.equal(linux.confirmMessage, null);
  assert.equal(linux.logMessage, windows.logMessage);
});

test('only a Mac can be sent to System Settings after a permission failure', () => {
  assert.deepEqual(getRecordingPermissionFailureGuidance('darwin'), { kind: 'macos-settings', openSettings: 'screen' });
  for (const hostFamily of ['win32', 'linux', 'unknown']) {
    assert.deepEqual(getRecordingPermissionFailureGuidance(hostFamily), { kind: 'alert' });
  }
});

test('toOpaqueDeviceId and decorateDesktopDevices keep Pulse IDs as strings', () => {
  const {
    toOpaqueDeviceId,
    decorateDesktopDevices,
  } = require('../../src/renderer/platform-selection-helpers');

  assert.equal(toOpaqueDeviceId(4), '4');
  assert.equal(toOpaqueDeviceId('pulse-source:mic'), 'pulse-source:mic');
  const decorated = decorateDesktopDevices([{ id: 'pulse-monitor:out.monitor', name: 'Out', sample_rate: 48000 }], 'linux');
  assert.equal(decorated[0].id, 'none');
  // The desktop-off entry is synthetic: no sample rate, so the dropdown does
  // not render "None (microphone only) (48000 Hz)".
  assert.equal(decorated[0].sample_rate, null);
  assert.equal(decorated[1].sample_rate, 48000);
  assert.equal(decorateDesktopDevices([{ id: 1, name: 'Loopback' }], 'win32')[0].id, 1);
});

test('resolveInitialDeviceSelection preserves a saved selection and uses a valid system default only when unset', () => {
  const {
    resolveInitialDeviceSelection,
  } = require('../../src/renderer/platform-selection-helpers');
  const devices = [
    { id: 'pulse-source:saved' },
    { id: 'pulse-source:default' },
  ];

  assert.equal(
    resolveInitialDeviceSelection({ savedId: 'pulse-source:saved', defaultId: 'pulse-source:default', devices }),
    'pulse-source:saved',
  );
  assert.equal(
    resolveInitialDeviceSelection({ savedId: undefined, defaultId: 'pulse-source:default', devices }),
    'pulse-source:default',
  );
  assert.equal(
    resolveInitialDeviceSelection({ savedId: undefined, defaultId: 'pulse-source:missing', devices }),
    '',
  );
  assert.equal(
    resolveInitialDeviceSelection({ savedId: 'pulse-source:missing', defaultId: 'pulse-source:default', devices }),
    '',
  );
  assert.equal(
    resolveInitialDeviceSelection({ savedId: '', defaultId: 'pulse-source:default', devices }),
    '',
  );
});

test('resolveInitialDeviceSelection stringifies numeric ids and ignores a -1 default sentinel', () => {
  const {
    resolveInitialDeviceSelection,
  } = require('../../src/renderer/platform-selection-helpers');
  const macDevices = [
    { id: 3 },
    { id: -1 },
  ];

  assert.equal(
    resolveInitialDeviceSelection({ savedId: undefined, defaultId: 3, devices: macDevices }),
    '3',
  );
  assert.equal(
    resolveInitialDeviceSelection({ savedId: 5, defaultId: 3, devices: [{ id: 3 }, { id: 5 }] }),
    '5',
  );
  assert.equal(
    resolveInitialDeviceSelection({ savedId: undefined, defaultId: -1, devices: macDevices }),
    '',
  );
  assert.equal(
    resolveInitialDeviceSelection({ savedId: -1, defaultId: 3, devices: macDevices }),
    '-1',
  );
});

test('resolveInitialDesktopSelection picks the macOS System Audio source only when nothing was saved', () => {
  const {
    resolveInitialDesktopSelection,
  } = require('../../src/renderer/platform-selection-helpers');
  const systemAudio = [{ id: -1, name: 'System Audio (ScreenCaptureKit)' }];
  const base = { defaultId: 2, devices: systemAudio, hostFamily: 'darwin' };

  assert.equal(resolveInitialDesktopSelection(base), '-1');
  assert.equal(resolveInitialDesktopSelection({ ...base, defaultId: -1 }), '-1');
  assert.equal(resolveInitialDesktopSelection({ ...base, savedId: '-1' }), '-1');
  assert.equal(resolveInitialDesktopSelection({ ...base, savedId: '' }), '');
  assert.equal(resolveInitialDesktopSelection({ ...base, devices: [] }), '');

  // Other platforms keep the exact host-default match and the -1 error guard.
  for (const hostFamily of ['win32', 'linux', 'unknown']) {
    assert.equal(resolveInitialDesktopSelection({ ...base, defaultId: -1, hostFamily }), '');
    assert.equal(
      resolveInitialDesktopSelection({ defaultId: 7, devices: [{ id: 7 }, { id: 8 }], hostFamily }),
      '7',
    );
  }
});

test('a saved device is found by its name when its place in the list moved, and never guessed', () => {
  const { resolveInitialDeviceSelection, resolveInitialDesktopSelection } = require('../../src/renderer/platform-selection-helpers');
  const usb = { name: 'USB Mic', hostApi: 'Core Audio' };
  const device = (id, name, host_api = 'Core Audio') => ({ id, name, host_api });
  const find = (devices, savedDevice = usb, savedId = '1') => (
    resolveInitialDeviceSelection({ savedId, savedDevice, defaultId: 0, devices }));

  assert.equal(find([device(0, 'Built-in'), device(1, 'USB Mic')]), '1');
  assert.equal(find([device(0, 'Headset'), device(1, 'Built-in'), device(2, 'USB Mic')]), '2', 'moved');
  assert.equal(find([device(1, 'USB Mic')], usb, 1), '1', 'an ID that was saved as a number');
  assert.equal(find([device(0, 'Built-in'), device(1, 'Webcam')]), '', 'gone, and another one stands in its place');
  assert.equal(find([device(0, 'Built-in')]), '', 'gone');
  assert.equal(find([device(0, 'USB Mic'), device(1, 'Built-in'), device(2, 'USB Mic')]), '', 'two with one name');
  assert.equal(find([device(1, 'USB Mic'), device(2, 'USB Mic')]), '1', 'two with one name, and one in its old place');
  // The same name in another part of the Windows list is another device.
  assert.equal(find([device(1, 'USB Mic', 'MME'), device(4, 'USB Mic')]), '4');
  assert.equal(find([device(1, 'USB Mic', 'MME')]), '');
  assert.equal(find([device(3, 'USB Mic', 'MME')], { name: 'USB Mic', hostApi: '' }), '3');

  for (const unnamed of [null, {}, { name: '' }]) {
    assert.equal(find([device(1, 'Webcam')], unnamed), '1', 'without a saved name the ID is all there is');
  }
  // These IDs stay with their device. A changed name, as after a change of the system language, says nothing.
  const linux = [device('pulse-source:7', 'Eingebautes Audio'), device('7', 'USB Mic')];
  assert.equal(find(linux, usb, 'pulse-source:7'), 'pulse-source:7');
  assert.equal(find(linux, usb, 'pulse-source:8'), '', 'and a missing one is not looked for by name');
  assert.equal(resolveInitialDesktopSelection({
    savedId: '-1', savedDevice: { name: 'System Audio (old name)', hostApi: 'x' }, devices: [device(-1, 'System Audio')], hostFamily: 'darwin',
  }), '-1');
  assert.equal(resolveInitialDesktopSelection({
    savedId: '5', savedDevice: { name: 'Speakers', hostApi: '' }, devices: [device(5, 'Headphones'), device(6, 'Speakers')], hostFamily: 'win32',
  }), '6');
});
