'use strict';

// A finished recording is transcribed again and the new transcription is cancelled before it runs. The real
// service, IPC handlers and compute queue run here with the real meeting_manager.py on a library in a temp folder.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { openLibrary, startRetry, skip, TEXT } = require('./transcription-library-harness');
const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
const { buildActivityRows, buildRecordingRow } = require('../../src/renderer/transcription-activity-helpers');

/** Everything of the earlier transcription is as before. Only the state of the new attempt is added. */
function assertKept({ row, recordingsDir }, before) {
  const { transcriptionRequest, transcriptionAttemptGuard, transcriptionStatus, transcriptionError, ...kept } = row();
  const { transcriptionStatus: _status, transcriptionError: _error, ...earlier } = before;
  assert.deepEqual(kept, earlier);
  assert.equal(kept.ai.diarization.speakerNames['Speaker 1'], 'Mina');
  assert.deepEqual([transcriptionStatus, transcriptionError], ['failed', 'Cancelled by user']);
  assert.equal(fs.readFileSync(before.transcriptPath, 'utf8'), TEXT);
  assert.deepEqual(fs.readdirSync(recordingsDir).filter((name) => name.startsWith('weekly')).sort(), ['weekly.md', 'weekly.wav']);
}

test('a cancel of a new transcription that waits in the queue keeps the earlier one', { skip }, async (t) => {
  const h = await openLibrary(t, { reportWork: () => assert.fail('a cancel is no end that is told') });
  const before = h.row();
  let release;
  const running = h.computeQueue.enqueue(() => new Promise((resolve) => { release = resolve; }));
  const { job } = await startRetry(h, 'weekly');
  const ended = assert.rejects(job, { code: 'TRANSCRIPTION_CANCELLED' });
  assert.equal(h.row().transcriptionStatus, 'pending');

  const reply = await h.handlers['cancel-pending-transcription']({}, { meetingId: 'weekly' });
  assert.deepEqual([reply.success, reply.cancelled, reply.deferredSettlement], [true, true, false]);
  assertKept(h, before);
  release();
  await running;
  await ended;
  assertKept(h, before);

  // The queue is empty after a restart: then the list has only what the library holds.
  const meeting = h.row();
  const queueState = h.service.getTranscriptionQueueStatePayload();
  const endedJob = queueState.jobs.find((item) => item.meetingId === 'weekly');
  const say = ({ chip, status, phase, actions }) => ({ chip, status, phase, actions });
  const cancelled = { chip: 'Cancelled', status: 'failed', phase: 'cancelled', actions: ['retry'] };
  assert.deepEqual(say(buildRecordingRow(meeting, endedJob)), cancelled, 'before a restart');
  assert.deepEqual(say(buildRecordingRow(meeting, null)), cancelled, 'after it, in Library');
  assert.deepEqual(buildActivityRows({ meetings: [meeting] }).map(say), [cancelled], 'after it, on Record');
  for (const transcriptionError of ['PARAKEET_PROCESS_FAILED', 'Parakeet stopped: the text was cancelled in the middle.', '', null]) {
    assert.equal(buildRecordingRow({ ...meeting, transcriptionError }, null).chip, 'Couldn’t transcribe', String(transcriptionError));
  }
});

test('a cancel of a waiting new transcription that no job runs keeps the earlier one', { skip }, async (t) => {
  const h = await openLibrary(t);
  const before = h.row();
  const resolved = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en' },
    { platform: process.platform, arch: process.arch, osRelease: '24.0.0' });
  assert.ok(resolved.ok, resolved.message);
  // The app was closed while the new transcription waited.
  await h.manage('stage-transcription-request', 'weekly', '--request-json',
    JSON.stringify({ ...resolved.request, attemptId: '00000000-0000-4000-8000-000000000002' }));

  const reply = await h.handlers['cancel-pending-transcription']({}, { meetingId: 'weekly' });
  assert.deepEqual([reply.success, reply.cancelled, reply.durableOnly], [true, true, true]);
  assertKept(h, before);
});

test('a recording whose ID begins with a dash is found and cancelled like any other', { skip }, async (t) => {
  const id = '--clear-error';
  const h = await openLibrary(t, { ids: [id] });
  const reply = await h.handlers['retry-transcription']({}, { meetingId: id });
  assert.equal(reply.code, 'REPLACEMENT_NOT_CONFIRMED', 'the recording was found');
  const resolved = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en' },
    { platform: process.platform, arch: process.arch, osRelease: '24.0.0' });
  await h.manage('stage-transcription-request', '--request-json',
    JSON.stringify({ ...resolved.request, attemptId: '00000000-0000-4000-8000-000000000002' }), '--', id);
  const cancelled = await h.handlers['cancel-pending-transcription']({}, { meetingId: id });
  assert.equal(cancelled.success, true);
  assert.deepEqual([h.row().transcriptionStatus, h.row().transcriptionError], ['failed', 'Cancelled by user']);
});
