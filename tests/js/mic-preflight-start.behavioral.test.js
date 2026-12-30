'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMicPreflightController, MIC_PREFLIGHT_MATCH } = require('../../src/renderer/mic-preflight-helpers');

const DEFAULT_MIC = { selectedMicId: '0', selectedMicLabel: 'Built-in Mic', isSystemDefault: true };
const USB_MIC = { selectedMicId: '1', selectedMicLabel: 'USB Mic', isSystemDefault: false };
const BLANK = [{ kind: 'audioinput', deviceId: '', label: '' }];
const NAMED = [
  { kind: 'audioinput', deviceId: 'default', label: 'Built-in Mic' },
  { kind: 'audioinput', deviceId: 'usb-1', label: 'USB Mic' },
];

function deferred() {
  const result = {};
  result.promise = new Promise((resolve, reject) => { Object.assign(result, { resolve, reject }); });
  return result;
}

const settle = () => new Promise((resolve) => { setImmediate(resolve); });

/** A controller over fake devices. `calls` is the order of everything the page or the system can see. */
function harness({ enumerate = [async () => NAMED], streams = [], context = {}, onState = () => {}, ...options } = {}) {
  const calls = [];
  const states = [];
  const nextOf = (list, index) => list[Math.min(index, list.length - 1)];
  let enumerations = 0;
  let requests = 0;
  const makeStream = (name, { label = 'Built-in Mic', readyState = 'live', ...extra } = {}) => {
    const track = { kind: 'audio', label, readyState, stop: () => calls.push(`stop ${name}`), ...extra };
    return { getTracks: () => [track] };
  };
  const controller = createMicPreflightController({
    enumerateDevices: async () => nextOf(enumerate, enumerations++)(),
    getUserMedia: async () => {
      const name = `stream${++requests}`;
      calls.push(`open ${name}`);
      const step = nextOf(streams, requests - 1);
      const value = typeof step === 'function' ? await step() : step;
      return makeStream(name, value);
    },
    createAudioContext: () => {
      calls.push('context');
      return {
        state: 'running',
        createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
        createAnalyser: () => ({ fftSize: 16, disconnect() {}, getFloatTimeDomainData: (buffer) => buffer.fill(0) }),
        close: async () => { calls.push('close context'); },
        ...context,
      };
    },
    setTimer: () => { calls.push('timer'); return 1; },
    clearTimer: () => calls.push('clear timer'),
    now: () => 0,
    onStateChange: (snapshot) => { states.push(snapshot); onState(snapshot, controller); },
    ...options,
  });
  return { calls, states, controller, names: () => states.map((item) => item.state) };
}

test('a mic test without browser audio reports an error and opens nothing', async () => {
  for (const missing of ['getUserMedia', 'createAudioContext']) {
    const { calls, controller, names } = harness({ [missing]: null });
    const result = await controller.start(DEFAULT_MIC);
    assert.deepEqual([result.started, result.reason], [false, 'error'], missing);
    assert.match(result.error.message, /unavailable in this environment/);
    assert.deepEqual(names(), ['error', 'error'], missing);
    assert.equal(controller.getState().error, result.error, missing);
    assert.equal(controller.getState().active, false, missing);
    assert.deepEqual(calls, [], missing);
  }
});

test('a mic test cancelled while it waits returns cancelled and releases what it opened', async () => {
  const wait = [deferred(), deferred(), deferred(), deferred()];
  const [enumerate, open, enumerateAgain, reopen] = wait;
  const cases = [
    ['first device list', { enumerate: [() => enumerate.promise] }, enumerate, NAMED, []],
    ['open refused', { streams: [() => open.promise] }, { resolve: () => open.reject(new Error('denied')) }, null, ['open stream1']],
    ['second device list', { enumerate: [async () => BLANK, () => enumerateAgain.promise] }, enumerateAgain, NAMED, ['open stream1', 'stop stream1']],
    ['reopen', { enumerate: [async () => BLANK, async () => NAMED], streams: [{}, () => reopen.promise] }, reopen, { label: 'USB Mic' },
      ['open stream1', 'stop stream1', 'open stream2', 'stop stream2']],
  ];
  for (const [name, options, gate, value, expected] of cases) {
    const { calls, controller, states } = harness(options);
    const pending = controller.start(USB_MIC);
    await settle();
    await controller.stop();
    const emitted = states.length;
    gate.resolve(value);
    assert.deepEqual(await pending, { started: false, reason: 'cancelled' }, name);
    assert.deepEqual(calls, expected, name);
    assert.equal(states.length, emitted, `${name}: a cancelled test changes nothing on screen`);
  }
  const refused = deferred();
  const reopened = harness({ enumerate: [async () => BLANK, async () => NAMED], streams: [{}, () => refused.promise] });
  const pending = reopened.controller.start(USB_MIC);
  await settle();
  await reopened.controller.stop();
  refused.reject(new Error('gone'));
  assert.deepEqual(await pending, { started: false, reason: 'cancelled' });
});

test('a mic test that cannot open the microphone or the audio graph ends in the error state', async () => {
  const fail = (text) => { throw new Error(text); };
  const cases = [
    ['open', { streams: [() => fail('denied')] }, DEFAULT_MIC, ['open stream1']],
    ['reopen', { enumerate: [async () => BLANK, async () => NAMED], streams: [{}, () => fail('busy')] }, USB_MIC,
      ['open stream1', 'stop stream1', 'open stream2']],
    ['graph', { streams: [{}], context: { createAnalyser: () => fail('no analyser') } }, DEFAULT_MIC,
      ['open stream1', 'context', 'stop stream1', 'close context']],
    ['resume', { streams: [{}], context: { state: 'suspended', resume: async () => fail('no resume') } }, DEFAULT_MIC,
      ['open stream1', 'context', 'stop stream1', 'close context']],
  ];
  for (const [name, options, selection, expected] of cases) {
    const { calls, controller, names } = harness(options);
    const result = await controller.start(selection);
    assert.deepEqual([result.started, result.reason], [false, 'error'], name);
    assert.deepEqual(names(), ['requesting', 'error'], name);
    const state = controller.getState();
    assert.equal(state.error, result.error, name);
    assert.deepEqual([state.active, state.level, state.meterRatio], [false, 0, 0], name);
    assert.ok(state.message, name);
    assert.deepEqual(calls, expected, name);
  }
});

test('a failing device list stops only the test of a microphone that is not the default', async () => {
  const fail = async () => { throw new Error('no list'); };
  const first = harness({ enumerate: [fail], streams: [{}] });
  assert.deepEqual(await first.controller.start(DEFAULT_MIC), { started: true });
  const second = harness({ enumerate: [async () => BLANK, fail], streams: [{}] });
  // Without the names nobody can say which one opened, so a chosen one that is not the default is not tested.
  assert.equal((await second.controller.start(USB_MIC)).error.problem, 'unopened');
  assert.deepEqual(second.calls, ['open stream1', 'stop stream1']);
});

test('a mic test keeps the first stream when it already is the selected microphone', async () => {
  const { calls, controller } = harness({ enumerate: [async () => BLANK, async () => NAMED], streams: [{ label: 'USB Mic' }] });
  assert.deepEqual(await controller.start(USB_MIC), { started: true });
  assert.deepEqual(calls, ['open stream1', 'context', 'timer']);
  assert.equal(controller.getState().deviceMatch, MIC_PREFLIGHT_MATCH.LABEL);
  assert.equal(controller.getState().testedDeviceName, 'USB Mic');
});

test('a mic test does not listen to another microphone than the asked one', async () => {
  for (const other of [{ label: 'Webcam Mic' }, { label: 'USB Mic', getSettings: () => ({ deviceId: 'default' }) }]) {
    const { calls, controller, names } = harness({ streams: [other] });
    assert.equal((await controller.start(USB_MIC)).started, false);
    assert.deepEqual([names(), calls], [['requesting', 'error'], ['open stream1', 'stop stream1']]);
    assert.equal(controller.getState().message, 'Couldn’t open · USB Mic');
    assert.equal(controller.getState().detailMessage, 'USB Mic could not be opened. Try again or choose another microphone.');
  }
  const unnamed = harness({ streams: [{ label: '' }] });
  await unnamed.controller.start(USB_MIC);
  assert.equal(unnamed.controller.getState().testedDeviceName, 'USB Mic');
});

test('a microphone that ended before the test began listening reports the disconnect', async () => {
  const { calls, controller, names } = harness({ streams: [{ readyState: 'ended' }] });
  const result = await controller.start(DEFAULT_MIC);
  assert.deepEqual([result.started, result.reason], [false, 'error']);
  assert.match(result.error.message, /disconnected/);
  assert.deepEqual(names(), ['requesting', 'error']);
  assert.deepEqual(calls, ['open stream1', 'context', 'stop stream1', 'close context']);
});

test('a track that refuses listeners does not stop the mic test, and stop() leaves it alone', async () => {
  let removed = 0;
  const refuse = harness({ streams: [{ addEventListener() { this.removeEventListener = () => { removed += 1; }; throw new Error('no'); } }] });
  assert.deepEqual(await refuse.controller.start(DEFAULT_MIC), { started: true });
  await refuse.controller.stop();
  assert.equal(removed, 0);
});

test('stop() from the state callback ends the test before it samples', async () => {
  for (const [state, expected] of [['requesting', []], ['listening', ['open stream1', 'context', 'stop stream1', 'close context']]]) {
    let stopped = false;
    const { calls, controller } = harness({ streams: [{}], onState: (snapshot, self) => {
      if (snapshot.state === state && !stopped) { stopped = true; void self.stop(); }
    } });
    assert.deepEqual(await controller.start(DEFAULT_MIC), { started: false, reason: 'cancelled' }, state);
    assert.deepEqual(calls, expected, state);
  }
});

test('a new mic test forgets the previous result and closes the previous one first', async () => {
  const { calls, controller, states } = harness({ streams: [{ label: 'USB Mic' }, {}] });
  await controller.start(USB_MIC);
  assert.equal(controller.getState().deviceMatch, MIC_PREFLIGHT_MATCH.LABEL);
  calls.length = 0;
  states.length = 0;
  await controller.start(DEFAULT_MIC);
  const { state, active, level, meterRatio, peakLevel, activeSampleCount, deviceMatch, testedDeviceName } = states[0];
  assert.deepEqual({ state, active, level, meterRatio, peakLevel, activeSampleCount, deviceMatch, testedDeviceName }, {
    state: 'requesting', active: true, level: 0, meterRatio: 0, peakLevel: 0, activeSampleCount: 0, deviceMatch: null, testedDeviceName: '',
  });
  assert.deepEqual(calls, ['clear timer', 'stop stream1', 'close context', 'open stream2', 'context', 'timer']);
});

test('a detected signal of the last mic test does not count for the next one', async () => {
  const timers = [];
  let time = 0;
  const { controller } = harness({
    streams: [{}],
    now: () => time,
    setTimer: (run) => timers.push(run),
    context: { createAnalyser: () => ({ fftSize: 16, disconnect() {}, getFloatTimeDomainData: (buffer) => buffer.fill(0.3) }) },
  });
  const sampleAt = (value) => { time = value; timers.pop()(); };
  await controller.start(DEFAULT_MIC);
  for (const at of [400, 480, 560]) sampleAt(at);
  assert.equal(controller.getState().state, 'detected');
  time = 1000;
  await controller.start(DEFAULT_MIC);
  // The first 300 ms after the new start are ignored again.
  for (const at of [1100, 1180, 1260]) sampleAt(at);
  assert.equal(controller.getState().state, 'listening');
  sampleAt(1400);
  assert.equal(controller.getState().state, 'listening');
  time = 2000;
  await controller.start(DEFAULT_MIC);
  assert.equal(controller.getState().peakLevel, 0);
});

test('a microphone with another name still counts as the selected one when its device id matches', async () => {
  const byId = { label: 'Renamed', getSettings: () => ({ deviceId: 'usb-1' }) };
  const enumerate = [async () => BLANK, async () => NAMED];
  for (const [streams, opened] of [[[byId], 1], [[{}, byId], 2]]) {
    const { calls, controller } = harness({ enumerate, streams });
    await controller.start(USB_MIC);
    assert.equal(calls.filter((call) => call.startsWith('open')).length, opened);
    assert.equal(controller.getState().deviceMatch, MIC_PREFLIGHT_MATCH.LABEL);
  }
});

test('stop() disconnects the audio graph and the track listener of a running test', async () => {
  const released = [];
  const { controller } = harness({
    streams: [{ addEventListener: () => {}, removeEventListener: (type) => released.push(type) }],
    context: {
      createMediaStreamSource: () => ({ connect() {}, disconnect: () => released.push('source') }),
      createAnalyser: () => ({ fftSize: 16, disconnect: () => released.push('analyser') }),
    },
  });
  await controller.start(DEFAULT_MIC);
  await controller.stop();
  assert.deepEqual(released, ['ended', 'source', 'analyser']);
});

test('a microphone that leaves the list during the test ends it, though its track goes on', async () => {
  const USB = NAMED[1];
  const list = (name) => [{ kind: 'audioinput', deviceId: 'default', label: `Default - ${name}` }, { kind: 'audioinput', deviceId: 'cam-1', label: 'Webcam' }];
  const failing = () => { throw new Error('no list'); };
  for (const [title, selection, before, after, ends] of [
    ['a chosen one', USB_MIC, NAMED, NAMED.slice(0, 1), true],
    ['the last one', USB_MIC, NAMED, [], true],
    ['the default', { ...USB_MIC, isSystemDefault: true }, [...list('USB Mic'), USB], list('Webcam'), true],
    ['the default is another one now', { ...USB_MIC, isSystemDefault: true }, [...list('USB Mic'), USB], [...list('Webcam'), USB], false],
    ['a list that cannot be read', USB_MIC, NAMED, failing, false],
    ['one more of that name', USB_MIC, NAMED, [...NAMED, { ...USB, deviceId: 'usb-2' }], false],
  ]) {
    let time = 0;
    let inputs = before;
    const timers = [];
    const { calls, controller } = harness({
      enumerate: [async () => (typeof inputs === 'function' ? inputs() : inputs)], streams: [{ label: 'USB Mic' }],
      now: () => time, setTimer: (run) => timers.push(run),
      context: { createAnalyser: () => ({ fftSize: 16, disconnect() {}, getFloatTimeDomainData: (buffer) => buffer.fill(0.3) }) },
    });
    const sampleUntil = async (end) => { for (; time < end; time += 80) { timers.pop()?.(); await settle(); } };
    await controller.start(selection);
    await sampleUntil(2000);
    assert.equal(controller.getState().state, 'detected', title);
    inputs = after;
    await sampleUntil(3200);
    const { state, active, message, detailMessage } = controller.getState();
    if (ends) {
      assert.deepEqual([state, active, message, detailMessage],
        ['error', false, 'Disconnected · USB Mic', 'USB Mic was disconnected during the test.'], title);
      assert.ok(calls.includes('stop stream1') && calls.includes('close context'), title);
    } else {
      assert.deepEqual([state, active], ['detected', true], title);
    }
  }
});
