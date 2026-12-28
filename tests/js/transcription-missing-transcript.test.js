'use strict';

// The transcript file of a finished recording is gone. The real service and IPC handlers run here with the real
// meeting_manager.py on a library in a temp folder.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const { openLibrary, until, skip, TEXT } = require('./transcription-library-harness');

const retryOf = (h) => (options = {}) => h.handlers['retry-transcription']({}, { meetingId: 'weekly', ...options });

test('a Retry asks about a missing transcript file, and goes on after a yes', { skip }, async (t) => {
  let started = 0;
  const h = await openLibrary(t, { getParakeetStatusForJob: async () => { started += 1; throw new Error('no engine in this test'); } });
  const before = h.row();
  fs.rmSync(before.transcriptPath);
  const retry = retryOf(h);

  const asked = await retry();
  assert.equal(asked.code, 'REPLACEMENT_NOT_CONFIRMED');
  assert.deepEqual([asked.replacement.textMissing, asked.replacement.speakerNameCount], [true, 1]);
  assert.deepEqual(h.row(), before, 'nothing is saved before the yes');

  await assert.rejects(retry({ replacementStamp: asked.replacement.stamp }), /no engine in this test/);
  assert.equal(started, 1);
  assert.deepEqual(h.row().ai, before.ai, 'a new transcription that fails keeps the names and the summary');
  assert.equal(h.row().transcriptionStatus, 'failed');

  // The file came back: the yes was for a missing one.
  fs.writeFileSync(before.transcriptPath, `${TEXT}Mine.\n`);
  const again = await retry({ replacementStamp: asked.replacement.stamp });
  assert.deepEqual([again.code, again.replacement.textMissing, again.replacement.textEdited], ['REPLACEMENT_NOT_CONFIRMED', false, true]);
});

test('the resume neither asks nor answers: a recording without its transcript file waits, the next one goes on', { skip }, async (t) => {
  const started = [];
  const h = await openLibrary(t, {
    ids: ['weekly', 'monthly'], speakerNames: {},
    getParakeetStatusForJob: async () => { started.push('job'); throw new Error('no engine in this test'); },
  });
  const library = `${h.recordingsDir}/meetings.json`;
  fs.writeFileSync(library, JSON.stringify(JSON.parse(fs.readFileSync(library, 'utf8')).map((row) => ({ ...row, transcriptionStatus: 'pending' }))));
  fs.rmSync(h.row().transcriptPath);

  const { meetingIds, skipped } = await h.service.resumePendingTranscriptions();
  assert.deepEqual([meetingIds, skipped.map((entry) => entry.meetingId)], [['monthly'], ['weekly']]);
  assert.match(skipped[0].error, /transcript file is missing/);
  await until(() => h.row('monthly').transcriptionStatus === 'failed');
  assert.deepEqual([started.length, h.row().transcriptionStatus], [1, 'pending']);
});

test('a transcript that is there but cannot be opened is not called missing', { skip }, async (t) => {
  const h = await openLibrary(t);
  const before = h.row();
  fs.rmSync(before.transcriptPath);
  fs.mkdirSync(before.transcriptPath);
  assert.equal((await retryOf(h)()).code, 'TRANSCRIPT_NOT_READABLE');
  assert.deepEqual(h.row(), before);
});
