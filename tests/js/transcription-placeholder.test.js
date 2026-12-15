'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildTranscriptionPlaceholderMarkdown } = require('../../src/main-process/transcription-placeholder');

test('the audio-only placeholder says what happened and is still recognised as "not a transcript"', () => {
  const audioOnly = buildTranscriptionPlaceholderMarkdown({
    audioPath: '/r/recording_a.opus', duration: 61, status: 'failed', errorMessage: 'ignored', audioOnly: true,
  });
  assert.match(audioOnly, /^# Recording Awaiting Transcription\s*\n/);
  assert.ok(audioOnly.includes('The recording was saved successfully, but a transcript is not available yet.'));
  assert.match(audioOnly, /\*\*File:\*\* recording_a\.opus/);
  assert.match(audioOnly, /\*\*Duration:\*\* 1:01/);
  assert.match(audioOnly, /\*\*Status:\*\* Saved without a transcript/);
  assert.match(audioOnly, /transcribe it from AvaNevis History/);
  assert.doesNotMatch(audioOnly, /failed|Retry|Last error/i);

  // Pending and failed recordings keep their wording.
  const failed = buildTranscriptionPlaceholderMarkdown({ audioPath: 'a.opus', errorMessage: 'No  space' });
  assert.match(failed, /\*\*Status:\*\* Transcription failed/);
  assert.match(failed, /Use Retry transcription/);
  assert.match(failed, /\*\*Last error:\*\* No space/);
  assert.match(buildTranscriptionPlaceholderMarkdown({ status: 'pending' }), /\*\*Status:\*\* Transcription pending/);
});
