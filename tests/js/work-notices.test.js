'use strict';

// The message of the system when transcripts, summaries and downloads are done.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorkNotices } = require('../../src/main/work-notices');
const { createQueueJobs } = require('../../src/main/transcription/queue-jobs');
const { removeQueueJob, upsertQueueJob } = require('../../src/main-process-helpers');
const { createHarness, confirmedOptions } = require('./summary-service-harness');

function open() {
  const state = { front: false, quitting: false, busy: new Set(), shown: [], opened: [], timers: [], handlers: {} };
  const notices = createWorkNotices({
    isAppInFront: () => state.front,
    isQuitCommitted: () => state.quitting,
    isBusy: (kind) => state.busy.has(kind),
    showNotice: (copy, onClick) => state.shown.push({ ...copy, click: onClick }),
    sendToRenderer: (channel, place) => state.opened.push([channel, place]),
    assertTrustedRendererSender: (event) => { if (event !== 'trusted') throw new Error('untrusted sender'); },
    setTimeoutFn: (callback) => { state.timers.push(callback); return {}; },
  });
  notices.registerIpc({ handle: (channel, handler) => { state.handlers[channel] = handler; } });
  return {
    state,
    report: notices.report,
    titles: () => state.shown.map(({ title }) => title),
    tick: () => state.timers.splice(0).forEach((callback) => callback()),
    turn: (enabled, event = 'trusted') => state.handlers['set-work-notices'](event, enabled),
  };
}

test('each kind of work has its message, finished or failed', () => {
  for (const [kind, done, failed] of [
    ['transcript', 'Transcript ready', 'Transcription failed'],
    ['summary', 'Summary ready', 'Summary failed'],
    ['download', 'Download finished', 'Download failed'],
  ]) {
    for (const [isFailed, title] of [[false, done], [true, failed]]) {
      const run = open();
      run.report(kind, { id: 'a', failed: isFailed });
      run.tick();
      assert.deepEqual(run.titles(), [title]);
    }
  }
});

test('a batch gives one message when all of it is done, and a recording counts once', () => {
  const run = open();
  run.state.busy.add('transcript');
  run.report('transcript', { id: 'secret-name-1' });
  run.tick();
  run.report('transcript', { id: 'secret-name-2', failed: true });
  run.report('transcript', { id: 'secret-name-3', failed: true });
  run.tick();
  assert.deepEqual(run.titles(), [], 'the rest still runs');
  // The second attempt of the third one succeeded.
  run.report('transcript', { id: 'secret-name-3' });
  run.state.busy.clear();
  run.tick();
  run.tick();
  assert.deepEqual(run.titles(), ['2 transcripts ready, 1 failed']);
  assert.doesNotMatch(JSON.stringify(run.state.shown), /secret/);
  run.state.shown[0].click();
  assert.deepEqual(run.state.opened, [['work-notice-opened', { kind: 'transcript', id: null }]]);
});

test('a click on the message of one recording names that recording to the page', () => {
  const run = open();
  run.report('summary', { id: '7' });
  run.tick();
  run.state.shown[0].click();
  assert.deepEqual(run.state.opened, [['work-notice-opened', { kind: 'summary', id: '7' }]]);
});

test('nothing is said while AvaNevis is in front, when it came to the front since, when it quits or when it is off', () => {
  const run = open();
  run.state.front = true;
  run.report('summary', { id: '7' });
  run.state.front = false;
  run.tick();
  run.report('summary', { id: '7' });
  run.state.front = true;
  run.tick();
  run.state.front = false;
  run.state.quitting = true;
  run.report('summary', { id: '7' });
  run.tick();
  run.state.quitting = false;
  run.turn(false);
  run.report('summary', { id: '7' });
  run.tick();
  assert.deepEqual(run.titles(), []);
  run.turn(true);
  run.report('summary', { id: '7' });
  run.tick();
  assert.deepEqual(run.titles(), ['Summary ready']);
});

test('only the app window changes the switch, and only with a boolean', () => {
  const run = open();
  assert.throws(() => run.turn(false, 'stranger'), /untrusted/);
  assert.throws(() => run.turn('no'), TypeError);
});

test('a transcription is reported by how it ended, and not when it was cancelled, deleted or stopped by Quit', async () => {
  const reported = [];
  let end;
  const queue = createQueueJobs({
    sendToRenderer() {}, isQuitCommitted: () => false,
    snapshotTranscriptionRequest: (request) => request,
    runParakeetMeetingJob: async ({ meetingId }) => end(queue.transcriptionQueueState, meetingId),
    reportWork: (kind, { id, failed = false }) => reported.push([kind, id, failed]),
  });
  const run = async (meetingId, ending) => {
    end = ending;
    await queue.admitMeetingTranscriptionJob({ meetingId, request: { engine: 'parakeet' } }).catch(() => {});
  };
  await run('done', (state, meetingId) => { upsertQueueJob(state, { meetingId, status: 'ready', phase: 'completed' }); });
  await run('broken', (state, meetingId) => { upsertQueueJob(state, { meetingId, status: 'failed', phase: 'failed' }); throw new Error('x'); });
  await run('stopped', (state, meetingId) => { upsertQueueJob(state, { meetingId, status: 'failed', phase: 'cancelled' }); throw new Error('x'); });
  await run('gone', (state, meetingId) => { removeQueueJob(state, meetingId); throw new Error('x'); });
  assert.deepEqual(reported, [['transcript', 'done', false], ['transcript', 'broken', true]]);
});

test('a summary is reported when it is saved or failed, and not when it was cancelled', async () => {
  for (const [options, cancels, expected] of [
    [{}, false, [['summary', { id: 'meeting_1' }]]],
    [{ summaryExitCode: 1 }, false, [['summary', { id: 'meeting_1', failed: true }]]],
    [{}, true, []],
  ]) {
    const reported = [];
    let h;
    const cancel = () => h.handlers['cancel-summary-generation']({ sender: {} });
    h = createHarness({ ...options, onGenerate: cancels ? cancel : () => {}, reportWork: (...args) => reported.push(args) });
    await h.handlers['generate-summary']({ sender: {} }, confirmedOptions).catch(() => {});
    assert.deepEqual(reported, expected);
  }
});
