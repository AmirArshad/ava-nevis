'use strict';

/** The recording time left through the real recorder service, with made-up free space and a made-up clock. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createDeviceIpc } = require('../../src/main/device-ipc');
const { EVENT, READY, createStartHarness, flush } = require('./recorder-start-harness');

const GB = 1e9;
const DEVICES = {
  mic: [{ id: 0, channels: 1, sample_rate: 48000 }, { id: 5, channels: 2, sample_rate: 48000 }],
  desktop: [{ id: 1, channels: 2, sample_rate: 48000 }, { id: 6, channels: 8, sample_rate: 48000 }],
};
const FORMATS = { mic: 192000, desktop: 384000 };
/** What one more second needs in these formats, with the space for Stop. */
const PER_SECOND = { both: 576000 + 976000, mic: 192000 + 592000, desktop: 384000 + 592000 };
const SAID = { ...READY, bytesPerSecond: FORMATS };
const NOT_KNOWN = { success: true, secondsLeft: null, level: null };

function createHarness(t, options = {}) {
  const space = { availableBytes: 1000 * GB, availableGB: '931.32', level: null, warning: null, checks: 0 };
  const checksWhileRecording = [];
  const h = createStartHarness(t, {
    ...options,
    overrides: {
      checkDiskSpace: async () => {
        space.checks += 1;
        if (space.fails) throw new Error('no answer');
        const { availableBytes, availableGB, level, warning } = space;
        return { success: true, availableBytes, availableGB, level, warning };
      },
      // Keeps the promise of each check while recording, so that a test can wait for its end.
      setIntervalFn: (check, ms) => setInterval(() => { checksWhileRecording.push(check()); }, ms),
      getKnownDevices: () => DEVICES,
      validateSelectedDevices: async () => ({ valid: true, errors: [], warnings: [] }),
      checkAudioOutputSupport: async () => ({ supported: true, warning: null }),
      getMacOSPermissionStatus: async () => ({}),
      ...options.overrides,
    },
  });
  h.space = space;
  h.checksWhileRecording = checksWhileRecording;
  h.ask = (request = { captureMode: 'mic-and-desktop' }) => h.handlers['get-recording-time-left'](EVENT, request);
  h.check = (options_) => h.handlers['run-recording-preflight'](EVENT, { micId: 0, loopbackId: 1, captureMode: 'mic-and-desktop', ...options_ });
  h.diskWarnings = () => h.payloads('recording-warning').filter((warning) => warning.type === 'disk_space');
  /** Gives the files of the running recording this length, without writing them. */
  h.recorded = (seconds, rates = FORMATS) => {
    const output = h.spawned.at(-1).args[h.spawned.at(-1).args.indexOf('--output') + 1];
    const folder = output.replace(/\.wav$/, '.capture');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'manifest.json'), '{}');
    for (const [source, rate] of Object.entries(rates)) {
      // In two parts, as the recorder writes them.
      [0, 1].forEach((part) => fs.closeSync(fs.openSync(path.join(folder, `${source}_000${part}.pcm.part`), 'w')));
      fs.truncateSync(path.join(folder, `${source}_0001.pcm.part`), seconds * rate);
    }
    return folder;
  };
  return h;
}

/** Records in the usual formats, with empty files. */
async function record(h, options = {}, ready = SAID) {
  const answer = await h.record(options, ready);
  h.recorded(0);
  return answer;
}

/** Lets 30 seconds pass, and waits for the check that they start: its file requests take real time. */
async function tick(h, ms = 30 * 1000) {
  await h.tick(ms);
  await Promise.all(h.checksWhileRecording);
}

test('before a start the answer is for the asked capture mode, with the largest of the known devices', async (t) => {
  const h = createHarness(t);
  // Nothing is chosen yet: the stereo microphone and the desktop device with eight channels.
  const largest = { both: 384000 + 1536000 + 976000, mic: 384000 + 592000, desktop: 1536000 + 592000 };
  for (const [captureMode, rate] of [['mic-and-desktop', largest.both], ['mic-only', largest.mic], ['desktop-only', largest.desktop], [undefined, largest.both]]) {
    h.space.availableBytes = rate * 7200;
    assert.deepEqual(await h.ask({ captureMode }), { success: true, secondsLeft: 7200, level: null, sessionId: null }, captureMode);
  }
});

test('before a start the devices of the call count, and one that is not listed counts as not chosen', async (t) => {
  const h = createHarness(t);
  const largest = { mic: 384000, desktop: 1536000 };
  for (const [micId, loopbackId, mic, desktop] of [
    [0, 1, FORMATS.mic, FORMATS.desktop],
    ['0', '1', FORMATS.mic, FORMATS.desktop],
    [5, 6, largest.mic, largest.desktop],
    ['', '', largest.mic, largest.desktop],
    ['0 of another list', '1x', largest.mic, largest.desktop],
    [{}, [], largest.mic, largest.desktop],
    [0, undefined, FORMATS.mic, largest.desktop],
  ]) {
    h.space.availableBytes = (mic + desktop + 976000) * 7200;
    const { secondsLeft } = await h.ask({ captureMode: 'mic-and-desktop', micId, loopbackId }); // eslint-disable-line no-await-in-loop
    assert.equal(secondsLeft, 7200, JSON.stringify([micId, loopbackId]));
  }
});

test('Linux without desktop audio is counted with the microphone alone, until a device is chosen again', async (t) => {
  const h = createHarness(t);
  const ask = async (loopbackId) => (await h.ask({ captureMode: 'mic-and-desktop', micId: 0, loopbackId })).secondsLeft;
  // A whole recording without desktop audio, and back to idle.
  await h.check({ loopbackId: 'none' });
  await record(h, {}, { ...READY, bytesPerSecond: { mic: FORMATS.mic } });
  await h.close(1);
  h.space.availableBytes = PER_SECOND.both * 7200;
  assert.equal(await ask('none'), Math.floor(PER_SECOND.both * 7200 / PER_SECOND.mic));
  assert.equal(await ask(1), 7200);
});

test('without a device list the largest format is counted', async (t) => {
  const h = createHarness(t, { overrides: { getKnownDevices: () => null } });
  h.space.availableBytes = (2 * 1536000 + 976000) * 900;
  assert.deepEqual(await h.ask(), { success: true, secondsLeft: 900, level: 'warning', sessionId: null });
});

test('a bad capture mode is refused as for the calls beside it, and a missing request is the default mode', async (t) => {
  const h = createHarness(t);
  for (const captureMode of ['all', null, 5, {}]) {
    assert.deepEqual(await h.ask({ captureMode }), {
      success: false, code: 'INVALID_CAPTURE_MODE', message: 'Choose a valid recording capture mode.',
    });
  }
  assert.equal((await h.handlers['get-recording-time-left'](EVENT)).success, true);
});

test('the page reaches the call with nothing but the capture mode and the chosen devices', async (t) => {
  let api = null;
  const calls = [];
  const electron = require.resolve('electron');
  const kept = require.cache[electron];
  require.cache[electron] = {
    id: electron,
    exports: {
      contextBridge: { exposeInMainWorld: (_name, exposed) => { api = exposed; } },
      ipcRenderer: { invoke: async (...args) => { calls.push(args); }, on() {}, removeListener() {} },
    },
  };
  t.after(() => { require.cache[electron] = kept; if (!kept) delete require.cache[electron]; });
  require('../../src/preload');
  await api.getRecordingTimeLeft({ captureMode: 'mic-only', micId: '3', loopbackId: 'monitor', path: 'C:/' });
  await api.getRecordingTimeLeft();
  assert.deepEqual(calls, [
    ['get-recording-time-left', { captureMode: 'mic-only', micId: '3', loopbackId: 'monitor' }],
    ['get-recording-time-left', { captureMode: undefined, micId: undefined, loopbackId: undefined }],
  ]);
});

test('the call is for the window of the app only', async (t) => {
  const h = createHarness(t, { overrides: { assertTrustedRendererSender: () => { throw new Error('not trusted'); } } });
  await assert.rejects(h.ask(), /not trusted/);
  assert.equal(h.space.checks, 0);
});

test('space that is not known is no time and no level, before a start and while recording', async (t) => {
  const h = createHarness(t);
  const unknown = [{ availableBytes: -1 }, { availableBytes: NaN }, { availableBytes: undefined }, { fails: true }];
  for (const state of unknown) {
    Object.assign(h.space, { fails: false }, state);
    assert.deepEqual(await h.ask(), { ...NOT_KNOWN, sessionId: null });
  }
  await record(h);
  h.warnings.length = 0;
  for (const state of unknown) {
    Object.assign(h.space, { fails: false }, state);
    assert.deepEqual(await h.ask(), { ...NOT_KNOWN, sessionId: 1 });
    await tick(h);
  }
  assert.deepEqual([h.diskWarnings(), h.notifications], [[], []]);
  assert.deepEqual(h.warnings, [], 'no log line every 30 seconds');
});

test('while recording the answer has the session, the formats of the recorder and the length so far', async (t) => {
  const h = createHarness(t);
  const started = await record(h);
  assert.equal(started.value.sessionId, 1);
  h.space.availableBytes = PER_SECOND.both * 900;
  // The capture mode of the question does not matter now, not even a bad one.
  for (const captureMode of ['mic-only', 'all']) {
    assert.deepEqual(await h.ask({ captureMode }), { success: true, secondsLeft: 900, level: 'warning', sessionId: 1 });
  }
  h.recorded(600);
  // Ten recorded minutes need 976,000 bytes a second of Stop before anything else.
  h.space.availableBytes = 600 * 976000 + PER_SECOND.both * 300;
  assert.deepEqual(await h.ask(), { success: true, secondsLeft: 300, level: 'critical', sessionId: 1 });
});

/** A Stop that fails looks at the disk and at the capture first, and files are read outside the made-up clock. */
async function answered(h, stop) {
  const isLooking = () => !stop.settled || h.pendingTimeouts().includes(2000);
  for (const limit = performance.now() + 20_000; isLooking() && performance.now() < limit;) await flush();
  return stop;
}

test('the session is there when the start answers, and gone when stop, cancel or the recorder ended it', async (t) => {
  const ends = {
    stop: async (h) => { const stop = h.stop(); await h.write({ success: true, audioPath: h.audioFile('a.opus') }, h.procs.length); await h.close(0, h.procs.length); return stop; },
    'a stop that failed': async (h) => {
      const stop = h.stop();
      await h.close(1, h.procs.length);
      return answered(h, stop);
    },
    cancel: async (h) => { const cancel = h.cancel(); await h.write({ success: true, cancelled: true }, h.procs.length); await h.close(0, h.procs.length); return cancel; },
    'the recorder alone': async (h) => { await h.close(1, h.procs.length); return { settled: true }; },
  };
  const h = createHarness(t);
  let session = 0;
  for (const [name, end] of Object.entries(ends)) {
    session += 1;
    assert.equal((await record(h)).settled, true);
    assert.equal((await h.ask()).sessionId, session, name);
    assert.equal((await end(h)).settled, true, name);
    assert.equal((await h.ask()).sessionId, null, name);
    h.space.availableBytes = 0;
    h.restart();
    await tick(h);
    assert.deepEqual(h.diskWarnings(), [], `nothing after: ${name}`);
    h.space.availableBytes = 1000 * GB;
  }
});

test('an answer never speaks of a recording that ended while it was worked out', async (t) => {
  let release;
  let waits = false;
  const h = createHarness(t, {
    overrides: {
      checkDiskSpace: () => (waits ? new Promise((resolve) => { release = () => resolve({ availableBytes: 0 }); }) : Promise.resolve({ availableBytes: 0 })),
    },
  });
  await record(h);
  waits = true;
  const answer = h.ask();
  await flush();
  waits = false;
  await h.close(1);
  release();
  assert.equal((await answer).sessionId, null);

  // The check while recording ends quietly then.
  await record(h);
  h.warnings.length = 0;
  waits = true;
  await h.tick(30 * 1000);
  waits = false;
  await h.close(1, 2);
  release();
  await Promise.all(h.checksWhileRecording);
  assert.deepEqual(h.warnings.filter((line) => line.includes('disk-space monitor')), []);
});

test('a recording that writes less than its mode says is counted with what it writes', async (t) => {
  const h = createHarness(t);
  // Desktop audio failed at the start.
  await record(h, {}, { ...READY, desktopStatus: 'unavailable', bytesPerSecond: FORMATS });
  h.space.availableBytes = PER_SECOND.mic * 700;
  assert.equal((await h.ask()).secondsLeft, 700);
  await h.close(1, 1);

  await record(h, { captureMode: 'mic-only' }, { ...READY, bytesPerSecond: { mic: 192000 } });
  assert.equal((await h.ask()).secondsLeft, 700);
  await h.close(1, 2);

  // Desktop audio is lost after 100 seconds: Stop still needs space for those.
  await record(h);
  const folder = h.recorded(100);
  await h.write({ type: 'warning', code: 'DESKTOP_AUDIO_FAILED', message: 'Lost.' }, 3);
  h.space.availableBytes = 100 * 976000 + PER_SECOND.mic * 700;
  assert.equal((await h.ask()).secondsLeft, 700);
  fs.truncateSync(path.join(folder, 'mic_0001.pcm.part'), 200 * 192000);
  h.space.availableBytes = 200 * 592000 + 100 * 384000 + PER_SECOND.mic * 700;
  assert.equal((await h.ask()).secondsLeft, 700);
});

test('a recorder that does not say its formats keeps the figures from before the start', async (t) => {
  const h = createHarness(t);
  await h.check();
  for (const bytesPerSecond of [undefined, {}, { mic: -1 }, 'loud']) {
    await record(h, {}, { ...READY, bytesPerSecond });
    h.space.availableBytes = PER_SECOND.both * 1000;
    assert.equal((await h.ask()).secondsLeft, 1000);
    await h.close(1, h.procs.length);
  }
});

test('the formats arrive with the ready message of a countdown, before capture begins', async (t) => {
  const h = createHarness(t);
  const answer = h.start({ countdownMs: 3000 });
  await h.write(SAID);
  assert.equal((await h.ask()).sessionId, null);
  await h.tick(3000);
  await h.write({ type: 'event', event: 'capture_started', message: 'Recording started!' });
  assert.equal(answer.settled, true);
  h.recorded(0);
  h.space.availableBytes = PER_SECOND.both * 1000;
  assert.deepEqual(await h.ask(), { success: true, secondsLeft: 1000, level: 'warning', sessionId: 1 });
});

test('a length that cannot be read is not known, and then the fixed limits decide the warning', async (t) => {
  const h = createHarness(t);
  await h.record({}, SAID); // No capture folder.
  Object.assign(h.space, { availableBytes: 1000, availableGB: '0.00', level: 'critical', warning: 'Less than 2 GB is available.' });
  assert.deepEqual(await h.ask(), { ...NOT_KNOWN, sessionId: 1 });
  await tick(h);
  assert.deepEqual(h.diskWarnings().map(({ level, secondsLeft, message }) => [level, secondsLeft, message]), [
    ['critical', null, 'Less than 2 GB is available.'],
  ]);
});

test('the check while recording runs every 30 seconds and tells each worse level once, in time', async (t) => {
  const h = createHarness(t);
  await record(h);
  const left = async (seconds) => { h.space.availableBytes = PER_SECOND.both * seconds; await tick(h); };

  h.space.availableBytes = PER_SECOND.both * 3010;
  await h.tick(29 * 1000);
  assert.equal(h.space.checks, 0);
  h.restart();
  await tick(h, 1000);
  await tick(h);
  await tick(h);
  assert.equal(h.space.checks, 3);
  const low = 'Storage is running low. About 50 minutes left.';
  assert.deepEqual(h.diskWarnings(), [{
    type: 'disk_space', level: 'warning', code: 'DISK_SPACE_LOW', message: low, secondsLeft: 3010, availableBytes: h.space.availableBytes, availableGB: '931.32', sessionId: 1,
  }]);
  assert.deepEqual(h.notifications, [{ title: 'AvaNevis storage is running low', body: low }]);
  // The page writes the warning in its log. The same text as progress would stand there twice.
  assert.deepEqual(h.payloads('recording-progress'), []);

  await left(250);
  const full = 'Storage is almost full. About 4 minutes left. If storage runs out, the recording ends early or cannot be saved. The audio so far stays on this computer.';
  const [, critical] = h.diskWarnings();
  assert.deepEqual([critical.level, critical.code, critical.message, critical.secondsLeft], ['critical', 'DISK_SPACE_CRITICAL', full, 250]);
  assert.deepEqual(h.notifications[1], { title: 'AvaNevis storage is almost full', body: full });
  await left(200);
  assert.equal(h.diskWarnings().length, 2);

  // Better, but still low: nothing is said. Worse again: it is.
  await left(3000);
  assert.equal(h.diskWarnings().length, 2);
  await left(240);
  assert.equal(h.diskWarnings().length, 3);
  // Not known in between is no better.
  await left(NaN);
  await left(240);
  assert.equal(h.diskWarnings().length, 3);
  await left(9000);
  await left(3000);
  assert.deepEqual(h.diskWarnings().map(({ level }) => level), ['warning', 'critical', 'critical', 'warning']);
  assert.equal(h.state().published, 'recording', 'and the recording goes on');
});

test('time left that wavers around a limit is told once', async (t) => {
  for (const [name, below, above, level] of [
    ['the limit of the warning', 59.5, 60.5, 'warning'],
    ['the limit of the warning, just inside the margin', 59.5, 75, 'warning'],
    ['the critical limit', 9.5, 10.5, 'critical'],
    ['the critical limit, just inside the margin', 9.5, 15, 'critical'],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const h = createHarness(t2);
      await record(h);
      for (let check = 0; check < 10; check += 1) {
        h.space.availableBytes = PER_SECOND.both * 60 * (check % 2 ? above : below);
        await tick(h); // eslint-disable-line no-await-in-loop
      }
      assert.deepEqual(h.diskWarnings().map((warning) => warning.level), [level]);
      assert.equal(h.notifications.length, 1);
    });
  }
});

test('the answers for a running recording hold the level as the warnings do, and those before a start do not', async (t) => {
  const h = createHarness(t);
  const ask = async (seconds) => { h.space.availableBytes = PER_SECOND.both * seconds; const { secondsLeft, level } = await h.ask({ captureMode: 'mic-and-desktop', micId: 0, loopbackId: 1 }); return [secondsLeft, level]; };
  assert.deepEqual([await ask(590), await ask(610)], [[590, 'critical'], [610, 'warning']], 'nothing runs yet');
  await record(h);
  assert.deepEqual(await ask(610), [610, 'warning'], 'nothing is held from before the start');
  for (const seconds of [590, 610, 590, 610, 590, 900]) assert.deepEqual(await ask(seconds), [seconds, 'critical']); // eslint-disable-line no-await-in-loop
  // The page shows the alert now, so main tells it too, once.
  await tick(h);
  await tick(h);
  assert.deepEqual([h.diskWarnings().map(({ level }) => level), h.notifications.length], [['critical'], 1]);
  assert.deepEqual(await ask(-1), [null, null], 'a time that is not known has no level');
  assert.deepEqual(await ask(610), [610, 'critical'], 'and forgets nothing');
  for (const [seconds, level] of [[901, 'warning'], [610, 'warning'], [4500, 'warning'], [4501, null], [3601, null]]) {
    assert.deepEqual(await ask(seconds), [seconds, level]); // eslint-disable-line no-await-in-loop
  }
  await ask(590);
  await h.close(1);
  await record(h);
  assert.deepEqual(await ask(610), [610, 'warning'], 'nor from an older recording');
});

test('a check that cannot tell the time left does not forget what was told', async (t) => {
  const h = createHarness(t);
  await record(h);
  h.space.availableBytes = PER_SECOND.both * 300;
  await tick(h);
  // For one check the capture folder cannot be read, and the fixed limits see plenty of space.
  const folder = h.recorded(0);
  fs.renameSync(folder, `${folder}.away`);
  Object.assign(h.space, { availableBytes: 20 * GB, level: null });
  assert.equal((await h.ask()).secondsLeft, null);
  await tick(h);
  fs.renameSync(`${folder}.away`, folder);
  h.space.availableBytes = PER_SECOND.both * 300;
  await tick(h);
  assert.deepEqual(h.diskWarnings().map(({ level }) => level), ['critical']);
  assert.equal(h.notifications.length, 1);
});

test('no storage message comes once Stop has begun', async (t) => {
  const h = createHarness(t);
  await record(h);
  h.space.availableBytes = 0;
  const stop = h.stop();
  await tick(h);
  assert.deepEqual(h.diskWarnings(), []);
  assert.ok(h.notifications.every(({ title }) => !/storage/i.test(title)));
  await h.close(1);
  await answered(h, stop);
});

test('a volume that does not answer holds back neither the checks before a start nor the time left', async (t) => {
  const asked = [];
  const device = createDeviceIpc({
    app: { getPath: () => os.tmpdir() },
    path,
    fs: { ...fs, existsSync: () => true, promises: { ...fs.promises, access: async () => {} } },
    statfs: () => new Promise((resolve) => { asked.push(resolve); }),
    logWarn: () => {},
  });
  let folderReads = 0;
  const readdir = (...args) => { folderReads += 1; return fs.promises.readdir(...args); };
  const h = createHarness(t, {
    overrides: { checkDiskSpace: device.checkDiskSpace, fs: { ...fs, promises: { ...fs.promises, readdir } } },
  });
  const settle = async (call) => {
    const state = { settled: false };
    call.then((value) => { Object.assign(state, { settled: true, value }); });
    await flush();
    return state;
  };
  const idle = await settle(h.ask());
  await h.tick(1000);
  const before = await settle(h.check());
  await h.tick(1000);
  assert.deepEqual([idle.value, before.settled], [{ ...NOT_KNOWN, sessionId: null }, false]);
  await h.tick(1000);
  assert.deepEqual([before.value.canStart, before.value.warnings], [true, []]);
  await record(h);
  const during = await settle(h.ask());
  await h.tick(2000);
  assert.deepEqual(during.value, { ...NOT_KNOWN, sessionId: 1 });
  assert.deepEqual([asked.length, folderReads], [1, 0], 'one request, however many wait, and none for its folders');

  // The volume answers again. That answer is old, so the next question asks anew.
  asked[0]({ bavail: 1, bsize: 1 });
  await flush();
  const after = h.ask();
  await flush();
  asked[1]({ bavail: PER_SECOND.both, bsize: 900 });
  assert.equal((await after).secondsLeft, 900);
  assert.equal(h.pendingTimeouts().includes(2000), false);
});

test('the checks before a start warn by the time left, and never refuse the start for it', async (t) => {
  const h = createHarness(t);
  const warned = async (seconds, options) => {
    h.space.availableBytes = seconds;
    const report = await h.check(options);
    assert.equal(report.canStart, true);
    return report.warnings;
  };
  Object.assign(h.space, { availableGB: '1.23' });
  const warning = ['Only 1.23 GB free in the recordings folder. Recording and saving may fail.'];
  assert.deepEqual(await warned(PER_SECOND.both * 3600), []);
  assert.deepEqual(await warned(PER_SECOND.both * 3600 - 1), warning);
  assert.deepEqual(await warned(PER_SECOND.mic * 3600, { captureMode: 'mic-only' }), []);
  assert.deepEqual(await warned(0), warning);
  // The fixed limits would warn here. The time says that there is enough.
  Object.assign(h.space, { level: 'warning', warning: 'Less than 10 GB is available.' });
  assert.deepEqual(await warned(PER_SECOND.mic * 3600, { captureMode: 'mic-only' }), []);
  Object.assign(h.space, { level: null, warning: null, availableGB: null });
  assert.deepEqual(await warned(-1), []);
});

test('a volume that stops answering after it named the files holds one request, whoever asks', async (t) => {
  const waiting = [];
  let hangs = true;
  let readCount = 0;
  const promises = {
    ...fs.promises,
    readdir: async () => { readCount += 1; return [0, 1, 2, 3, 4].map((number) => `mic_000${number}.pcm.part`); },
    stat: () => (hangs ? new Promise((resolve, reject) => { waiting.push({ resolve, reject }); }) : Promise.resolve({ size: 1 })),
  };
  const h = createHarness(t, { overrides: { fs: { ...fs, promises } } });
  await record(h);
  const askTwice = async () => {
    const answers = [];
    for (let asked = 0; asked < 2; asked += 1) h.ask().then((value) => { answers.push(value); });
    await flush();
    await h.tick(2000);
    assert.deepEqual(answers, Array(2).fill({ ...NOT_KNOWN, sessionId: 1 }));
  };
  await askTwice();
  await askTwice();
  assert.deepEqual([readCount, waiting.length], [1, 1]);
  waiting[0].reject(new Error('EIO'));
  await flush();
  await askTwice();
  assert.deepEqual([readCount, waiting.length], [2, 2], 'a new read, again with one request');
  hangs = false;
  waiting[1].resolve({ size: 1 });
  await flush();
  assert.ok((await h.ask()).secondsLeft > 0, 'it is known again when the volume answers');
});

test('a volume that stops answering while recording holds one read of the capture files, and every question is answered', async (t) => {
  const waiting = [];
  let hangs = true;
  const readdir = (...args) => (hangs ? new Promise((resolve) => { waiting.push(resolve); }) : fs.promises.readdir(...args));
  const h = createHarness(t, { overrides: { fs: { ...fs, promises: { ...fs.promises, readdir } } } });
  await record(h);
  for (let asked = 0; asked < 6; asked += 1) {
    let answer = null;
    h.ask().then((value) => { answer = value; });
    // eslint-disable-next-line no-await-in-loop
    await flush();
    // eslint-disable-next-line no-await-in-loop
    await h.tick(2000);
    assert.deepEqual(answer, { ...NOT_KNOWN, sessionId: 1 });
  }
  await h.tick(30 * 1000);
  await h.tick(2000);
  await Promise.all(h.checksWhileRecording);
  assert.deepEqual([waiting.length, h.state().published], [1, 'recording']);
  assert.deepEqual(h.log.filter((line) => /kill|stdin/.test(line)), []);
  hangs = false;
  waiting[0]([]);
  await flush();
  assert.ok((await h.ask()).secondsLeft > 0, 'it is known again when the volume answers');
});
