'use strict';

/** What a quit does with a recording that has stopped, when History or the recorder fails. */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { getQuitInterceptState } = require('../../src/main-process-helpers');
const { createStartHarness, flush } = require('./recorder-start-harness');

/** A quit while the first recorder records. `answers` holds the choice of each dialog, `saves` the result of each save. */
function openQuit(t, { answers = [0], saves = [], ...overrides } = {}) {
  let workflow = null;
  const dialogs = [];
  const h = createStartHarness(t, {
    overrides: (harness) => ({
      dialog: { showMessageBox: async (options) => { dialogs.push(options); return { response: await answers.shift() }; } },
      getQuitWorkflowPromise: () => workflow,
      setQuitWorkflowPromise: (value) => { workflow = value; },
      addMeetingToHistory: async (meeting) => {
        const error = saves.shift();
        harness.log.push(error ? 'save failed' : 'save meeting');
        if (error) throw error;
        harness.meetings.push(meeting);
        return { id: 'meeting-1', ...meeting };
      },
      ...overrides,
    }),
  });
  const quitState = () => getQuitInterceptState(h.service.getQuitInterceptInputs());
  const quit = () => h.service.handleQuitDuringRecording(quitState());
  const codes = () => h.payloads('recording-progress').map((payload) => payload.code).filter(Boolean);
  return { h, dialogs, quit, codes, state: () => quitState().state };
}

test('a recording that History refused during a quit is saved again when the user keeps the app open', async (t) => {
  const { h, dialogs, quit, codes } = openQuit(t, { saves: [new Error('locked')] });
  await h.record();
  h.restart();
  const audioPath = h.audioFile('kept.opus');
  const done = quit();
  await h.write({ success: true, outputPath: audioPath, duration: 12 });
  await h.close(0);
  await done;
  assert.deepEqual(h.log.filter((line) => line.startsWith('stdin')), ['stdin 1: stop'], 'the recorder is asked once');
  assert.deepEqual(h.log.filter((line) => line.startsWith('save')), ['save failed', 'save meeting']);
  assert.equal(h.meetings[0].audioPath, audioPath);
  assert.deepEqual([h.meetings[0].duration, h.meetings[0].durationMeasured], [12, true]);
  assert.equal(dialogs[0].title, 'Recording Not In Library Yet');
  assert.deepEqual(codes(), ['QUIT_CANCELED_STOP_IN_PROGRESS', 'RECORDING_SAVED_AFTER_QUIT_CANCEL']);
  assert.deepEqual(h.payloads('recording-saved-during-quit').map(({ sessionId }) => sessionId), [1]);
  assert.deepEqual(h.payloads('recording-failed'), []);
});

test('a recording that History refuses twice is not reported as lost, and the screen is told that it ended', async (t) => {
  const { h, quit, codes } = openQuit(t, { saves: [new Error('locked'), new Error('locked')] });
  await h.record();
  h.restart();
  const done = quit();
  await h.write({ success: true, outputPath: h.audioFile('kept.opus'), duration: 12 });
  await h.close(0);
  await done;
  assert.deepEqual(codes(), ['QUIT_CANCELED_STOP_IN_PROGRESS', 'RECORDING_HISTORY_SAVE_FAILED']);
  assert.deepEqual(h.payloads('recording-failed').map(({ sessionId, code }) => [sessionId, code]), [[1, 'RECORDING_HISTORY_SAVE_FAILED']]);
  assert.deepEqual(h.payloads('recording-warning'), []);
});

test('a stop call that waits for the quit gets the result to save it itself', async (t) => {
  const { h, quit } = openQuit(t, { saves: [new Error('locked'), new Error('locked')] });
  await h.record();
  const audioPath = h.audioFile('kept.opus');
  const stop = h.stop();
  const done = quit();
  await h.write({ success: true, outputPath: audioPath, duration: 12 });
  await h.close(0);
  await done;
  await flush();
  assert.equal(stop.value.audioPath, audioPath);
  assert.equal(stop.value.alreadyPersistedForQuit, undefined);
  assert.deepEqual(h.payloads('recording-failed'), []);
});

test('a recorder that fails while the app quits leaves no recording on the screen', async (t) => {
  for (const [name, result, code] of [
    ['no audio', { success: false, code: 'DESKTOP_ONLY_NO_AUDIO', message: 'No desktop audio.' }, 'RECORDING_STOP_NO_AUDIO'],
    ['no result', null, 'QUIT_CANCEL_STOP_FAILED'],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const { h, quit } = openQuit(t2);
      await h.record();
      const done = quit();
      await h.tick(60_000);
      if (result) await h.write(result);
      await h.close(1);
      await done;
      assert.deepEqual(h.payloads('recording-failed').map((payload) => payload.code), [code]);
      assert.equal(h.state().published, 'idle');
      // The words of an exception are for the log of the page, which gets them with the failure.
      const shown = [...h.payloads('recording-progress').map((payload) => payload.message), h.notifications.at(-1).body].join(' ');
      assert.doesNotMatch(shown, /exit|No desktop audio\.|Error|code \d/);
    });
  }
});

test('a quit asks before it closes when the recorder answers that nothing was saved', async (t) => {
  for (const [name, answer, quits] of [['keep the app open', 0, 0], ['quit anyway', 1, 1]]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const { h, dialogs, quit } = openQuit(t2, { answers: [answer] });
      await h.record();
      const done = quit();
      await h.write({ success: false, code: 'CAPTURE_FINALIZE_FAILED', message: 'No space left on device' });
      await h.close(1);
      await done;
      assert.equal(dialogs.length, 1);
      assert.equal(h.log.filter((line) => line === 'app.quit').length, quits);
      assert.deepEqual(h.payloads('recording-failed').map(({ code }) => code), quits ? [] : ['RECORDING_STOP_NO_AUDIO']);
    });
  }
});

test('the recording that a quit saves is named, also when a stop call waits for the same stop', async (t) => {
  for (const stopsFirst of [false, true]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(`stop first: ${stopsFirst}`, async (t2) => {
      const { h, quit } = openQuit(t2);
      await h.record();
      await h.close(1);
      await h.record();
      if (stopsFirst) h.stop();
      const done = quit();
      await h.write({ success: true, outputPath: h.audioFile('kept.opus'), duration: 12 }, 2);
      await h.close(0, 2);
      await done;
      assert.deepEqual(h.payloads('recording-saved-during-quit').map(({ sessionId }) => sessionId), [2]);
    });
  }
});

test('a quit keeps the reason of a recorder that ended by itself', async (t) => {
  const reason = 'Microphone was unplugged.';
  const result = { success: false, code: 'CAPTURE_FINALIZE_FAILED', message: reason };
  await t.test('just before the quit asked it to stop', async (t2) => {
    const { h, quit } = openQuit(t2);
    await h.record();
    await h.write(result);
    const done = quit();
    await h.close(1);
    await done;
    assert.deepEqual(h.payloads('recording-failed').map((failure) => failure.message), [reason]);
  });
  await t.test('while the dialog was open, after a stop that could not be sent', async (t2) => {
    let answer;
    const { h, quit } = openQuit(t2, { answers: [new Promise((resolve) => { answer = resolve; })] });
    await h.record();
    h.procs[0].stdin.write = () => { throw new Error('EPIPE'); };
    const done = quit();
    await flush();
    await h.write(result);
    await h.close(1);
    answer(0);
    await done;
    const messages = h.payloads('recording-failed').map((failure) => failure.message);
    assert.ok(messages.length > 0);
    assert.deepEqual([...new Set(messages)], [reason]);
  });
});

test('a quit that is called off does not report a recording again that ended by itself with a file', async (t) => {
  for (const [name, saves, failures, saved] of [
    ['saved', [], [], 1],
    ['refused', [new Error('locked')], ['RECORDING_HISTORY_SAVE_FAILED'], 0],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      let answer;
      const { h, quit } = openQuit(t2, { saves, answers: [new Promise((resolve) => { answer = resolve; })] });
      await h.record();
      h.procs[0].stdin.write = () => { throw new Error('EPIPE'); };
      const done = quit();
      await flush();
      await h.write({ success: true, outputPath: h.audioFile('kept.opus'), duration: 12 });
      await h.close(1);
      answer(0);
      await done;
      assert.deepEqual(h.payloads('recording-failed').map(({ code }) => code), failures);
      assert.equal(h.payloads('recording-saved-during-quit').length, saved);
      assert.equal(h.notifications.length, 1);
    });
  }
});

test('a recorder that hangs before anything was recorded is ended when the user keeps the app open', async (t) => {
  const { h, dialogs, quit, codes } = openQuit(t);
  const start = h.start();
  await flush();
  const done = quit();
  await h.wait(60_000);
  assert.equal(dialogs.length, 1);
  assert.equal(h.log.filter((line) => line.startsWith('kill 1')).length > 0, true, 'nothing else would ever end it');
  await h.close(null);
  await done;
  await flush();
  assert.equal(start.settled, true);
  assert.equal(h.state().published, 'idle');
  assert.deepEqual(codes(), ['QUIT_CANCELED_STOP_IN_PROGRESS', 'RECORDING_STOPPED_WITHOUT_AUDIO']);
});

test('a recorder that may still be saving is not ended when the user keeps the app open', async (t) => {
  const { h, quit } = openQuit(t);
  await h.record();
  const done = quit();
  await h.wait(120_000);
  assert.deepEqual(h.log.filter((line) => line.startsWith('kill')), []);
  await h.close(1);
  await done;
});

test('a stop that comes while or after an ended recording is added to History gets the result of that, and the user is told once', async (t) => {
  const refused = (message) => ({ success: false, code: 'RECORDING_HISTORY_SAVE_FAILED', message });
  const lost = { endReason: 'desktop_lost' };
  for (const [name, error, result, expected, title] of [
    ['saved', null, lost, { success: true, alreadyPersistedForQuit: true }, 'Recording ended early'],
    ['saved after an exit', null, {}, { success: true, alreadyPersistedForQuit: true }, 'AvaNevis stopped recording'],
    ['refused', new Error('locked'), lost, refused('Desktop audio was lost and the recording ended early. Its audio is kept, but it could not be added to Library.'), 'AvaNevis stopped recording'],
    ['refused after an exit', new Error('locked'), {}, refused('The recording has ended. Its audio is kept, but it could not be added to Library.'), 'AvaNevis stopped recording'],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      let finishSave;
      const h = createStartHarness(t2, {
        overrides: {
          addMeetingToHistory: () => new Promise((resolve, reject) => {
            finishSave = () => (error ? reject(error) : resolve({ id: 'meeting-1' }));
          }),
        },
      });
      await h.record({ captureMode: 'desktop-only' });
      await h.write({ success: true, outputPath: h.audioFile('ended.opus'), duration: 12, ...result });
      await h.close(0);
      const stop = h.stop();
      await flush();
      assert.equal(stop.settled, false);
      finishSave();
      await flush();
      assert.deepEqual(stop.value, expected);
      // The page can press Stop before it hears of the end, and then ignores a failure.
      const late = h.stop();
      await flush();
      assert.deepEqual(late.value, expected);
      assert.deepEqual(h.payloads('recording-failed').map(({ code, message }) => ({ success: false, code, message })), error ? [expected] : []);
      assert.deepEqual(h.notifications.map((notification) => notification.title), [title]);
      await h.record();
      assert.equal(h.rawState.endedRecordingSave, null, 'it is not for the next recording');
    });
  }
});

test('a cancel that comes too late keeps the choice for the file that was saved', async (t) => {
  const h = createStartHarness(t);
  await h.record({ audioOnly: true });
  const audioPath = h.audioFile('late.opus');
  const cancel = h.cancel();
  await h.write({ success: true, outputPath: audioPath, duration: 12 });
  await h.close(0);
  assert.equal(cancel.error.code, 'RECORDING_CANCEL_FINALIZED');
  assert.equal(h.service.isCapturedAudioOnly(audioPath), true);
});

test('a result that came just before a cancel keeps the choice too', async (t) => {
  const h = createStartHarness(t);
  await h.record({ audioOnly: true });
  const audioPath = h.audioFile('early.opus');
  await h.write({ success: true, outputPath: audioPath, duration: 12, endReason: 'desktop_lost' });
  const cancel = h.cancel();
  await h.close(0);
  assert.equal(cancel.error.code, 'RECORDING_CANCEL_FINALIZED');
  assert.equal(h.service.isCapturedAudioOnly(audioPath), true);
});

test('a recorder that hangs and cannot be ended still gives the start its answer', async (t) => {
  const { h, quit } = openQuit(t);
  const start = h.start();
  await flush();
  let done = false;
  quit().then(() => { done = true; });
  for (let i = 0; i < 6; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await h.wait(20_000);
  }
  assert.deepEqual([start.settled, done, h.state().published], [true, true, 'idle']);
});

test('a stop that waits for an older recording leaves a newer one alone', async (t) => {
  const h = createStartHarness(t, { overrides: { addMeetingToHistory: () => new Promise(() => {}) } });
  await h.record({ captureMode: 'desktop-only' });
  await h.write({ success: true, outputPath: h.audioFile('ended.opus'), duration: 12, endReason: 'desktop_lost' });
  await h.close(0);
  const stop = h.stop();
  await flush();
  await h.record();
  assert.equal(h.rawState.endedRecordingSave, null, 'its result is not for the newer recording');
  await h.wait(60_000);
  assert.equal(stop.settled, true);
  assert.deepEqual(h.log.filter((line) => line.startsWith('kill')), []);
  assert.equal(h.state().published, 'recording');
});

/** An app that was kept open while its recorder hangs. */
async function keepOpenWithHungRecorder(t, answers) {
  const opened = openQuit(t, { answers });
  await opened.h.record();
  opened.quit();
  await opened.h.wait(60_000);
  assert.equal(opened.dialogs.length, 1);
  opened.h.restart();
  return opened;
}

test('a quit asks again while the recorder still hangs, and "Quit Anyway" closes the app', async (t) => {
  const { h, dialogs, quit, codes } = await keepOpenWithHungRecorder(t, [0, 0, 1]);
  quit();
  await flush();
  assert.equal(dialogs.length, 2);
  assert.equal(dialogs[1].title, 'Recording Save Still Running');
  assert.deepEqual(h.log.filter((line) => /kill|app\.quit/.test(line)), [], 'the app stays open and the recorder goes on');
  quit();
  await flush();
  assert.equal(dialogs.length, 3);
  assert.equal(h.log.at(-1), 'app.quit');
  assert.equal(h.state().process, null);
  await h.close(null);
  assert.deepEqual([codes(), h.payloads('app-quit-progress')], [[], []], 'the quit is not called off');
});

test('two quits in a row while the recorder hangs show one question', async (t) => {
  let answer;
  const { h, dialogs, quit } = await keepOpenWithHungRecorder(t, [0, new Promise((resolve) => { answer = resolve; }), 0]);
  quit();
  quit();
  await flush();
  assert.equal(dialogs.length, 2);
  answer(0);
  await flush();
  quit();
  await flush();
  assert.equal(dialogs.length, 3, 'the next quit asks again');
  assert.deepEqual(h.log.filter((line) => /kill|app\.quit/.test(line)), []);
});

test('"Quit Anyway" after the recorder did finish is a normal quit that ends nothing', async (t) => {
  let answer;
  const { h, quit } = await keepOpenWithHungRecorder(t, [0, new Promise((resolve) => { answer = resolve; })]);
  quit();
  await h.write({ success: true, outputPath: h.audioFile('late.opus'), duration: 12 });
  await h.close(0);
  assert.equal(h.meetings.length, 1);
  await h.record();
  h.restart();
  answer(1);
  await flush();
  assert.deepEqual(h.log, ['app.quit']);
  assert.equal(h.state().published, 'recording');
});

/** A recording that ended by itself, while History has not answered yet. */
async function quitDuringEndedSave(t, answers) {
  let finishSave;
  const opened = openQuit(t, { answers, addMeetingToHistory: () => new Promise((resolve, reject) => { finishSave = { resolve, reject }; }) });
  const { h } = opened;
  await h.record({ captureMode: 'desktop-only' });
  await h.write({ success: true, outputPath: h.audioFile('ended.opus'), duration: 12, endReason: 'desktop_lost' });
  await h.close(0);
  assert.equal(opened.state(), 'stopping');
  h.restart();
  opened.quit();
  await flush();
  assert.deepEqual(h.log.filter((line) => line === 'app.quit'), []);
  return { ...opened, finishSave };
}

test('a quit waits while a recording that ended by itself is added to History, and later quits are not held', async (t) => {
  const { h, dialogs, finishSave, state } = await quitDuringEndedSave(t);
  finishSave.resolve({ id: 'meeting-1' });
  await flush();
  assert.deepEqual([h.log.at(-1), state(), dialogs.length], ['app.quit', 'idle', 0]);
});

test('"Quit Anyway" closes the app also when History never answers for a recording that ended by itself', async (t) => {
  const { h, dialogs, state } = await quitDuringEndedSave(t, [1]);
  await h.wait(60_000);
  assert.deepEqual([h.log.at(-1), state(), dialogs.length], ['app.quit', 'idle', 1]);
});

/** The save of a recording that ended by itself, still without its answer, and a newer recording that runs. */
async function recordBesideAnOpenSave(t, answers) {
  const waiting = [];
  const opened = openQuit(t, {
    answers, addMeetingToHistory: () => new Promise((resolve, reject) => { waiting.push({ resolve, reject }); }),
  });
  const { h } = opened;
  await h.record({ captureMode: 'desktop-only' });
  await h.write({ success: true, outputPath: h.audioFile('ended.opus'), duration: 12, endReason: 'desktop_lost' });
  await h.close(0);
  await h.record();
  const quits = () => h.log.filter((line) => line === 'app.quit').length;
  return { ...opened, waiting, quits };
}

test('a quit waits for the save of an older recording, also after the newer one was discarded', async (t) => {
  const { h, dialogs, quit, state, waiting, quits } = await recordBesideAnOpenSave(t);
  assert.equal(state(), 'recording', 'the newer recording is what a quit has to stop');
  h.cancel();
  await h.write({ success: true, cancelled: true }, 2);
  await h.close(0, 2);
  assert.equal(state(), 'stopping');
  quit();
  await flush();
  assert.equal(quits(), 0);
  waiting[0].resolve({ id: 'meeting-1' });
  await flush();
  assert.deepEqual([quits(), state(), dialogs.length], [1, 'idle', 0]);
});

test('a quit that saves its own recording waits for the older save too', async (t) => {
  const { h, dialogs, quit, state, waiting, quits } = await recordBesideAnOpenSave(t);
  quit();
  await h.write({ success: true, outputPath: h.audioFile('newer.opus'), duration: 12 }, 2);
  await h.close(0, 2);
  assert.deepEqual([waiting.length, state()], [2, 'stopping'], 'a second quit is held while History writes');
  quit();
  waiting[1].resolve({ id: 'meeting-2' });
  await flush();
  assert.equal(quits(), 0);
  waiting[0].resolve({ id: 'meeting-1' });
  await flush();
  assert.deepEqual([quits(), state(), dialogs.length], [1, 'idle', 0]);
});

for (const hangs of ['older', 'own']) {
  test(`"Quit Anyway" closes the app when History never answers for the ${hangs} recording`, async (t) => {
    const { h, dialogs, quit, state, waiting, quits } = await recordBesideAnOpenSave(t, [1]);
    quit();
    await h.write({ success: true, outputPath: h.audioFile('newer.opus'), duration: 12 }, 2);
    await h.close(0, 2);
    waiting[hangs === 'own' ? 0 : 1].resolve({ id: 'meeting-2' });
    await flush();
    assert.deepEqual([quits(), dialogs.length, state()], [0, 0, 'stopping'], 'the save that is left holds a second quit too');
    await h.wait(60_000);
    assert.deepEqual([quits(), state(), dialogs.map(({ title }) => title)], [1, 'idle', ['Recording Not In Library Yet']]);
  });

  test(`an app that is kept open while History is slow with the ${hangs} recording saves each once`, async (t) => {
    const { h, dialogs, quit, codes, state, waiting, quits } = await recordBesideAnOpenSave(t, [0]);
    let isDone = false;
    quit().then(() => { isDone = true; });
    await h.write({ success: true, outputPath: h.audioFile('newer.opus'), duration: 12 }, 2);
    await h.close(0, 2);
    waiting[hangs === 'own' ? 0 : 1].resolve({ id: 'meeting-2' });
    await flush();
    await h.wait(60_000);
    assert.equal(dialogs.length, 1);
    waiting[hangs === 'own' ? 1 : 0].resolve({ id: 'meeting-1' });
    await flush();
    assert.equal(isDone, true);
    assert.deepEqual([quits(), state(), waiting.length], [0, 'idle', 2]);
    assert.deepEqual(h.payloads('recording-saved-during-quit').map(({ sessionId }) => sessionId).sort(), [1, 2]);
    assert.deepEqual(h.payloads('recording-failed'), []);
    assert.equal(codes().includes('RECORDING_STOP_NO_AUDIO'), false);
  });
}

test('the first question of a quit says what the recorder was told', async (t) => {
  for (const [name, isSent, title, buttons] of [
    ['a Stop that has no answer', true, 'Recording Save Still Running', ['Keep App Open', 'Quit Anyway']],
    ['a Stop that could not be sent', false, 'Recording Still In Progress', ['Keep App Open', 'Quit Anyway']],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const { h, dialogs, quit } = openQuit(t2);
      await h.record();
      if (!isSent) h.procs[0].stdin.write = () => { throw new Error('EPIPE'); };
      quit();
      await h.wait(60_000);
      assert.deepEqual([dialogs[0].title, dialogs[0].buttons], [title, buttons]);
      assert.equal(/stop it yourself/.test(dialogs[0].detail), !isSent);
    });
  }
});

test('a full disk leaves no empty note beside a recording that ended by itself', async (t) => {
  const writeFileSync = (filePath) => {
    fs.writeFileSync(filePath, '');
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  };
  const { h } = openQuit(t, {
    fs: {
      ...fs,
      writeFileSync,
      promises: {
        ...fs.promises,
        writeFile: async (filePath) => writeFileSync(filePath),
        rm: async (...args) => fs.rmSync(...args),
      },
    },
  });
  await h.record();
  await h.write({ success: true, outputPath: h.audioFile('ended.opus'), duration: 12 });
  await h.close(1);
  assert.deepEqual(h.payloads('recording-failed').map((payload) => payload.code), ['RECORDING_HISTORY_SAVE_FAILED']);
  assert.deepEqual(fs.readdirSync(h.recordingsDir), ['ended.opus']);
});

test('a stop that runs out of time ends the recorder once, with everything that it started', async (t) => {
  const ended = [];
  const h = createStartHarness(t, { overrides: { terminateProcessBestEffort: async (proc) => { ended.push(proc.number); } } });
  await h.record();
  const stop = h.stop();
  await h.wait(60_000);
  assert.match(stop.error.message, /took too long/);
  assert.deepEqual([ended, h.log.filter((line) => line.startsWith('kill'))], [[1], []]);
});

test('a stop after three hours has its long limit also when the clock of the computer was set back', async (t) => {
  let monotonicMs = 0;
  const ended = [];
  const h = createStartHarness(t, {
    overrides: { monotonicNow: () => monotonicMs, terminateProcessBestEffort: async (proc) => { ended.push(proc.number); } },
  });
  await h.record();
  t.mock.timers.setTime(Date.now() - 2 * 3600 * 1000);
  monotonicMs += 3 * 3600 * 1000;
  h.stop();
  await h.wait(29 * 60 * 1000);
  assert.deepEqual(ended, []);
  await h.wait(2 * 60 * 1000);
  assert.deepEqual(ended, [1]);
});

test('the question after a recorder that saved nothing does not say that a recording runs', async (t) => {
  for (const [name, message, code] of [
    ['answered', { success: false, code: 'CAPTURE_FINALIZE_FAILED', message: 'No audio.' }, 1],
    ['ended without a word', null, 3],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const { h, dialogs, quit } = openQuit(t2);
      await h.record();
      const done = quit();
      if (message) await h.write(message);
      await h.close(code);
      await done;
      assert.deepEqual([dialogs.length, dialogs[0].title], [1, 'Recording Not Saved']);
      assert.doesNotMatch(`${dialogs[0].message} ${dialogs[0].detail}`, /in-progress|stop it manually|audio is kept/i);
    });
  }
});

test('a quit that is called off during a discard speaks of the discard, and its failure is told once', async (t) => {
  await t.test('it goes on', async (t2) => {
    const { h, dialogs, quit } = openQuit(t2);
    await h.record();
    const cancel = h.cancel();
    const done = quit();
    await h.wait(41_000);
    assert.equal(dialogs[0].title, 'Still Discarding Recording');
    const messages = () => h.payloads('recording-progress').map((payload) => payload.message).filter(Boolean);
    assert.equal(messages().at(-1), 'Quit cancelled. Still discarding the recording…');
    await h.write({ success: true, cancelled: true });
    await h.close(0);
    await done;
    assert.equal(messages().at(-1), 'Quit cancelled. No recording was saved.');
    assert.deepEqual([cancel.value, h.payloads('recording-failed')], [{ success: true, cancelled: true }, []]);
  });
  await t.test('it fails', async (t2) => {
    const { h, dialogs, quit, codes } = openQuit(t2);
    await h.record();
    const cancel = h.cancel();
    const done = quit();
    await h.write({ success: false, code: 'RECORDING_CANCEL_FAILED', message: 'It could not be deleted.' });
    await h.close(1);
    await done;
    assert.equal(cancel.error.code, 'RECORDING_CANCEL_FAILED');
    assert.equal(dialogs[0].title, 'Recording Not Fully Discarded');
    assert.deepEqual([codes(), h.payloads('recording-warning'), h.payloads('recording-failed')], [['QUIT_CANCELED_STOP_IN_PROGRESS'], [], []]);
  });
});

test('a quit whose recording History refused says that the file is kept, and the failure is told once', async (t) => {
  const { h, dialogs, finishSave, codes } = await quitDuringEndedSave(t);
  finishSave.reject(new Error('locked'));
  await flush();
  assert.equal(dialogs[0].title, 'Recording Not In Library Yet');
  assert.deepEqual(codes(), ['QUIT_CANCELED_STOP_IN_PROGRESS']);
  assert.deepEqual(h.payloads('recording-failed').map((payload) => payload.code), ['RECORDING_HISTORY_SAVE_FAILED']);
});

test('a transcript that is already there stays when a recording that ended by itself is saved', async (t) => {
  const h = createStartHarness(t);
  await h.record();
  const audioPath = h.audioFile('kept.opus');
  const transcript = audioPath.replace(/\.opus$/, '.md');
  fs.writeFileSync(transcript, 'the words of the user');
  await h.write({ success: true, outputPath: audioPath, duration: 12 });
  await h.close(1);
  await flush();
  assert.equal(h.meetings.length, 1);
  assert.equal(fs.readFileSync(transcript, 'utf8'), 'the words of the user');
});

for (const links of [true, false]) {
  test(`a transcript that arrives while the note is written stays, on a disk ${links ? 'with' : 'without'} links`, async (t) => {
    let transcript;
    const h = createStartHarness(t, {
      overrides: {
        fs: {
          ...fs,
          promises: {
            ...fs.promises,
            writeFile: async (filePath, text) => {
              fs.writeFileSync(filePath, text);
              fs.writeFileSync(transcript, 'the words of the user');
            },
            link: async (...args) => {
              if (!links) throw Object.assign(new Error('ENOTSUP: operation not supported, link'), { code: 'ENOTSUP' });
              fs.linkSync(...args);
            },
            // Done when flush() returns, however slow the disk is.
            access: async (...args) => fs.accessSync(...args),
            rename: async (...args) => fs.renameSync(...args),
            rm: async (...args) => fs.rmSync(...args),
          },
        },
      },
    });
    await h.record();
    const audioPath = h.audioFile('kept.opus');
    transcript = audioPath.replace(/\.opus$/, '.md');
    await h.write({ success: true, outputPath: audioPath, duration: 12, endReason: 'desktop_lost' });
    await h.close(0);
    await flush();
    assert.equal(fs.readFileSync(transcript, 'utf8'), 'the words of the user');
    assert.deepEqual(h.meetings.map((meeting) => meeting.transcriptPath), [transcript]);
    assert.deepEqual(fs.readdirSync(h.recordingsDir).sort(), ['kept.md', 'kept.opus']);
  });
}

for (const saved of [true, false]) {
  test(`a quit ${saved ? 'that saved its recording' : 'without a saved recording'} waits for the AI work before it closes`, async (t) => {
    let finishWork;
    const { h, quit } = openQuit(t, {
      answers: [1, 1],
      hasInFlightAiWork: () => true,
      drainAiWorkBeforeQuit: () => new Promise((resolve) => { finishWork = resolve; }),
    });
    await h.record();
    const done = quit();
    await h.write(saved
      ? { success: true, outputPath: h.audioFile('kept.opus'), duration: 12 }
      : { success: false, message: 'No.' });
    await h.close(saved ? 0 : 1);
    await flush();
    assert.equal(typeof finishWork, 'function');
    assert.equal(h.log.includes('app.quit'), false);
    finishWork();
    await done;
    assert.equal(h.log.at(-1), 'app.quit');
  });
}

// --- the chosen tag ------------------------------------------------------------------------------

const EVENT = { sender: {} };
const choose = (h, tag, sessionId = 1) => h.handlers['set-recording-tag'](EVENT, { sessionId, tag });

test('a quit saves the recording with the tag that was chosen last, and closes the app', async (t) => {
  for (const [name, choices, tag] of [
    ['chosen while it records', ['meeting', 'lecture'], 'lecture'],
    ['taken away again', ['lecture', null], undefined],
    ['never chosen', [], undefined],
    // What is no tag can never make the save fail.
    ['a value that is no tag', ['lecture', 'nonsense'], undefined],
    ['not even a text', [{ tag: 1 }], undefined],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    await t.test(name, async (t2) => {
      const { h, dialogs, quit } = openQuit(t2);
      await h.record();
      for (const choice of choices) assert.deepEqual(await choose(h, choice), { success: true });
      const done = quit();
      await h.write({ success: true, outputPath: h.audioFile('kept.opus'), duration: 12 });
      await h.close(0);
      await done;
      assert.equal(h.meetings.length, 1);
      assert.deepEqual([h.meetings[0].tag, 'tag' in h.meetings[0]], [tag, tag !== undefined]);
      assert.deepEqual(h.payloads('recording-saved-during-quit').map(({ savedTag }) => savedTag), [tag]);
      assert.deepEqual([dialogs.length, h.log.at(-1)], [0, 'app.quit']);
    });
  }
});

test('a save that is tried again takes the tag of that moment, and a stop call that waits is told it', async (t) => {
  let answer;
  const { h, quit } = openQuit(t, { saves: [new Error('locked')], answers: [new Promise((resolve) => { answer = resolve; })] });
  await h.record();
  await choose(h, 'meeting');
  const stop = h.stop();
  const done = quit();
  await h.write({ success: true, outputPath: h.audioFile('kept.opus'), duration: 12 });
  await h.close(0);
  // The recorder is gone, and the choice still counts.
  assert.deepEqual(await choose(h, 'lecture'), { success: true });
  answer(0);
  await done;
  await flush();
  assert.equal(h.meetings[0].tag, 'lecture');
  assert.deepEqual([stop.value.alreadyPersistedForQuit, stop.value.savedTag], [true, 'lecture']);
});

test('the page hears the name that History gave the file, from a quit, a stop call that waits and a recorder that ended', async (t) => {
  const renamed = '/r/meeting_7.opus';
  const addMeetingToHistory = async (meeting) => ({ id: '7', ...meeting, audioPath: renamed });
  await t.test('quit', async (t2) => {
    const { h, quit } = openQuit(t2, { addMeetingToHistory });
    await h.record();
    const stop = h.stop();
    const done = quit();
    await h.write({ success: true, outputPath: h.audioFile('kept.opus'), duration: 12 });
    await h.close(0);
    await done;
    await flush();
    assert.equal(h.payloads('recording-saved-during-quit')[0].audioPath, renamed);
    assert.deepEqual([stop.value.alreadyPersistedForQuit, stop.value.audioPath], [true, renamed]);
  });
  await t.test('ended', async (t2) => {
    const { h } = openQuit(t2, { addMeetingToHistory });
    await h.record();
    await h.write({ success: true, outputPath: h.audioFile('ended.opus'), duration: 12 });
    await h.close(1);
    await flush();
    assert.equal(h.payloads('recording-saved-during-quit')[0].audioPath, renamed);
  });
});

test('the tag belongs to one recording, also when that one ended by itself', async (t) => {
  const { h, quit } = openQuit(t);
  await h.record();
  await choose(h, 'lecture');
  await h.write({ success: true, outputPath: h.audioFile('first.opus'), duration: 12 });
  await h.close(1);
  assert.equal(h.meetings[0].tag, 'lecture');
  assert.equal(h.payloads('recording-saved-during-quit')[0].savedTag, 'lecture');

  await h.record();
  assert.equal((await choose(h, 'music', 1)).code, 'RECORDING_SESSION_MISMATCH');
  assert.equal((await h.handlers['set-recording-tag'](EVENT)).code, 'RECORDING_SESSION_MISMATCH');
  const done = quit();
  await h.write({ success: true, outputPath: h.audioFile('second.opus'), duration: 12 }, 2);
  await h.close(0, 2);
  await done;
  assert.equal(h.meetings.length, 2);
  assert.equal('tag' in h.meetings[1], false);
});
