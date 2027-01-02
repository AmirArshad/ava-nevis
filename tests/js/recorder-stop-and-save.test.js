'use strict';

/** Stop and save as one job of main: `stop-recording` with `{ save: true }`. The window only waits for its answer. */

const assert = require('node:assert/strict');
const test = require('node:test');
const { getQuitInterceptState } = require('../../src/main-process-helpers');
const { EVENT, createStartHarness, flush } = require('./recorder-start-harness');

const SELECTION = { engine: 'parakeet', language: 'fr' };

/** A recorder service whose save waits until `h.saves[n]` is settled. `answers` holds the choice of each dialog. */
function open(t, { answers = [] } = {}) {
  let workflow = null;
  const h = createStartHarness(t, {
    overrides: (harness) => ({
      dialog: { showMessageBox: async (options) => { harness.dialogs.push(options); return { response: answers.shift() ?? 0 }; } },
      getQuitWorkflowPromise: () => workflow,
      setQuitWorkflowPromise: (value) => { workflow = value; },
      finalizeRecordingTranscription: (options) => {
        harness.log.push('save');
        return new Promise((resolve, reject) => { harness.saves.push({ options, resolve, reject }); });
      },
    }),
  });
  h.dialogs = [];
  h.saves = [];
  h.quitState = () => getQuitInterceptState(h.service.getQuitInterceptInputs());
  h.quit = () => h.service.handleQuitDuringRecording(h.quitState());
  h.end = async (name, result = {}) => {
    const audioPath = h.audioFile(name);
    await h.write({ success: true, outputPath: audioPath, duration: 12, ...result });
    await h.close(result.success === false ? 1 : 0);
    return audioPath;
  };
  h.setTag = (tag, sessionId = 1) => h.handlers['set-recording-tag'](EVENT, { sessionId, tag });
  return h;
}

const saved = (audioPath) => ({ success: true, enqueued: true, meeting: { id: 'm1', audioPath } });

test('the save takes the tag, the language and the length from main, and the answer has both', async (t) => {
  const h = open(t);
  await h.record({ transcriptionSelection: SELECTION });
  await h.setTag('call');
  const stop = h.stop({ save: true });
  const audioPath = await h.end('one.opus');
  const { options } = h.saves[0];
  assert.deepEqual(
    [options.audioPath, options.duration, options.tag, options.language, options.transcriptionSelection.language, options.transcriptionErrorNote],
    [audioPath, 12, 'call', 'fr', 'fr', ''],
  );
  assert.equal(stop.settled, false, 'the answer waits for the library');
  h.saves[0].resolve(saved(audioPath));
  await flush();
  assert.equal(stop.value.audioPath, audioPath);
  assert.deepEqual(stop.value.saved, saved(audioPath));
});

test('a stop without "save" saves nothing, as the page expects it', async (t) => {
  const h = open(t);
  await h.record();
  const stop = h.stop();
  const audioPath = await h.end('one.opus');
  assert.equal(stop.value.audioPath, audioPath);
  assert.equal(stop.value.saved, undefined);
  assert.equal(h.saves.length, 0);
});

test('an audio-only recording is known as such when it is saved', async (t) => {
  const h = open(t);
  await h.record({ audioOnly: true });
  void h.stop({ save: true });
  const audioPath = await h.end('one.opus');
  assert.equal(h.service.isCapturedAudioOnly(audioPath), true);
  assert.equal(h.saves.length, 1);
});

test('a recorder that failed but kept its audio is saved with the reason', async (t) => {
  const h = open(t);
  await h.record();
  const stop = h.stop({ save: true });
  const audioPath = await h.end('one.opus', { success: false, code: 'X', message: 'The mix failed.' });
  assert.equal(h.saves[0].options.transcriptionErrorNote, 'The mix failed.');
  h.saves[0].resolve(saved(audioPath));
  await flush();
  assert.deepEqual([stop.value.success, stop.value.saved.success], [false, true]);
});

test('nothing is saved when there is nothing to save', async (t) => {
  await t.test('stopped before it recorded', async (t2) => {
    const h = open(t2);
    h.start();
    await flush();
    const stop = h.stop({ save: true });
    await h.write({ success: true, cancelled: true });
    await h.close(0);
    assert.equal(stop.value.cancelled, true);
    assert.equal(h.saves.length, 0);
  });
  await t.test('the recorder saved no audio', async (t2) => {
    const h = open(t2);
    await h.record();
    const stop = h.stop({ save: true });
    await h.write({ success: false, code: 'X', message: 'No audio.' });
    await h.close(1);
    assert.equal(stop.value.success, false);
    assert.equal(h.saves.length, 0);
  });
});

test('two stops at once are one job', async (t) => {
  const h = open(t);
  await h.record();
  const stops = [h.stop({ save: true }), h.stop({ save: true })];
  const audioPath = await h.end('one.opus');
  const third = h.stop({ save: true });
  assert.equal(h.saves.length, 1);
  h.saves[0].resolve(saved(audioPath));
  await flush();
  for (const stop of [...stops, third]) assert.equal(stop.value.saved.meeting.id, 'm1');
});

test('a library that refuses is told in the answer, and the choice is kept for the scan', async (t) => {
  for (const [name, settle] of [
    ['answers', (save) => save.resolve({ success: false, code: 'PENDING_MEETING_PERSIST_FAILED', error: 'locked' })],
    ['throws', (save) => save.reject(Object.assign(new Error('locked'), { code: 'PENDING_MEETING_PERSIST_FAILED' }))],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const h = open(t2);
      await h.record({ transcriptionSelection: SELECTION });
      const stop = h.stop({ save: true });
      const audioPath = await h.end('one.opus');
      settle(h.saves[0]);
      await flush();
      assert.equal(stop.value.success, true, 'the recording itself is fine');
      assert.deepEqual(
        [stop.value.saved.success, stop.value.saved.code, stop.value.saved.error],
        [false, 'PENDING_MEETING_PERSIST_FAILED', 'locked'],
      );
      assert.equal(h.service.consumeCapturedTranscriptionRequest(audioPath).language, 'fr');
      assert.equal(h.quitState().interceptQuit, false, 'no save is left that a quit would wait for');
    });
  }
});

test('a quit while the recorder still saves does the save itself, once, with the tag', async (t) => {
  const h = open(t);
  await h.record();
  await h.setTag('call');
  const stop = h.stop({ save: true });
  const quit = h.quit();
  await h.end('one.opus');
  await quit;
  await flush();
  assert.equal(h.saves.length, 0);
  assert.deepEqual(h.meetings.map(({ tag }) => tag), ['call']);
  assert.deepEqual([stop.value.alreadyPersistedForQuit, stop.value.saved], [true, undefined]);
  assert.ok(h.log.includes('app.quit'));
});

test('a quit while the library is being written waits for that and does not save again', async (t) => {
  const h = open(t);
  await h.record();
  const stop = h.stop({ save: true });
  const audioPath = await h.end('one.opus');
  assert.equal(h.quitState().interceptQuit, true);
  const quit = h.quit();
  await flush();
  assert.equal(h.log.includes('app.quit'), false, 'it still waits');
  h.saves[0].resolve(saved(audioPath));
  await quit;
  await flush();
  assert.ok(h.log.includes('app.quit'));
  assert.deepEqual([h.meetings.length, h.saves.length, h.dialogs.length], [0, 1, 0]);
  assert.equal(stop.value.saved.success, true);
});

test('a quit asks when the library refuses the recording of a stop', async (t) => {
  const h = open(t, { answers: [0] });
  await h.record();
  const stop = h.stop({ save: true });
  await h.end('one.opus');
  const quit = h.quit();
  await flush();
  h.saves[0].resolve({ success: false, code: 'ENOSPC', error: 'full' });
  await quit;
  await flush();
  assert.equal(h.dialogs[0].title, 'Recording Not In Library Yet');
  assert.equal(h.log.includes('app.quit'), false);
  assert.equal(stop.value.saved.code, 'ENOSPC');
});

test('a discard after the stop is refused, also while the library is being written', async (t) => {
  const h = open(t);
  await h.record();
  void h.stop({ save: true });
  const discard = () => h.handlers['cancel-recording'](EVENT, { sessionId: 1 });
  await assert.rejects(discard(), { code: 'RECORDING_STOP_IN_PROGRESS' });
  await h.end('one.opus');
  await assert.rejects(discard(), { code: 'RECORDING_SESSION_MISMATCH' });
  assert.deepEqual(h.log.filter((line) => line.startsWith('stdin')), ['stdin 1: stop']);
});

test('a recording that starts while the last one is saved does not take its tag', async (t) => {
  const h = open(t);
  await h.record();
  await h.setTag('call');
  void h.stop({ save: true });
  const first = await h.end('one.opus');
  await h.record();
  await h.setTag('interview', 2);
  const again = h.stop({ save: true, sessionId: 1 });
  h.saves[0].resolve(saved(first));
  await flush();
  assert.equal(again.value.saved.meeting.audioPath, first, 'a second stop of the first one shares its job');
  const stop = h.stop({ save: true });
  const second = h.audioFile('two.opus');
  await h.write({ success: true, outputPath: second, duration: 3 }, 2);
  await h.close(0, 2);
  assert.deepEqual(h.saves.map(({ options }) => [options.audioPath, options.tag]), [[first, 'call'], [second, 'interview']]);
  h.saves[1].resolve(saved(second));
  await flush();
  assert.equal(stop.value.saved.meeting.audioPath, second);
});

test('a tag that comes when the library already has the old one is refused, not lost in silence', async (t) => {
  const h = open(t);
  await h.record();
  void h.stop({ save: true });
  assert.deepEqual(await h.setTag('call'), { success: true });
  const audioPath = await h.end('one.opus');
  assert.equal((await h.setTag('interview')).code, 'RECORDING_BEING_SAVED');
  assert.equal(h.saves[0].options.tag, 'call');
  h.saves[0].resolve(saved(audioPath));
  await flush();
});

test('a discard that names no recording is refused while one is being saved', async (t) => {
  const h = open(t);
  await h.record();
  void h.stop({ save: true });
  const audioPath = await h.end('one.opus');
  await assert.rejects(h.handlers['cancel-recording'](EVENT, {}), { code: 'RECORDING_SESSION_MISMATCH' });
  h.saves[0].resolve(saved(audioPath));
  await flush();
});

test('a late stop or discard of a recording never touches the next one', async (t) => {
  const h = open(t);
  await h.record();
  void h.stop({ save: true, sessionId: 1 });
  const first = await h.end('one.opus');
  h.saves[0].resolve(saved(first));
  await flush();
  await h.record();
  for (const sessionId of [1, '1', '2', 0, {}]) {
    await assert.rejects(h.handlers['stop-recording'](EVENT, { save: true, sessionId }), { code: 'RECORDING_SESSION_MISMATCH' });
    await assert.rejects(h.handlers['cancel-recording'](EVENT, { sessionId }), { code: 'RECORDING_SESSION_MISMATCH' });
  }
  assert.deepEqual(h.log.filter((line) => line.startsWith('stdin 2')), []);
  void h.stop({ save: true, sessionId: 2 });
  await flush();
  assert.deepEqual(h.log.filter((line) => line.startsWith('stdin 2')), ['stdin 2: stop']);
  const second = h.audioFile('two.opus');
  await h.write({ success: true, outputPath: second, duration: 3 }, 2);
  await h.close(0, 2);
  h.saves[1].resolve(saved(second));
  await flush();
});

for (const isSaved of [true, false]) {
  test(`a tag after a save that the library ${isSaved ? 'took is refused' : 'refused is kept'}`, async (t) => {
    const h = open(t);
    await h.record();
    void h.stop({ save: true });
    const audioPath = await h.end('one.opus');
    h.saves[0].resolve(isSaved ? saved(audioPath) : { success: false, code: 'NO', error: 'no' });
    await flush();
    const answer = await h.setTag('interview');
    assert.equal(answer.code ?? answer.success, isSaved ? 'RECORDING_BEING_SAVED' : true);
  });
}

test('a stop of a recording that ended by itself does not get the answer of the one before', async (t) => {
  const h = open(t);
  await h.record();
  void h.stop({ save: true });
  const first = await h.end('one.opus');
  await h.record();
  const second = h.audioFile('two.opus');
  await h.write({ success: true, outputPath: second, duration: 3, endReason: 'desktop_lost' }, 2);
  await h.close(0, 2);
  const stop = h.stop({ save: true });
  await flush();
  assert.equal(stop.settled, true, 'it does not wait for the older save');
  assert.notEqual(stop.value.audioPath, first);
  assert.deepEqual([h.saves.length, h.meetings.map((meeting) => meeting.audioPath)], [1, [second]]);
  h.saves[0].resolve(saved(first));
  await flush();
});

test('a recording that is being saved is not offered as one that was not saved', async (t) => {
  let handoffs = [];
  const h = createStartHarness(t, {
    overrides: (harness) => ({
      getBackendModuleArgs: (name, args) => ['-m', name, ...args],
      collectPythonProcessOutput: (python) => {
        let text = '';
        python.stdout.on('data', (data) => { text += data; });
        return { getStdout: () => text, getStderr: () => '', assertStdoutWithinLimit() {} };
      },
      spawnTrackedPython: (args) => {
        const proc = harness.createProc();
        if (args.includes('--list')) {
          setImmediate(() => {
            proc.stdout.end(JSON.stringify({ success: true, candidates: [], handoffs }));
            setImmediate(() => proc.emit('close', 0));
          });
        }
        return proc;
      },
    }),
  });
  const offer = (audioPath) => {
    require('node:fs').writeFileSync(audioPath.replace(/\.opus$/, '.recovery-request.json'), '{}');
    handoffs = [...handoffs, { audioPath, transcriptionSelection: SELECTION, recoveryHandoff: true }];
  };
  await h.record({ transcriptionSelection: SELECTION });
  const audioPath = h.audioFile('one.opus');
  offer(audioPath);
  await h.write({ success: true, outputPath: audioPath, duration: 3, endReason: 'desktop_lost' });
  await h.close(0);
  await flush();
  assert.equal(h.procs.length, 2, 'it looked');
  assert.equal(h.service.getRecordingRecoveryState().status, 'idle');
  offer(h.audioFile('of-an-earlier-run.opus'));
  await h.service.discoverInterruptedCaptures();
  assert.equal(h.service.getRecordingRecoveryState().status, 'available');
});
