'use strict';

/** Test mic on the real page scripts, on Home and in the set-up, over made-up microphones. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, settle } = require('./renderer-page-helpers');

const ROOM = { kind: 'audioinput', deviceId: 'room-1', label: 'Room Mic' };
const ECHO = { kind: 'audioinput', deviceId: 'echo-1', label: 'Echo-Cancelled Microphone' };
/** Chromium on Linux names the default only "Default". */
const DEFAULT = { kind: 'audioinput', deviceId: 'default', label: 'Default' };

/** `system.inputs` is what the browser lists now. As in Chromium, only `exact` is sure to open the asked one. */
function openPage(system, { listed = [ROOM, ECHO], defaultName = ROOM.label } = {}) {
  const opened = [];
  const getUserMedia = async ({ audio }) => {
    if (system.refuse) throw Object.assign(new Error('refused'), { name: system.refuse });
    const exact = audio.deviceId?.exact;
    const input = system.inputs.find(({ deviceId }) => deviceId === (exact || 'default'));
    if (!input) throw Object.assign(new Error(''), { name: 'OverconstrainedError', constraint: 'deviceId' });
    opened.push(input.deviceId);
    const track = {
      kind: 'audio', label: input.label, readyState: 'live',
      getSettings: () => ({ deviceId: input.deviceId }), stop() { track.readyState = 'ended'; }, addEventListener() {}, removeEventListener() {},
    };
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  };
  const view = loadRendererPage({
    globals: {
      navigator: {
        platform: 'Linux x86_64', userAgent: '',
        mediaDevices: { getUserMedia, enumerateDevices: async () => system.inputs },
      },
      AudioContext: class {
        state = 'running';
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createAnalyser() { return { fftSize: 16, disconnect() {}, getFloatTimeDomainData: (buffer) => buffer.fill(0) }; }
        async close() {}
      },
    },
  });
  const { page, byId, run, set } = view;
  // The app lists each microphone under its own ID, which the browser does not know.
  const fill = (select, chosen) => {
    select.options = listed.map(({ label }, index) => ({
      value: `pulse-source:${index}`, textContent: label,
      dataset: { deviceName: label, hostApi: 'PulseAudio', isDefault: String(label === defaultName) },
    }));
    select.selectedIndex = listed.findIndex(({ label }) => label === chosen);
    select.value = `pulse-source:${select.selectedIndex}`;
  };
  set({ recordingState: 'idle', isInitializing: false, recordingHydrated: true });
  page.setupMicPreflightControls();
  page.setupOnboardingWizardControls();
  const press = { Home: 'mic-preflight-btn', 'the set-up': 'onboarding-mic-preflight-btn' };
  return {
    opened,
    async testMic(place, name) {
      fill(run('micSelect'), name);
      fill(byId('onboarding-mic-select'), name);
      byId(press[place]).click();
      await settle();
      await settle();
    },
    text: () => [byId('mic-preflight-text').textContent, byId('onboarding-mic-preflight-text').textContent],
    state: () => run('micPreflightSnapshot'),
  };
}

for (const place of ['Home', 'the set-up']) {
  test(`Test mic in ${place} opens the chosen microphone when it is not the default`, async () => {
    const { opened, testMic, text } = openPage({ inputs: [DEFAULT, ROOM, ECHO] });
    await testMic(place, ECHO.label);
    assert.deepEqual(opened, ['echo-1']);
    assert.deepEqual(text(), Array(2).fill('Listening · Echo-Cancelled Microphone'));
    // The same button stops it.
    await testMic(place, ECHO.label);
    assert.deepEqual(text(), Array(2).fill('No sound detected · Check mute'));
    assert.deepEqual(opened, ['echo-1']);
  });

  test(`Test mic in ${place} says by name that the chosen microphone is gone, and opens none`, async () => {
    const { opened, testMic, text, state } = openPage({ inputs: [DEFAULT, ROOM] });
    await testMic(place, ECHO.label);
    assert.deepEqual(opened, []);
    assert.deepEqual(text(), Array(2).fill('Not found · Echo-Cancelled Microphone'));
    assert.equal(state().detailMessage, 'Echo-Cancelled Microphone was not found. Connect it or choose another microphone.');
  });

  test(`Test mic in ${place} keeps the message for a microphone that is not allowed`, async () => {
    const { testMic, text } = openPage({ inputs: [DEFAULT, ROOM, ECHO], refuse: 'NotAllowedError' });
    await testMic(place, ECHO.label);
    assert.deepEqual(text(), Array(2).fill('Microphone blocked · Allow access in system settings'));
  });
}

test('Test mic follows the shown microphone when the default changes while the window is open', async () => {
  const system = { inputs: [{ ...DEFAULT, label: 'Default - Room Mic' }, ROOM, ECHO] };
  const { opened, testMic } = openPage(system);
  await testMic('Home', ROOM.label);
  await testMic('Home', ROOM.label);
  system.inputs = [{ ...DEFAULT, label: 'Default - Echo-Cancelled Microphone' }, ROOM, ECHO];
  await testMic('Home', ROOM.label);
  assert.deepEqual(opened, ['default', 'room-1']);
});

test('Test mic finds a microphone again whose browser ID has changed', async () => {
  const system = { inputs: [DEFAULT, ROOM, ECHO] };
  const { opened, testMic } = openPage(system);
  await testMic('Home', ECHO.label);
  await testMic('Home', ECHO.label);
  system.inputs = [DEFAULT, ROOM, { ...ECHO, deviceId: 'echo-2' }];
  await testMic('Home', ECHO.label);
  assert.deepEqual(opened, ['echo-1', 'echo-2']);
});

test('Test mic opens none of two microphones with the chosen name, and says why', async () => {
  const { opened, testMic, text, state } = openPage({ inputs: [DEFAULT, ROOM, ECHO, { ...ECHO, deviceId: 'echo-2' }] });
  await testMic('Home', ECHO.label);
  assert.deepEqual(opened, []);
  assert.deepEqual(text(), Array(2).fill('Multiple with this name · Echo-Cancelled Microphone'));
  assert.equal(state().detailMessage, 'Multiple microphones share the name "Echo-Cancelled Microphone", so the test can’t tell them apart.');
});

test('Test mic does not take another listed microphone for the chosen one that is gone', async () => {
  const input = (deviceId, label) => ({ kind: 'audioinput', deviceId, label });
  for (const [title, chosen, other, now, message, asked] of [
    ['a longer name', 'USB Audio', 'USB Audio Front', [input('front-1', 'USB Audio Front')], 'Not found · USB Audio', []],
    ['another kind behind the name', 'Microphone (USB)', 'Microphone (Built-in)', [input('in-1', 'Microphone (Built-in) (046d:0825)')], 'Not found · Microphone (USB)', []],
    ['one of two with the same name', 'USB Audio', 'USB Audio', [input('usb-1', 'USB Audio')], 'Multiple with this name · USB Audio', []],
    ['both are there', 'USB Audio', 'USB Audio Front', [input('front-1', 'USB Audio Front'), input('usb-1', 'USB Audio (046d:0825)')], 'Listening · USB Audio', ['usb-1']],
  ]) {
    const { opened, testMic, text } = openPage({ inputs: [DEFAULT, ...now] }, { listed: [{ label: chosen }, { label: other }], defaultName: other });
    await testMic('Home', chosen);
    assert.deepEqual([opened, text()], [asked, Array(2).fill(message)], title);
  }
});
