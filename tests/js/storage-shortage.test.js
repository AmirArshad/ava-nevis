'use strict';

/** What a failed recording says about full storage, through the real recorder service and real files. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { getQuitInterceptState } = require('../../src/main-process-helpers');
const { createStartHarness, flush } = require('./recorder-start-harness');

const SECONDS = 100;
const MIC = { sampleRate: 48000, channels: 1, dtype: '<i2' };
const DESKTOP = { sampleRate: 44100, channels: 2, dtype: '<f4' };
/** What Stop writes: each source as 48 kHz stereo float, the mix as 48 kHz stereo PCM and the Opus file. */
const NORMALIZED = SECONDS * 384000;
const SAVED = SECONDS * 208000;
const FAILED = { success: false, code: 'CAPTURE_FINALIZE_FAILED', message: 'Could not save.' };
const FIELDS = ['storageFull', 'audioSafe', 'bytesToFree'];

const frameBytes = ({ channels, dtype }) => channels * (dtype === '<i2' ? 2 : 4);
const fieldsOf = (answer) => Object.fromEntries(Object.entries(answer).filter(([key]) => FIELDS.includes(key)));

/** Waits for file requests, which end outside the made-up clock. */
async function until(condition) {
  const limit = performance.now() + 20_000;
  while (!condition()) {
    assert.ok(performance.now() < limit, 'it never happened');
    await flush(); // eslint-disable-line no-await-in-loop
  }
}

function createHarness(t, { availableBytes = 0, overrides = {} } = {}) {
  const disk = { availableBytes, checks: 0 };
  let workflow = null;
  const h = createStartHarness(t, {
    overrides: {
      checkDiskSpace: async () => {
        disk.checks += 1;
        if (disk.fails) throw new Error('no answer');
        if (disk.hangs) await (disk.waitFor || new Promise(() => {}));
        return { success: true, availableBytes: disk.availableBytes, level: null, ...(disk.isLate && { isLate: true }) };
      },
      getQuitWorkflowPromise: () => workflow,
      setQuitWorkflowPromise: (value) => { workflow = value; },
      ...overrides,
    },
  });
  h.disk = disk;
  h.folder = (number = h.spawned.length) => {
    const { args } = h.spawned[number - 1];
    return args[args.indexOf('--output') + 1].replace(/\.wav$/, '.capture');
  };
  /** The capture that the newest recorder leaves behind. Its files have their length, but no content. */
  h.capture = ({ tracks = { mic: MIC, desktop: DESKTOP }, seconds = {}, missingBytes = 0, half = {}, manifest = {} } = {}) => {
    const folder = h.folder();
    fs.mkdirSync(folder, { recursive: true });
    const sized = (name, size) => {
      fs.closeSync(fs.openSync(path.join(folder, name), 'w'));
      fs.truncateSync(path.join(folder, name), size);
    };
    const listed = Object.fromEntries(Object.entries(tracks).map(([name, track]) => {
      const committedFrames = track.sampleRate * (seconds[name] ?? SECONDS);
      const segments = [`${name}_0000.pcm.part`, `${name}_0001.pcm.part`];
      const size = committedFrames * frameBytes(track);
      sized(segments[0], size / 2);
      sized(segments[1], size / 2 - (name === 'desktop' ? missingBytes : 0));
      return [name, { ...track, firstFrameMonotonicNs: null, committedFrames, segments }];
    }));
    for (const [name, size] of Object.entries(half)) sized(name, size);
    fs.writeFileSync(path.join(folder, 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify({
      schemaVersion: 1,
      state: 'error',
      outputStem: path.basename(folder, '.capture'),
      startedAtMonotonicNs: 1798254285830916096,
      startedAtIso: '2026-12-26T03:04:45.000Z',
      processingProfile: 'linux-v1',
      primaryTrack: 'mic',
      ...(tracks.desktop && tracks.mic ? { includeDesktop: true } : {}),
      tracks: listed,
      ...manifest,
    }));
    return folder;
  };
  /** A Stop that the recorder answers with `result`. */
  h.failStop = async (result = FAILED) => {
    const number = h.procs.length;
    const stop = h.stop();
    await h.write(result, number);
    await h.close(1, number);
    await until(() => stop.settled);
    return stop.value;
  };
  /** The recorder ends by itself, as on a volume that fills. */
  h.endAlone = async (result = FAILED) => {
    const before = h.payloads('recording-failed').length;
    await h.write(result, h.procs.length);
    await h.close(1, h.procs.length);
    await until(() => h.payloads('recording-failed').length > before);
    return h.payloads('recording-failed').at(-1);
  };
  return h;
}

/** Both ways a recording fails to be saved. */
const WAYS = { 'a Stop that fails': 'failStop', 'a recorder that ends alone': 'endAlone' };

/** Runs one capture and one state of the disk through both ways, and compares the fields. */
async function checkBothWays(t, name, { disk = {}, capture }, expected) {
  for (const [way, run] of Object.entries(WAYS)) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(`${name}: ${way}`, async (t2) => {
      const h = createHarness(t2);
      Object.assign(h.disk, disk);
      await h.record();
      if (capture !== null) h.capture(capture);
      assert.deepEqual(fieldsOf(await h[run]()), expected);
    });
  }
}

test('a Stop on a full disk says that the audio is safe and how much to free, beside what it said before', async (t) => {
  const h = createHarness(t, { availableBytes: 5_000_000 });
  await h.record();
  h.capture();
  assert.deepEqual(await h.failStop(), {
    ...FAILED, duration: undefined, desktopDiagnostics: undefined,
    storageFull: true, audioSafe: true, bytesToFree: 2 * NORMALIZED + SAVED - 5_000_000,
  });
  assert.deepEqual(h.payloads('recording-failed'), []);
});

test('a volume that fills while recording says the same with the failure, and the messages keep their order', async (t) => {
  const h = createHarness(t, { availableBytes: 5_000_000 });
  await h.record();
  h.capture();
  h.restart();
  const help = 'The recording process stopped unexpectedly. Start a new recording when ready.';
  assert.deepEqual(await h.endAlone(), {
    sessionId: 1, code: 'RECORDER_EXITED', message: FAILED.message, help,
    storageFull: true, audioSafe: true, bytesToFree: 2 * NORMALIZED + SAVED - 5_000_000,
  });
  assert.deepEqual(h.payloads('recording-warning'), [{
    type: 'recorder_exited', code: 'RECORDER_EXITED', message: FAILED.message, help, level: 'error', sessionId: 1,
  }]);
  assert.deepEqual(h.log.slice(-2), ['send recording-warning', 'send recording-failed']);
  assert.deepEqual(h.pendingTimeouts(), []);
});

test('the space to free leaves out what the next try overwrites, and counts the sources that go into the file', async (t) => {
  const full = (bytesToFree) => ({ storageFull: true, audioSafe: true, bytesToFree });
  await checkBothWays(t, 'half-finished files', {
    capture: { half: { 'normalized_mic.f32.part': NORMALIZED, 'normalized_desktop.f32.part': 1001, 'final.pcm.tmp': 0, 'other.tmp': 9000 } },
  }, full(NORMALIZED + SAVED - 1001));
  await checkBothWays(t, 'the microphone alone', { capture: { tracks: { mic: MIC } } }, full(NORMALIZED + SAVED));
  await checkBothWays(t, 'desktop audio alone', {
    capture: { tracks: { desktop: DESKTOP }, manifest: { primaryTrack: 'desktop' } },
  }, full(NORMALIZED + SAVED));
  await checkBothWays(t, 'desktop audio that is left out', {
    capture: { manifest: { includeDesktop: false, keepDesktopTrack: true }, half: { 'normalized_desktop.f32.part': 5000 } },
  }, full(NORMALIZED + SAVED));
  await checkBothWays(t, 'desktop audio that was lost half way', { capture: { seconds: { desktop: 50 } } }, full(1.5 * NORMALIZED + SAVED));
});

test('a failure with enough space says nothing about storage', async (t) => {
  const need = 2 * NORMALIZED + SAVED;
  await checkBothWays(t, 'plenty', { disk: { availableBytes: 1e12 }, capture: {} }, {});
  await checkBothWays(t, 'just enough', { disk: { availableBytes: need }, capture: {} }, {});
  await checkBothWays(t, 'enough with the half-finished files', {
    disk: { availableBytes: need - 1000 }, capture: { half: { 'final.pcm.tmp': 1000 } },
  }, {});
  await checkBothWays(t, 'one byte short', { disk: { availableBytes: need - 1 }, capture: {} }, { storageFull: true, audioSafe: true, bytesToFree: 1 });
});

test('when the mix was made and only the WAV in place of the Opus file did not fit, its size counts', async (t) => {
  const mix = SECONDS * 192000 + 44;
  const opus = SAVED - SECONDS * 192000;
  const half = { 'normalized_mic.f32.part': NORMALIZED, 'normalized_desktop.f32.part': NORMALIZED, 'final.pcm.tmp': mix };
  const full = (bytesToFree) => ({ storageFull: true, audioSafe: true, bytesToFree });
  await checkBothWays(t, 'space for the Opus file only', { disk: { availableBytes: opus + 10 }, capture: { half } }, full(mix - opus - 10));
  await checkBothWays(t, 'one byte short', { disk: { availableBytes: mix - 1 }, capture: { half } }, full(1));
  await checkBothWays(t, 'space for the WAV too', { disk: { availableBytes: mix }, capture: { half } }, {});
  // Not even the Opus file fitted, so that is what the next try needs.
  await checkBothWays(t, 'no space for the Opus file', { disk: { availableBytes: 1000 }, capture: { half } }, full(opus - 44 - 1000));
  // Something else stopped the save before the file was made.
  await checkBothWays(t, 'half a mix', {
    disk: { availableBytes: mix / 2 + opus + 100 }, capture: { half: { ...half, 'final.pcm.tmp': mix / 2 } },
  }, {});
});

test('what is not known is neither full nor safe', async (t) => {
  for (const [name, disk] of Object.entries({
    'free space -1': { availableBytes: -1 },
    'free space NaN': { availableBytes: NaN },
    'no free space in the answer': { availableBytes: undefined },
    'free space as text': { availableBytes: '0' },
    'a check that fails': { fails: true },
    'an answer from before the recording ended': { isLate: true },
  })) {
    await checkBothWays(t, name, { disk, capture: {} }, {}); // eslint-disable-line no-await-in-loop
  }
  const track = { ...MIC, committedFrames: 4800000, segments: ['mic_0000.pcm.part'] };
  for (const [name, capture] of Object.entries({
    'no capture folder': null,
    'a manifest that is cut off': { manifest: '{"schemaVersion": 1, "state": "err' },
    'a manifest that is no object': { manifest: 'null' },
    'a newer manifest': { manifest: { schemaVersion: 2 } },
    'a manifest without tracks': { manifest: { tracks: null } },
    'an empty list of tracks': { manifest: { tracks: {} } },
    'a track without its length': { manifest: { tracks: { mic: { ...track, committedFrames: undefined } } } },
    'a track without its rate': { manifest: { tracks: { mic: { ...track, sampleRate: 0 } } } },
    'a track in a format that is not known': { manifest: { tracks: { mic: { ...track, dtype: '<f8' } } } },
    'a track with a file outside the capture': { manifest: { tracks: { mic: { ...track, segments: ['../a.pcm.part'] } } } },
    'a main track that is missing': { manifest: { primaryTrack: 'desktop', tracks: { mic: track } } },
    'a main track that is not known': { manifest: { primaryTrack: 'toString' } },
    'no processing profile': { manifest: { processingProfile: null } },
    // A next try saves none of these, so there is nothing to free space for.
    'a discarded capture': { manifest: { state: 'discarded' } },
    'a capture that is already saved': { manifest: { state: 'complete' } },
    'a state that is not known': { manifest: { state: 'paused' } },
    'no committed audio': { seconds: { mic: 0, desktop: 0 } },
  })) {
    await checkBothWays(t, name, { capture }, {}); // eslint-disable-line no-await-in-loop
  }
});

test('audio that is not all there is never called safe', async (t) => {
  await checkBothWays(t, 'one byte short', { capture: { missingBytes: 1 } }, {
    storageFull: true, audioSafe: false, bytesToFree: 2 * NORMALIZED + SAVED,
  });
  for (const [way, run] of Object.entries(WAYS)) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(`a file is gone: ${way}`, async (t2) => {
      const h = createHarness(t2);
      await h.record();
      fs.unlinkSync(path.join(h.capture(), 'mic_0001.pcm.part'));
      assert.deepEqual(fieldsOf(await h[run]()), { storageFull: true, audioSafe: false, bytesToFree: 2 * NORMALIZED + SAVED });
    });
  }
});

test('a half-finished file whose size cannot be read leaves the shortage unknown', async (t) => {
  const stat = async (file) => {
    if (path.basename(file) === 'final.pcm.tmp') throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return fs.promises.stat(file);
  };
  const h = createHarness(t, { overrides: { fs: { ...fs, promises: { ...fs.promises, stat } } } });
  await h.record();
  h.capture();
  assert.deepEqual(fieldsOf(await h.failStop()), {});
});

test('a volume that does not answer holds the failure back for two seconds at most', async (t) => {
  await t.test('Stop', async (t2) => {
    const h = createHarness(t2);
    await h.record();
    h.capture();
    h.disk.hangs = true;
    const stop = h.stop();
    await h.write(FAILED);
    await h.close(1);
    assert.equal(stop.settled, false);
    await h.tick(2000);
    assert.equal(stop.settled, true);
    assert.deepEqual([stop.value.code, fieldsOf(stop.value)], [FAILED.code, {}]);
    assert.deepEqual(h.pendingTimeouts(), []);
  });
  await t.test('a recorder that ends alone', async (t2) => {
    const h = createHarness(t2);
    await h.record();
    h.capture();
    h.disk.hangs = true;
    await h.write(FAILED);
    await h.close(1);
    assert.deepEqual(h.payloads('recording-failed'), []);
    await h.tick(2000);
    assert.deepEqual(h.payloads('recording-failed').map((failure) => [failure.code, fieldsOf(failure)]), [['RECORDER_EXITED', {}]]);
    assert.deepEqual(h.pendingTimeouts(), []);
  });
});

test('an answer that has a recording, or none to save, asks for nothing', async (t) => {
  const kept = (h) => ({ outputPath: h.audioFile('kept.opus'), duration: 3 });
  for (const [name, getResult] of Object.entries({
    'a saved recording': (h) => ({ success: true, ...kept(h) }),
    'a recording saved with errors': (h) => ({ ...FAILED, ...kept(h) }),
    'a discard': () => ({ success: true, cancelled: true }),
  })) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const h = createHarness(t2);
      await h.record();
      h.capture();
      assert.deepEqual(fieldsOf(await h.failStop(getResult(h))), {});
      assert.equal(h.disk.checks, 0);
    });
  }
  await t.test('a recording that History refused', async (t2) => {
    const h = createHarness(t2, { overrides: { addMeetingToHistory: async () => { throw new Error('locked'); } } });
    await h.record();
    h.capture();
    assert.deepEqual(fieldsOf(await h.endAlone({ success: true, ...kept(h) })), {});
    assert.equal(h.disk.checks, 0);
  });
});

test('a failure speaks of its own capture when the next recording has already begun', async (t) => {
  for (const [way, isStop] of [['Stop', true], ['a recorder that ends alone', false]]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(way, async (t2) => {
      const h = createHarness(t2);
      let answerDisk = null;
      await h.record();
      h.capture({ tracks: { mic: MIC } });
      h.disk.hangs = true;
      h.disk.waitFor = new Promise((resolve) => { answerDisk = resolve; });
      const stop = isStop ? h.stop() : null;
      await h.write(FAILED);
      await h.close(1);
      await h.tick(1000);
      await h.record();
      assert.notEqual(h.folder(1), h.folder(2));
      h.capture({ seconds: { mic: 5, desktop: 5 } });
      const running = h.state();
      answerDisk();
      await until(() => (isStop ? stop.settled : h.payloads('recording-failed').length > 0));
      const failure = isStop ? stop.value : h.payloads('recording-failed')[0];
      if (!isStop) assert.equal(failure.sessionId, 1);
      assert.deepEqual(fieldsOf(failure), { storageFull: true, audioSafe: true, bytesToFree: NORMALIZED + SAVED });
      assert.deepEqual(h.state(), running);
    });
  }
});

const LATE = { success: false, code: 'RECORDER_EXITED', message: FAILED.message, storageFull: true, audioSafe: true, bytesToFree: 2 * NORMALIZED + SAVED };
const WORDS = 'Recording not saved. The audio is safe on this computer. Free about 100 MB, then recover it.';

test('a Stop that comes just after the recorder has ended gets that failure, and the user is told once', async (t) => {
  await t.test('while its end is looked at', async (t2) => {
    const h = createHarness(t2);
    await h.record();
    h.capture();
    let answerDisk = null;
    h.disk.hangs = true;
    h.disk.waitFor = new Promise((resolve) => { answerDisk = resolve; });
    await h.write(FAILED);
    await h.close(1);
    const stop = h.stop();
    await flush();
    assert.equal(stop.settled, false);
    answerDisk();
    await until(() => stop.settled);
    assert.deepEqual(stop.value, LATE);
    assert.equal(h.payloads('recording-failed').length, 1);
    assert.deepEqual(h.notifications, [{ title: 'AvaNevis stopped recording', body: WORDS }]);
  });
  // The page can press Stop before it hears of the failure, and then ignores the failure.
  await t.test('after its end was sent', async (t2) => {
    const h = createHarness(t2);
    await h.record();
    h.capture();
    await h.endAlone();
    const stop = h.stop();
    await until(() => stop.settled);
    assert.deepEqual(stop.value, LATE);
    assert.equal(h.notifications.length, 1);
    // The answer does not outlive the start of the next recording.
    await h.record();
    assert.equal(h.rawState.endedRecordingSave, null);
  });
  // Without a shortage the notification gives the plain reason of the code. The stop keeps the recorder's text for the log.
  const unplugged = { success: false, code: 'RECORDER_EXITED', message: 'Microphone was unplugged.' };
  const toldOnce = [{ title: 'AvaNevis stopped recording', body: 'The recorder stopped unexpectedly. Open AvaNevis to see the result.' }];
  await t.test('without a shortage, while its end is looked at', async (t2) => {
    const h = createHarness(t2, { availableBytes: 1e12 });
    await h.record();
    h.capture();
    h.disk.hangs = true;
    await h.write({ ...FAILED, message: unplugged.message });
    await h.close(1);
    const stop = h.stop();
    await flush();
    assert.deepEqual([stop.settled, h.payloads('recording-failed')], [false, []]);
    await h.tick(2000);
    assert.deepEqual([stop.value, h.notifications], [unplugged, toldOnce]);
    assert.deepEqual(h.pendingTimeouts(), []);
  });
  await t.test('without a shortage, after its end was sent', async (t2) => {
    const h = createHarness(t2, { availableBytes: 1e12 });
    await h.record();
    h.capture();
    await h.endAlone({ ...FAILED, message: unplugged.message });
    const stop = h.stop();
    await until(() => stop.settled);
    assert.deepEqual([stop.value, h.notifications], [unplugged, toldOnce]);
  });
});

test('a Stop between the last word of a recorder and its end gets the shortage, and otherwise fails with that word', async (t) => {
  for (const [availableBytes, isFull] of [[0, true], [1e12, false]]) {
    for (const code of [0, 1]) {
      // eslint-disable-next-line no-await-in-loop
      await t.test(`exit code ${code}, ${isFull ? 'full' : 'enough space'}`, async (t2) => {
        const h = createHarness(t2, { availableBytes });
        await h.record();
        h.capture();
        await h.write(FAILED);
        const stop = h.stop();
        await h.close(code);
        await until(() => stop.settled);
        if (isFull) {
          assert.deepEqual([stop.value.code, stop.value.message, fieldsOf(stop.value)], [FAILED.code, FAILED.message, fieldsOf(LATE)]);
        } else {
          assert.equal(stop.error.message, FAILED.message);
        }
        assert.equal(h.notifications.length, 1);
      });
    }
  }
});

test('a Stop whose recorder ends without a word gets the shortage, and otherwise fails as before', async (t) => {
  const NO_FILE = 'Recording completed but output file not found.';
  const CRASHED = 'Recording stopped with exit code 1: MemoryError\n';
  for (const [name, { code = 1, disk = {}, capture = {}, printed = '', expected }] of Object.entries({
    'full': { expected: { storageFull: true, audioSafe: true } },
    'full, exit code 0': { code: 0, expected: { storageFull: true, audioSafe: true } },
    'full, half a result': { printed: '{"success": fal', expected: { storageFull: true, audioSafe: true } },
    'full, and the audio is not whole': { capture: { missingBytes: 1 }, expected: { storageFull: true, audioSafe: false } },
    'enough space': { disk: { availableBytes: 1e12 }, expected: null },
    'a disk that does not say': { disk: { fails: true }, expected: null },
    'a late answer of the disk': { disk: { isLate: true }, expected: null },
    'no capture': { capture: null, expected: null },
    'a manifest that cannot be read': { capture: { manifest: '{' }, expected: null },
    'a capture that is already saved': { capture: { manifest: { state: 'complete' } }, expected: null },
    'a discarded capture': { capture: { manifest: { state: 'discarded' } }, expected: null },
  })) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const h = createHarness(t2);
      Object.assign(h.disk, disk);
      await h.record();
      if (capture) h.capture(capture);
      const stop = h.stop();
      h.procs[0].stderr.write('MemoryError\n');
      if (printed) await h.write(printed);
      await flush();
      await h.close(code);
      await until(() => stop.settled);
      const message = code === 0 ? NO_FILE : CRASHED;
      if (expected) {
        assert.deepEqual([stop.value.success, stop.value.code, stop.value.message], [false, 'RECORDER_EXITED', message], 'the reason stays beside it');
        const { bytesToFree, ...flags } = fieldsOf(stop.value);
        assert.deepEqual(flags, expected);
        assert.ok(bytesToFree > 0);
      } else {
        assert.equal(stop.value, undefined);
        assert.equal(stop.error.message, message);
      }
      assert.equal(h.notifications.length, 1);
    });
  }
  await t.test('a disk that hangs holds the failure back for 2 seconds at most', async (t2) => {
    const h = createHarness(t2);
    await h.record();
    h.capture();
    const stop = h.stop();
    h.disk.hangs = true;
    await h.close(1);
    await h.tick(1999);
    assert.equal(stop.settled, false);
    await h.tick(1);
    assert.match(stop.error.message, /^Recording stopped with exit code 1/);
    assert.deepEqual(h.pendingTimeouts(), []);
  });
  await t.test('a Stop that saves its audio asks no disk', async (t2) => {
    const h = createHarness(t2);
    await h.record();
    const { checks } = h.disk;
    const stop = h.stop();
    const audioPath = h.folder().replace(/\.capture$/, '.opus');
    fs.mkdirSync(path.dirname(audioPath), { recursive: true });
    fs.writeFileSync(audioPath, 'sound');
    await h.write({ success: true, audioPath, duration: 1 });
    await h.close(1);
    assert.equal(stop.value.audioPath, audioPath);
    assert.equal(h.disk.checks, checks);
  });
});

test('the system notification has the words of the notice for a shortage, and otherwise what it had', async (t) => {
  const help = 'AvaNevis checks whether its audio can be recovered. Open AvaNevis to see the result.';
  for (const [name, run, title, usual] of [
    ['a Stop that fails', 'failStop', 'AvaNevis could not save the recording', help],
    ['a recorder that ends alone', 'endAlone', 'AvaNevis stopped recording', 'The recorder stopped unexpectedly. Open AvaNevis to see the result.'],
  ]) {
    for (const [state, availableBytes, capture, body] of [
      ['full', 0, {}, WORDS],
      ['full, and the audio is not whole', 0, { missingBytes: 1 }, 'Recording not saved. Storage is full.'],
      ['enough space', 1e12, {}, usual],
      ['not known', -1, {}, usual],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await t.test(`${name}: ${state}`, async (t2) => {
        const h = createHarness(t2, { availableBytes });
        await h.record();
        h.capture(capture);
        await h[run]({ ...FAILED, message: 'Broken pipe' });
        assert.deepEqual(h.notifications, [{ title, body }]);
      });
    }
  }
});

test('a quit that is called off passes on what its Stop found', async (t) => {
  const h = createHarness(t);
  await h.record();
  h.capture();
  const done = h.service.handleQuitDuringRecording(getQuitInterceptState(h.service.getQuitInterceptInputs()));
  await h.tick(60_000);
  await h.write(FAILED);
  await h.close(1);
  await done;
  assert.deepEqual(h.payloads('recording-failed'), [{
    sessionId: 1, code: 'RECORDING_STOP_NO_AUDIO', message: FAILED.message,
    storageFull: true, audioSafe: true, bytesToFree: 2 * NORMALIZED + SAVED,
  }]);
  assert.deepEqual(h.notifications, [{ title: 'AvaNevis stopped recording', body: WORDS }]);
});

test('a Stop that still looks at the disk is a stop in progress for a quit and for a second Stop', async (t) => {
  const questions = [];
  const h = createHarness(t, { overrides: { dialog: { showMessageBox: async (options) => { questions.push(options); return { response: 0 }; } } } });
  await h.record();
  h.capture();
  const stop = h.stop();
  h.disk.hangs = true;
  await h.close(1);
  const second = h.stop();
  const quitState = getQuitInterceptState(h.service.getQuitInterceptInputs());
  assert.deepEqual([quitState.interceptQuit, quitState.state], [true, 'stopping']);
  const quit = h.service.handleQuitDuringRecording(quitState);
  await flush();
  assert.deepEqual([stop.settled, second.settled, questions.length], [false, false, 0]);
  await h.tick(2000);
  await quit;
  assert.equal(questions.length, 1);
  for (const { error } of [stop, second]) assert.match(error.message, /^Recording stopped with exit code 1/);
  assert.equal(getQuitInterceptState(h.service.getQuitInterceptInputs()).interceptQuit, false);
});

test('a quit whose recorder ends without a word still asks, and then passes on the shortage', async (t) => {
  for (const [name, waitsFirst] of [['before the question', false], ['after the question', true]]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const questions = [];
      const h = createHarness(t2, { overrides: { dialog: { showMessageBox: async (options) => { questions.push(options); return { response: 0 }; } } } });
      await h.record();
      h.capture();
      const done = h.service.handleQuitDuringRecording(getQuitInterceptState(h.service.getQuitInterceptInputs()));
      if (waitsFirst) await h.tick(60_000);
      else await flush();
      await h.close(1);
      await done;
      assert.equal(questions.length, 1);
      const told = h.payloads('recording-failed');
      assert.equal(told.length, 1);
      assert.match(told[0].message, /^Recording stopped with exit code 1/);
      assert.deepEqual(fieldsOf(told[0]), fieldsOf(LATE));
    });
  }
});
