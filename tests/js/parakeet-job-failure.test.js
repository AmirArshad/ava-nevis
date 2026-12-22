'use strict';

// How a Parakeet meeting job ends when it is cancelled, deleted, interrupted by Quit or fails.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { MEETING_ID } = require('./transcription-job-harness');
const { SPEAKER_STATUS, TURNS, parakeetRequest, createParakeetHarness } = require('./parakeet-job-fixture');

const GUIDED = { speakers: SPEAKER_STATUS };
const CLEAN = ['clean captions none', 'rm weekly.transcript-ID.md'];
const READ = 'read weekly.transcript-ID.md';
const DROP_TURNS = 'rm avanevis-parakeet-turns';
const DROP_AUDIO = 'rm avanevis-parakeet-guided-audio';
const WAYS = {
  cancel: { code: 'TRANSCRIPTION_CANCELLED', end: ['save failure: Cancelled by user', 'row failed/cancelled'], row: 'failed/cancelled', cancelFlag: false },
  remove: { code: 'TRANSCRIPTION_DELETED', end: ['row removed'], row: 'removed', cancelFlag: true },
  quit: { code: 'TRANSCRIPTION_QUIT_SKIPPED', end: ['row removed'], row: 'removed', cancelFlag: false },
};
/** Run `hook` only the nth time its step is reached. */
const onlyOn = (nth, hook) => { let count = 0; return (...args) => { count += 1; return count === nth ? hook(...args) : undefined; }; };

test('cancel, delete and Quit at any step before the commit stop the job there', async (t) => {
  for (const [point, options, steps, nth = 1] of [
    ['look up meeting', {}, ['clean captions none']],
    ['speaker status', {}, CLEAN],
    ['run Transcription, 60 min', {}, CLEAN],
    ['engine status', {}, CLEAN],
    ['probe', {}, CLEAN],
    ['plain child', {}, [READ, ...CLEAN]],
    [READ, {}, CLEAN],
    ['run Speaker-guided transcription, 90 min', GUIDED, CLEAN],
    ['engine status', GUIDED, CLEAN],
    ['probe', GUIDED, CLEAN],
    ['mkdtemp avanevis-parakeet-guided-audio', GUIDED, [DROP_AUDIO, ...CLEAN]],
    ['engine status', GUIDED, [DROP_AUDIO, ...CLEAN], 2],
    ['probe', GUIDED, [DROP_AUDIO, ...CLEAN], 2],
    ['mkdtemp avanevis-parakeet-turns', GUIDED, ['write speaker-turns.json', DROP_TURNS, DROP_AUDIO, ...CLEAN]],
    ['write speaker-turns.json', GUIDED, [DROP_TURNS, DROP_AUDIO, ...CLEAN]],
    ['guided child', GUIDED, [READ, DROP_TURNS, DROP_AUDIO, ...CLEAN]],
    [READ, GUIDED, [DROP_TURNS, DROP_AUDIO, ...CLEAN]],
    [DROP_TURNS, GUIDED, [DROP_AUDIO, ...CLEAN]],
    [DROP_AUDIO, GUIDED, CLEAN],
    ['speaker pass', GUIDED, [DROP_AUDIO, ...CLEAN]],
  ]) {
    for (const [way, expected] of Object.entries(WAYS)) {
      const name = `${way} at ${point} ${nth}${options.speakers ? ' of a guided job' : ''}`;
      const harness = createParakeetHarness(t, { ...options, points: { [point]: onlyOn(nth, (job) => { job[way](); }) } });
      const { error, files, row, running, cancelFlag } = await harness.runJob();
      assert.equal(error?.code, expected.code, name);
      assert.deepEqual(harness.after(point), [...steps, ...expected.end], name);
      assert.deepEqual([files, row, running, cancelFlag], [[], expected.row, null, expected.cancelFlag], name);
    }
  }
});

test('a cancel, delete or Quit during the engine check wins over an engine that is not ready', async (t) => {
  for (const [way, expected] of Object.entries(WAYS)) {
    const harness = createParakeetHarness(t, { points: { 'engine status': (job) => {
      job[way]();
      return { status: 'missing', code: 'PARAKEET_NOT_INSTALLED' };
    } } });
    assert.equal((await harness.runJob()).error?.code, expected.code, way);
    assert.deepEqual(harness.after('engine status'), [...CLEAN, ...expected.end], way);
  }
});

test('a cancel, delete or Quit while a Store build looks for CUDA starts no GPU check', async (t) => {
  for (const [way, expected] of Object.entries(WAYS)) {
    const harness = createParakeetHarness(t, { overrides: {
      requiresStoreParakeetCuda: () => true,
      getParakeetSystemCudaDirs: async () => { harness.control[way](); return ['cuda']; },
    } });
    assert.equal((await harness.runJob()).error?.code, expected.code, way);
    assert.deepEqual(harness.after('engine status'), [...CLEAN, ...expected.end], way);
  }
});

test('a job that is no longer wanted when the slot comes free never starts', async (t) => {
  for (const [way, expected] of Object.entries(WAYS)) {
    const harness = createParakeetHarness(t, { points: { 'slot taken': (job) => { job[way](); } } });
    const { error, row } = await harness.runJob();
    assert.deepEqual([error.code, row], [expected.code, expected.row], way);
    assert.deepEqual(harness.after('slot taken'), ['clean captions none', ...expected.end], way);
  }
  const stale = createParakeetHarness(t);
  assert.equal((await stale.runJob({ epoch: 7 })).error.code, 'TRANSCRIPTION_CANCELLED');
  assert.deepEqual(stale.after('slot taken'), ['clean captions none', ...WAYS.cancel.end]);
});

test('a failing step does not hide a cancel, delete or Quit behind a second attempt', async (t) => {
  for (const [way, expected] of Object.entries(WAYS)) {
    for (const [point, options, steps] of [
      ['speaker status', {}, CLEAN],
      ['speaker pass', GUIDED, [DROP_AUDIO, ...CLEAN]],
      ['guided child', GUIDED, [DROP_TURNS, DROP_AUDIO, ...CLEAN]],
    ]) {
      const harness = createParakeetHarness(t, { ...options, points: { [point]: (job) => {
        job[way]();
        return point === 'speaker pass' ? { code: 1 } : job.fail('stopped');
      } } });
      const { error, files } = await harness.runJob();
      assert.equal(error.code, expected.code, `${way} at ${point}`);
      assert.deepEqual(harness.after(point), [...steps, ...expected.end], `${way} at ${point}`);
      assert.deepEqual(files, []);
    }
  }
});

test('a deadline ends the job without a second attempt', async (t) => {
  for (const [point, options, steps] of [
    ['plain child', {}, [READ, ...CLEAN]],
    ['speaker pass', GUIDED, [DROP_AUDIO, ...CLEAN]],
    ['speaker pass', { ...GUIDED, turns: { ...TURNS, hasUsableWindows: false } }, [DROP_AUDIO, ...CLEAN]],
    ['guided child', GUIDED, [READ, DROP_TURNS, DROP_AUDIO, ...CLEAN]],
  ]) {
    for (const [reason, message] of [[new Error('timed out'), 'timed out'], [undefined, 'Parakeet transcription deadline expired.']]) {
      const harness = createParakeetHarness(t, { ...options, points: { [point]: (job) => { job.expire(reason); } } });
      const { error, row, files } = await harness.runJob();
      assert.deepEqual([error.message, row, files], [message, 'failed/failed', []], point);
      assert.deepEqual(harness.after(point), [...steps, `save failure: clean(${message})`, 'row failed/failed'], point);
    }
  }
});

test('an engine that is not ready ends a guided job, before or after the speaker pass', async (t) => {
  const missing = () => ({ status: 'missing', code: 'PARAKEET_NOT_INSTALLED' });
  const end = [...CLEAN, 'save failure: clean(PARAKEET_NOT_INSTALLED)', 'row failed/failed'];
  for (const [nth, passes, steps] of [[1, 0, end], [2, 1, [DROP_AUDIO, ...end]]]) {
    const harness = createParakeetHarness(t, { ...GUIDED, points: { 'engine status': onlyOn(nth, missing) } });
    const { error } = await harness.runJob();
    assert.equal(error.code, 'PARAKEET_NOT_INSTALLED');
    assert.equal(harness.log.filter((step) => step === 'speaker pass').length, passes);
    assert.deepEqual(harness.after('engine status'), steps);
  }
  const refused = createParakeetHarness(t, { ...GUIDED, points: { 'guided child': () => {
    throw Object.assign(new Error('refused'), { parakeetStage: 'admission' });
  } } });
  assert.equal((await refused.runJob()).error.message, 'refused');
  assert.equal(refused.log.includes('plain child'), false);
});

test('an unsafe temp folder ends a guided job before the speaker pass', async (t) => {
  const harness = createParakeetHarness(t, { ...GUIDED, overrides: { resolveJailedParakeetUserDataTempRoot: async () => ({ status: 'unsafe' }) } });
  const { error } = await harness.runJob();
  assert.equal(error.code, 'PARAKEET_INVALID_OUTPUT');
  assert.deepEqual(harness.after('probe'), [...CLEAN, 'save failure: clean(PARAKEET_INVALID_OUTPUT)', 'row failed/failed']);
});

test('a request that no longer matches the meeting is refused before anything runs', async (t) => {
  const request = parakeetRequest();
  const { boundaryPolicy, ...incomplete } = request;
  assert.ok(boundaryPolicy);
  for (const [name, options, found] of [
    ['meeting gone', {}, null],
    ['no saved request', {}, { transcriptionRequest: null }],
    ['another attempt', {}, { transcriptionRequest: { ...request, attemptId: 'attempt-2' } }],
    ['more than was saved', { request: { ...request, extra: 1 } }, undefined],
    ['less than was saved', { request: incomplete }, undefined],
  ]) {
    const harness = createParakeetHarness(t, { points: { 'look up meeting': () => found } });
    const { error, row } = await harness.runJob(options);
    assert.deepEqual([error.message, error.code, row], ['Saved Parakeet selection is unavailable.', 'PARAKEET_SELECTION_UNAVAILABLE', 'failed/failed'], name);
    assert.deepEqual(harness.after('look up meeting'),
      ['clean captions none', 'save failure: clean(PARAKEET_SELECTION_UNAVAILABLE)', 'row failed/failed'], name);
  }
  const outside = createParakeetHarness(t);
  outside.meeting.audioPath = path.join(outside.root, 'weekly.wav');
  const { error } = await outside.runJob();
  assert.deepEqual([error.message, error.code], ['Invalid candidate transcript path.', 'PARAKEET_INVALID_OUTPUT']);
  assert.deepEqual(outside.after('look up meeting'), [...CLEAN, 'save failure: clean(PARAKEET_INVALID_OUTPUT)', 'row failed/failed']);
});

test('an empty or malformed transcript is refused', async (t) => {
  for (const text of ['', ' \n', '# Weekly\n']) {
    const harness = createParakeetHarness(t, { points: { 'plain child': (job, { candidatePath }) => { fs.writeFileSync(candidatePath, text); } } });
    const { error, files, row } = await harness.runJob();
    assert.deepEqual([error.message, error.code, files, row],
      ['Parakeet candidate transcript is invalid.', 'PARAKEET_INVALID_OUTPUT', [], 'failed/failed']);
  }
});

test('a failed commit removes the files, saves the reason and tells cancel, delete and Quit apart', async (t) => {
  const { markTranscriptionJobCancelled } = require('../../src/main-process-helpers');
  const cancelled = { end: WAYS.cancel.end, code: 'TRANSCRIPTION_CANCELLED', cancelFlag: false };
  for (const [name, hook, expected] of [
    ['message only', (job) => job.fail('no reply'), { end: ['save failure: clean(no reply)', 'row failed/failed'] }],
    ['with a code', (job) => job.fail('no reply', 'E_COMMIT'), { code: 'E_COMMIT', end: ['save failure: clean(E_COMMIT)', 'row failed/failed'] }],
    ['out of memory', (job) => job.fail('Use a smaller model.', 'PARAKEET_OUT_OF_MEMORY'),
      { code: 'PARAKEET_OUT_OF_MEMORY', end: ['save failure: clean(Use a smaller model.)', 'row failed/failed'] }],
    ['skipped for Quit, not quitting', (job) => job.fail('skipped', 'TRANSCRIPTION_QUIT_SKIPPED'), { code: 'TRANSCRIPTION_QUIT_SKIPPED', end: ['row failed/failed'] }],
    ['cancelled by its code', (job) => job.fail('stopped', 'TRANSCRIPTION_CANCELLED'), cancelled],
    ['cancelled by the epoch', (job, harness) => { harness.queue.bumpJobEpoch(MEETING_ID); job.fail('stopped'); }, cancelled],
    ['cancelled by the flag', (job, harness) => { markTranscriptionJobCancelled(harness.state, MEETING_ID); job.fail('stopped'); }, cancelled],
    ['deleted by its code', (job) => job.fail('gone', 'TRANSCRIPTION_DELETED'), { code: 'TRANSCRIPTION_DELETED', end: ['row removed'] }],
    ['deleted meanwhile', (job) => { job.remove(); job.fail('stopped'); }, { end: ['row removed'], cancelFlag: true }],
    ['quitting meanwhile', (job) => { job.cancel(); job.quit(); job.fail('stopped'); }, { end: ['row removed'] }],
  ]) {
    const harness = createParakeetHarness(t, { child: { captionCues: [1] }, points: { commit: (job) => hook(job, harness) } });
    const { error, files, running, cancelFlag } = await harness.runJob();
    assert.equal(error.code, expected.code, name);
    assert.deepEqual(harness.after('commit'), ['clean captions weekly.captions-ID.json', 'rm weekly.transcript-ID.md', ...expected.end], name);
    assert.deepEqual([files, running, cancelFlag], [[], null, expected.cancelFlag || false], name);
  }
});

test('a failure that cannot be saved still ends the job', async (t) => {
  for (const [name, options, steps] of [
    ['saving fails', { points: { commit: (job) => job.fail('no reply'), 'save failure': (job) => job.fail('stale') } },
      ['save failure: clean(no reply)', 'row failed/failed']],
    ['nothing to save with', { points: { commit: (job) => job.fail('no reply') }, overrides: { failTranscriptionAttempt: undefined } }, ['row failed/failed']],
  ]) {
    const harness = createParakeetHarness(t, options);
    assert.equal((await harness.runJob()).error.message, 'no reply', name);
    assert.deepEqual(harness.after('commit'), [...CLEAN, ...steps], name);
  }
});

test('known fault: a commit that worked but lost its reply loses the transcript', async (t) => {
  // A later fix must keep this file, as the Qwen3-ASR job does, and change this test on purpose.
  const harness = createParakeetHarness(t, { points: { commit: (job, { candidatePath }) => {
    harness.meeting.transcriptPath = candidatePath;
    job.fail('The reply was lost.');
  } } });
  const { files, row } = await harness.runJob();
  assert.equal(harness.meeting.transcriptPath, path.join(harness.recordingsDir, 'weekly.transcript-attempt-1.md'));
  assert.deepEqual([files, row, fs.existsSync(harness.meeting.transcriptPath)], [[], 'failed/failed', false]);
});

test('after the commit the transcript stays, whatever stops the job', async (t) => {
  const ready = { cancel: ['row ready/completed'], remove: ['row removed'], quit: ['row removed'] };
  const speakers = { cancel: ['row ready/completed 2 speakers'], remove: ['row removed'], quit: ['row removed'] };
  const failed = { speakers: { error: 'not set up' } };
  const toCommit = ['run Meeting status update, 1 min', 'commit'];
  for (const [point, options, steps, ends] of [
    ['write captions', {}, toCommit, ready], ['commit', {}, [], ready],
    ['commit', GUIDED, [], ready], ['commit', failed, [], ready],
    ['save speakers', GUIDED, [], speakers], ['save speaker failure', failed, [], ready],
  ]) {
    for (const [way, end] of Object.entries(ends)) {
      const name = `${way} at ${point}`;
      const harness = createParakeetHarness(t, { ...options, child: { captionCues: [1] }, points: { [point]: (job) => { job[way](); } } });
      const { error, files, running, cancelFlag } = await harness.runJob();
      assert.equal(error?.code, WAYS[way].code, name);
      assert.deepEqual(harness.after(point), [...steps, 'clean captions none', ...end], name);
      assert.deepEqual([files, running, cancelFlag], [['weekly.captions-ID.json', 'weekly.transcript-ID.md'], null, way !== 'quit'], name);
    }
  }
  for (const [point, options] of [['save speakers', GUIDED], ['save speaker failure', failed]]) {
    const harness = createParakeetHarness(t, { ...options, commit: { ai: { diarization: { speakerCount: 3 } } },
      points: { [point]: (job) => { job.cancel(); return null; } } });
    await harness.runJob();
    assert.deepEqual(harness.after(point), ['clean captions none', 'row ready/completed 3 speakers'], point);
  }
  for (const [point, options] of [['save speakers', GUIDED], ['save speaker failure', failed]]) {
    const harness = createParakeetHarness(t, { ...options, points: { [point]: (job) => job.fail('gone', 'TRANSCRIPTION_DELETED') } });
    const { error, files } = await harness.runJob();
    assert.deepEqual([error.message, files], ['gone', ['weekly.transcript-ID.md']], point);
    assert.deepEqual(harness.after(point), ['clean captions none', 'row removed'], point);
  }
});

test('an attempt replaced by a newer one leaves the queue row to it', async (t) => {
  const attemptToken = {};
  for (const [name, hook, steps, code, cancelFlag] of [
    ['cancelled', (job) => { job.cancel(); }, [...CLEAN, 'save failure: Cancelled by user'], 'TRANSCRIPTION_CANCELLED', true],
    ['failed', (job) => job.fail('no reply'), [...CLEAN, 'save failure: clean(no reply)'], undefined, false],
  ]) {
    const harness = createParakeetHarness(t, { points: { commit: (job) => { job.supersede(); hook(job); job.fail('stopped'); } } });
    const ended = await harness.runJob({ attemptToken });
    assert.equal(ended.error.code, code, name);
    assert.deepEqual(harness.after('commit'), steps, name);
    assert.deepEqual([ended.row, ended.running, ended.cancelFlag], ['active/persisting', MEETING_ID, cancelFlag], name);
  }
  for (const [name, options, supersede] of [
    ['its own token', { attemptToken }, (harness) => harness.queue.inFlightAttemptTokenByMeetingId.set(MEETING_ID, attemptToken)],
    ['no newer token', { attemptToken }, () => {}],
    ['started without a token', {}, (harness) => harness.control.supersede()],
  ]) {
    const harness = createParakeetHarness(t, { points: { commit: (job) => { supersede(harness); job.fail('no reply'); } } });
    const ended = await harness.runJob(options);
    assert.deepEqual([ended.row, ended.running], ['failed/failed', null], name);
  }
});

test('a failed job does not take the slot from another meeting', async (t) => {
  const harness = createParakeetHarness(t, { points: { commit: (job) => { harness.state.activeMeetingId = 'meeting-2'; job.fail('no reply'); } } });
  assert.equal((await harness.runJob()).running, 'meeting-2');
});
