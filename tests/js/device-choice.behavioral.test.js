'use strict';

/** Which microphone and desktop source the page selects, keeps and records when the devices of the computer change. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRendererPage, plain, settle } = require('./renderer-page-helpers');

const MIC_GONE = 'Your selected microphone wasn’t found. Choose another one.';
const DESKTOP_GONE = 'Your selected desktop audio source wasn’t found. Choose another one.';
const PASSED = { canStart: true, errors: [], warnings: [], warningMessage: '', errorMessage: '', permissionStatus: null };

const mic = (id, name) => ({ id, name, sample_rate: 48000, host_api: 'Core Audio' });
const out = (id, name) => ({ id, name, sample_rate: 48000, host_api: 'WASAPI' });
const BUILT_IN = 'Built-in Mic';
const USB = 'USB Mic';
const TWO = [mic(0, BUILT_IN), mic(1, USB)];
/** A headset came first, so both others stand one place further. */
const SHIFTED = [mic(0, 'Headset'), mic(1, BUILT_IN), mic(2, USB)];
const SPEAKERS = [out(8, 'Speakers')];

/** A list of the real page: its value is '' when no entry has it, and it knows the chosen entry. */
function makeSelect(element) {
  let value = '';
  Object.defineProperties(element, {
    options: { get: () => element.children },
    value: { get: () => (element.children.some((option) => String(option.value) === value) ? value : ''), set: (next) => { value = String(next); } },
    selectedIndex: { get: () => element.children.findIndex((option) => String(option.value) === element.value) },
  });
}

/** `lists` holds the answers to each question about the devices, in order; the last one stays. */
function open({ settings = {}, lists, platform = 'Win32', api = {}, values = {} } = {}) {
  const asked = [];
  const checks = [];
  const starts = [];
  const alerts = [];
  const loaded = loadRendererPage({
    globals: { navigator: { platform }, alert: (text) => { alerts.push(text); }, confirm: () => false },
    electronAPI: {
      getAudioDevices: async (options) => {
        asked.push(plain(options) || null);
        const answer = lists.length > 1 ? lists.shift() : lists[0];
        if (answer instanceof Error) throw answer;
        return typeof answer === 'function' ? answer() : answer;
      },
      // Main answers it after the list, because both use one reading (device-ipc-linux).
      runRecordingPreflight: async (request) => { checks.push(plain(request)); await settle(); return { ...PASSED }; },
      startRecording: async (request) => { starts.push(plain(request)); return { success: true, sessionId: 's1', startedAt: 1 }; },
      ...api,
    },
  });
  const { page, set, byId, run, document } = loaded;
  for (const id of ['mic-select', 'desktop-select', 'onboarding-mic-select']) makeSelect(byId(id));
  for (const name of ['button-icon', 'button-text']) {
    const part = document.createElement('span');
    part.className = name;
    byId('record-btn').append(part);
  }
  page.saveSettings({ recordingReminderSeen: true, ...settings });
  page.setupDeviceSelectListeners();
  set({
    recordingState: 'idle', recordingHydrated: true, isInitializing: false, isFirstRecording: false, parakeetEngineStatus: { status: 'ready' },
    transcriptionEnginePreferences: { activeEngine: 'parakeet', transcriptionLanguage: 'en' },
    audioVisualizer: { start() {}, stop() {}, setSourceMuted() {} }, ...values,
  });
  const saved = () => { const { micId, micDevice, desktopId, desktopDevice } = page.loadSettings(); return plain({ micId, micDevice, desktopId, desktopDevice }); };
  return {
    ...loaded, asked, checks, starts, alerts, saved,
    shown: () => [run('micSelect').value, run('desktopSelect').value],
    line: () => page.ensureRecordCardLines().devices.textContent,
    choose(id, value) { byId(id).value = value; byId(id).fire('change', { target: byId(id) }); },
    async start(mode = 'mic-only') { await page.startRecording(mode); await settle(); },
  };
}

const list = (inputs, loopbacks = SPEAKERS, defaults = {}) => ({ inputs, loopbacks, defaults });
const named = (id, name, hostApi = 'Core Audio') => ({ id, name, hostApi });

test('a chosen device is kept with its name, and found again after its number moved', async () => {
  const page = open({ lists: [list(TWO), list(SHIFTED, [out(3, 'Speakers'), out(8, 'TV')])] });
  await page.page.loadAudioDevices();
  page.choose('mic-select', '1');
  page.choose('desktop-select', '8');
  assert.deepEqual(page.saved(), { micId: '1', micDevice: named('1', USB), desktopId: '8', desktopDevice: named('8', 'Speakers', 'WASAPI') });
  await page.page.loadAudioDevices({ refresh: true });
  assert.deepEqual([page.shown(), page.line()], [['2', '3'], '']);
  assert.deepEqual(page.saved(), { micId: '2', micDevice: named('2', USB), desktopId: '3', desktopDevice: named('3', 'Speakers', 'WASAPI') });
});

test('a device that is gone or not clear leaves the list empty, says so, and is taken again when it is back', async () => {
  const settings = { micId: '1', micDevice: named('1', USB), desktopId: '8', desktopDevice: named('8', 'Speakers', 'WASAPI') };
  for (const [inputs, loopbacks, said] of [
    [[mic(0, BUILT_IN), mic(1, 'Webcam')], SPEAKERS, MIC_GONE],
    [[mic(0, USB), mic(1, 'Webcam'), mic(2, USB)], SPEAKERS, MIC_GONE],
    // The list shows one of several devices with this name.
    [[mic(0, BUILT_IN), { ...mic(2, USB), shares_name: true }], SPEAKERS, MIC_GONE],
    [[mic(0, BUILT_IN)], [out(8, 'TV')], `${MIC_GONE} ${DESKTOP_GONE}`],
  ]) {
    const page = open({ settings, lists: [list(inputs, loopbacks, { default_input: 0, default_output: 8 }), list(SHIFTED)] });
    await page.page.loadAudioDevices();
    assert.deepEqual([page.shown()[0], page.line(), page.saved()], ['', said, settings], 'nothing takes its place, and it is not forgotten');
    await page.start();
    assert.deepEqual([page.alerts, page.starts], [[MIC_GONE], []]);
    await page.page.loadAudioDevices({ refresh: true });
    assert.deepEqual([page.shown(), page.line()], [['2', '8'], '']);
  }
  // Another choice ends the sentence too.
  const page = open({ settings, lists: [list([mic(0, BUILT_IN)])] });
  await page.page.loadAudioDevices();
  page.choose('mic-select', '0');
  assert.deepEqual([page.line(), page.saved().micDevice], ['', named('0', BUILT_IN)]);
});

test('settings of v0.5.4 are accepted once, and a name that it left beside a new number is not believed', async () => {
  const old = open({ settings: { micId: '1' }, lists: [list(TWO), list(SHIFTED)] });
  await old.page.loadAudioDevices();
  assert.deepEqual([old.shown()[0], old.saved().micDevice, old.line()], ['1', named('1', USB), '']);
  await old.page.loadAudioDevices({ refresh: true });
  assert.equal(old.shown()[0], '2', 'from then on by its name');

  // Back in v0.5.4 the person chose the built-in microphone. That version saves only the number.
  const back = open({ settings: { micId: '0', micDevice: named('1', USB) }, lists: [list(TWO)] });
  await back.page.loadAudioDevices();
  assert.deepEqual([back.shown()[0], back.saved().micDevice, back.line()], ['0', named('0', BUILT_IN), '']);
});

test('without a saved choice the default is shown and not saved, and an emptied choice stays empty', async () => {
  const page = open({ lists: [list(TWO, SPEAKERS, { default_input: 1, default_output: 8 })] });
  await page.page.loadAudioDevices();
  assert.deepEqual([page.shown(), page.saved(), page.line()], [['1', '8'], {}, '']);
  page.choose('mic-select', '');
  await page.page.loadAudioDevices({ refresh: true });
  assert.deepEqual([page.shown()[0], page.saved().micDevice, page.line()], ['', null, '']);
});

test('the set-up keeps the name of the microphone too', async () => {
  const page = open({ lists: [list(TWO)] });
  await page.page.loadAudioDevices();
  page.page.setupOnboardingWizardControls();
  page.choose('onboarding-mic-select', '1');
  assert.deepEqual([page.shown()[0], page.saved().micDevice], ['1', named('1', USB)]);
});

test('a Linux ID is kept and sent as text, whatever the device is called', async () => {
  const id = 'pulse-source:alsa_input.usb-07';
  const monitor = 'pulse-monitor:out.monitor';
  const settings = { micId: id, micDevice: named(id, 'Audio intern', 'PulseAudio'), desktopId: monitor };
  const lists = [list([{ id: 'pulse-source:7', name: 'Audio intern' }, { id, name: 'Built-in Audio' }], [{ id: monitor, name: 'Out' }])];
  const page = open({ settings, lists, platform: 'Linux x86_64' });
  await page.page.loadAudioDevices();
  await page.start('mic-and-desktop');
  assert.deepEqual(page.checks, [{ micId: id, loopbackId: monitor, captureMode: 'mic-and-desktop' }]);
  assert.deepEqual([page.starts[0].micId, page.starts[0].loopbackId, page.alerts], [id, monitor, []]);
});

test('a start records the device that the list names, also when its number moved since', async () => {
  const page = open({ settings: { micId: '1' }, lists: [list(TWO), list(SHIFTED)] });
  await page.page.loadAudioDevices();
  await page.start();
  assert.deepEqual(page.asked, [null, { refresh: true }]);
  assert.deepEqual(page.checks.map(({ micId }) => micId), ['1', '2'], 'main checks the device that is recorded');
  // Main and the recorder read the list again. With the name they find the same device in it.
  assert.deepEqual([page.checks[0].micDevice, page.checks[1].micDevice, page.starts[0].micDevice], [named('1', USB), named('2', USB), named('2', USB)]);
  assert.deepEqual([page.starts.map(({ micId }) => micId), page.shown()[0], page.saved().micId, page.run('recordingState')], [['2'], '2', '2', 'recording']);
});

test('a default that was only shown is not exchanged for the new default by a start', async () => {
  for (const [after, recorded, alerts] of [
    [list(SHIFTED, SPEAKERS, { default_input: 0 }), ['2'], []],
    [list([mic(0, 'Headset'), mic(1, BUILT_IN)], SPEAKERS, { default_input: 0 }), [], [MIC_GONE]],
  ]) {
    const page = open({ lists: [list(TWO, SPEAKERS, { default_input: 1 }), after] });
    await page.page.loadAudioDevices();
    await page.start();
    assert.deepEqual([page.starts.map(({ micId }) => micId), page.alerts], [recorded, alerts]);
    assert.deepEqual([page.saved(), page.run('recordingState')], [{}, recorded.length ? 'recording' : 'idle']);
  }
});

test('a source that is not recorded does not hold up a start', async () => {
  const settings = { micId: '1', desktopId: '8' };
  const page = open({ settings, lists: [list(TWO), list(TWO, [out(8, 'TV')])] });
  await page.page.loadAudioDevices();
  await page.start('mic-only');
  assert.deepEqual([page.starts[0].micId, page.alerts, page.line()], ['1', [], DESKTOP_GONE]);

  // A saved source that was missing in the list is still told when it stays away, and is taken when it is back.
  for (const [loopbacks, shown, said] of [[[out(8, 'TV')], '', DESKTOP_GONE], [[out(3, 'Speakers')], '3', '']]) {
    const next = open({ settings: { micId: '1', desktopId: '8', desktopDevice: named('8', 'Speakers', 'WASAPI') }, lists: [list(TWO, [out(8, 'TV')]), list(TWO, loopbacks)] });
    await next.page.loadAudioDevices();
    await next.start('mic-only');
    assert.deepEqual([next.starts.length, next.shown()[1], next.line()], [1, shown, said]);
  }
});

test('no answer, a failed one or an empty one about the devices never stops a start', async () => {
  let late;
  for (const answer of [new Error('timed out'), () => new Promise((resolve) => { late = resolve; }), null, {}, list([], [])]) {
    const page = open({ settings: { micId: '1', desktopId: '8' }, lists: [list(TWO), answer] });
    await page.page.loadAudioDevices();
    await page.start('mic-and-desktop');
    assert.deepEqual([page.starts.map(({ micId, loopbackId }) => [micId, loopbackId]), page.alerts, page.shown()], [[['1', '8']], [], ['1', '8']]);
    late?.(list(SHIFTED));
    await settle();
    assert.deepEqual([page.shown()[0], page.saved().micId, page.run('recordingState')], ['1', '1', 'recording'], 'a late list changes nothing');
    late = null;
  }
});

test('of two readings of the devices the newest counts, whichever answers last', async () => {
  const answers = [];
  const page = open({ settings: { micId: '1' }, lists: [() => new Promise((resolve) => { answers.push(resolve); })] });
  const loads = [page.page.loadAudioDevices(), page.page.loadAudioDevices({ refresh: true })];
  await settle();
  answers[1](list(SHIFTED));
  await settle();
  answers[0](list(TWO));
  await Promise.all(loads);
  assert.equal(page.run('micSelect').options.length, 4);
});

test('a microphone that is changed while the start waits for the engine is the one that is recorded', async () => {
  let answer;
  const page = open({
    settings: { micId: '1' }, lists: [list(TWO)], values: { parakeetEngineStatus: null },
    api: { getTranscriptionEngineStatus: () => new Promise((resolve) => { answer = resolve; }) },
  });
  await page.page.loadAudioDevices();
  const starting = page.page.startRecording('mic-only');
  await settle();
  page.choose('mic-select', '0');
  answer({ status: 'ready' });
  await starting;
  assert.deepEqual(page.starts.map(({ micId }) => micId), ['0']);
});

/** A promise that the test ends. */
function later() {
  let end;
  const promise = new Promise((resolve) => { end = resolve; });
  return { promise, end };
}

test('a discarded start changes nothing any more, and a newer choice stays', async () => {
  for (const [title, answered] of [['the list is late', false], ['the list came and its check is late', true]]) {
    const read = later();
    const check = later();
    const page = open({
      settings: { micId: '1' }, lists: [list(TWO), () => read.promise],
      api: {
        runRecordingPreflight: async (request) => { page.checks.push(plain(request)); return check.promise; },
        cancelRecording: async () => ({ success: true, cancelled: true }),
      },
    });
    page.set({ confirmDiscardRecording: async () => true });
    await page.page.loadAudioDevices();
    const starting = page.page.startRecording('mic-only');
    await settle();
    if (answered) read.end(list(TWO));
    await settle();
    await page.page.discardRecording();
    assert.equal(page.run('recordingState'), 'idle', title);
    page.choose('mic-select', '0');
    read.end(list(SHIFTED));
    await settle();
    check.end({ ...PASSED, canStart: false, errorMessage: 'No microphone.', errors: ['No microphone.'] });
    await starting;
    assert.deepEqual([page.shown()[0], page.saved().micId, page.run('micSelect').options.length], ['0', '0', 3], title);
    assert.deepEqual([page.checks.length, page.alerts, page.starts], [1, [], []], title);
  }
});

test('a choice is newer than the list that a start waits for, but not than a list that the person asked for', async () => {
  const read = later();
  const page = open({ settings: { micId: '1' }, lists: [list(TWO), () => read.promise] });
  await page.page.loadAudioDevices();
  for (const [ask, entries] of [[() => page.page.refreshDevicesBeforeStart(), 3], [() => page.page.loadAudioDevices({ refresh: true }), 4]]) {
    const asked = ask();
    page.choose('mic-select', '0');
    read.end(list(SHIFTED));
    await asked;
    assert.equal(page.run('micSelect').options.length, entries);
    assert.equal(page.saved().micDevice.name, BUILT_IN);
  }
});

/** A first attempt that fails, and what the second list says. The timers of the page run by hand, by their length. */
async function openRetry({ second, mode = 'mic-only', loopbacks = SPEAKERS, limit = false, during }) {
  const timers = [];
  const settings = { micId: '1', desktopId: '8' };
  const page = open({
    settings, lists: [list(TWO, loopbacks), list(TWO, loopbacks), second],
    api: {
      startRecording: async (request) => {
        page.starts.push(plain(request));
        return page.starts.length === 1 ? { success: false, message: 'It is busy.' } : { success: true, sessionId: 's2', startedAt: 1 };
      },
      cancelRecording: async () => ({ success: true, cancelled: true }),
    },
  });
  page.set({ setTimeout: (run, ms) => { timers.push({ run, ms }); return timers.length; }, confirmDiscardRecording: async () => true });
  const fire = async (ms) => { timers.filter((timer) => timer.ms === ms).forEach((timer) => timer.run()); await settle(); };
  await page.page.loadAudioDevices();
  const starting = page.page.startRecording(mode);
  for (let turn = 0; turn < 5; turn += 1) await settle();
  assert.deepEqual([page.starts.length, page.asked.length, page.byId('record-btn').querySelector('.button-text').textContent], [1, 2, 'Still starting…']);
  await fire(1000);
  await during?.(page);
  if (limit) await fire(5000);
  await starting;
  await settle();
  return { ...page, sent: page.starts.map(({ micId, loopbackId }) => [micId, loopbackId]), state: page.run('recordingState') };
}

test('a second attempt records the device that the list names, also when its number moved since the first', async () => {
  const page = await openRetry({ second: list(SHIFTED, [out(3, 'Speakers'), out(8, 'TV')]), mode: 'mic-and-desktop' });
  assert.deepEqual([page.sent, page.shown(), page.alerts, page.state], [[['1', '8'], ['2', '3']], ['2', '3'], [], 'recording']);
});

test('a second attempt never takes another device for one that is gone', async () => {
  for (const [second, mode, said] of [
    [list([mic(0, BUILT_IN), mic(1, 'Webcam')]), 'mic-only', MIC_GONE],
    [list(TWO, [out(8, 'TV')]), 'desktop-only', DESKTOP_GONE],
  ]) {
    const page = await openRetry({ second, mode });
    assert.deepEqual([page.sent.length, page.alerts, page.state], [1, [said], 'idle']);
  }
});

test('a second attempt goes on with the same devices when their list fails or is late', async () => {
  for (const answer of [new Error('timed out'), null, 'late']) {
    const read = later();
    const second = answer === 'late' ? () => read.promise : answer;
    const page = await openRetry({ second, limit: true });
    assert.deepEqual([page.sent, page.alerts, page.state], [[['1', '8'], ['1', '8']], [], 'recording']);
    read.end(list(SHIFTED));
    await settle();
    assert.deepEqual([page.shown()[0], page.saved().micId], ['1', '1'], 'a late list changes nothing');
  }
});

test('a discard while a second attempt reads the devices ends it', async () => {
  const read = later();
  const page = await openRetry({
    second: () => read.promise,
    async during({ page: functions }) { await functions.discardRecording(); read.end(list([mic(0, BUILT_IN)])); },
  });
  assert.deepEqual([page.sent.length, page.alerts, page.shown()[0], page.state], [1, [], '1', 'idle']);
});

test('the set-up cannot change the microphone of a start, and main gets the one that it checked', async () => {
  const check = later();
  const page = open({
    settings: { micId: '1' }, lists: [list(TWO)],
    api: { runRecordingPreflight: async (request) => { page.checks.push(plain(request)); return check.promise; } },
  });
  await page.page.loadAudioDevices();
  page.page.setupOnboardingWizardControls();
  page.page.updateControlsState();
  assert.equal(page.byId('onboarding-mic-select').disabled, false);
  const starting = page.page.startRecording('mic-only');
  await settle();
  assert.equal(page.byId('onboarding-mic-select').disabled, true);
  page.choose('onboarding-mic-select', '0');
  assert.deepEqual([page.shown()[0], page.byId('onboarding-mic-select').value, page.saved().micId], ['1', '1', '1']);
  page.run('micSelect').value = '';
  check.end({ ...PASSED });
  await starting;
  assert.deepEqual([page.checks.map(({ micId }) => micId), page.starts.map(({ micId }) => micId)], [['1'], ['1']]);
});
