'use strict';

/** The words of the result line after a recording, and of the line that says what the next Stop leads to. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { describeNextStop, describeSavedRecording, resolveTranscriptOutcome } = require('../../src/renderer/recording-outcome-helpers');

const PARAKEET = { engine: 'parakeet', modelId: 'parakeet-tdt-0.6b-v3' };
const line = (saved) => {
  const { title, duration, details } = describeSavedRecording(saved);
  return [title, duration, ...details].filter(Boolean).join(' · ');
};

test('a saved recording names its length and what happens to its transcript', () => {
  for (const [saved, expected] of [
    [{ durationSeconds: 2530, transcript: { state: 'waiting', request: PARAKEET } }, 'Recording saved · 42:10 · Waiting to be transcribed with Parakeet v3.'],
    [{ durationSeconds: 2530, transcript: { state: 'waiting', request: { engine: 'qwen3-asr', modelId: 'qwen3-asr-1.7b' } } }, 'Recording saved · 42:10 · Waiting to be transcribed with Qwen3-ASR 1.7B.'],
    [{ durationSeconds: 2530, transcript: { state: 'audio-only' } }, 'Recording saved · 42:10 · Audio only. It is not transcribed.'],
    [{ durationSeconds: 2530, transcript: { state: 'not-queued' } }, 'Recording saved · 42:10 · Transcription did not start.'],
    [{ endedEarly: true, endReason: 'DESKTOP_ONLY_SOURCE_LOST', durationSeconds: 1082, transcript: { state: 'waiting', request: PARAKEET } },
      'Recording ended early and was saved · 18:02 · Desktop audio was lost. · Waiting to be transcribed with Parakeet v3.'],
    [{ hasErrors: true, durationSeconds: 5, transcript: { state: 'audio-only' } }, 'Recording saved with errors · 00:05 · Audio only. It is not transcribed.'],
  ]) assert.equal(line(saved), expected);
});

test('one hour and more shows hours, and a length that is not known is left out', () => {
  assert.equal(describeSavedRecording({ durationSeconds: 3723.9 }).duration, '1:02:03');
  for (const durationSeconds of [undefined, null, 0, 0.4, -3, NaN, Infinity, '', 'long']) {
    assert.equal(line({ durationSeconds }), 'Recording saved', String(durationSeconds));
  }
});

test('a reason or a transcript state that is not known is left out, never shown as a code or a yes', () => {
  for (const endReason of ['SOMETHING_NEW', '', undefined, 'toString']) {
    assert.equal(line({ endedEarly: true, endReason }), 'Recording ended early and was saved', String(endReason));
  }
  for (const transcript of [null, undefined, {}, { state: 'someday' }]) assert.equal(line({ transcript }), 'Recording saved');
  // Waiting, but the engine is not named, or the model is one that this version does not know.
  for (const request of [null, {}, { engine: 'other' }]) {
    assert.equal(line({ transcript: { state: 'waiting', request } }), 'Recording saved · Waiting to be transcribed.');
  }
  assert.equal(line({ transcript: { state: 'waiting', request: { engine: 'qwen3-asr', modelId: 'qwen3-asr-9b' } } }), 'Recording saved · Waiting to be transcribed with Qwen3-ASR.');
});

test('the transcript state comes from what main saved', () => {
  const pending = { id: '7', transcriptionStatus: 'pending', transcriptionRequest: PARAKEET };
  for (const [reply, expected] of [
    [{ enqueued: true, meeting: pending }, { state: 'waiting', request: PARAKEET }],
    // The reply leaves the request out: the one that was sent is named.
    [{ enqueued: true, meeting: { id: '7' }, request: PARAKEET }, { state: 'waiting', request: PARAKEET }],
    [{ audioOnly: true, meeting: { id: '7' } }, { state: 'audio-only' }],
    [{ audioOnly: true, enqueued: true, meeting: pending }, { state: 'audio-only' }],
    // Saved by main without a reply to this page: the recording itself says it.
    [{ meeting: pending }, { state: 'waiting', request: PARAKEET }],
    [{ meeting: { transcriptionStatus: 'failed', transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' } }, { state: 'audio-only' }],
    [{ meeting: { ...pending, transcriptionResumeExcluded: true } }, null],
    [{ meeting: { transcriptionStatus: 'pending' } }, null],
    [{ meeting: { transcriptionStatus: 'completed' } }, null],
    [{ enqueued: false, meeting: pending }, null],
    [{ meeting: null, request: PARAKEET }, null],
    [{}, null],
  ]) assert.deepEqual(resolveTranscriptOutcome(reply), expected, JSON.stringify(reply));
});

test('before a start, the line says what Stop leads to, by the readiness that Start uses', () => {
  const qwen = { engine: 'qwen3-asr', engineLabel: 'Qwen3-ASR 0.6B' };
  const NO_TRANSCRIPT = 'After you stop, the recording is saved without a transcript.';
  for (const [status, expected] of [
    [{ status: 'ready', engineLabel: 'Parakeet v3' }, 'After you stop, the recording is saved, then transcribed on this computer with Parakeet v3.'],
    [{ ...qwen, status: 'ready' }, 'After you stop, the recording is saved, then transcribed on this computer with Qwen3-ASR 0.6B.'],
    [{ ...qwen, status: 'not-installed' }, `${NO_TRANSCRIPT} Set up Qwen3-ASR 0.6B in Settings to transcribe it.`],
    [{ ...qwen, status: 'not-installed', readyEngineLabel: 'Parakeet v3' }, `${NO_TRANSCRIPT} Set up Qwen3-ASR 0.6B or switch to Parakeet v3 in Settings to transcribe it.`],
    [{ status: 'downloading', engineLabel: 'Parakeet v3' }, `${NO_TRANSCRIPT} Parakeet v3 is still being set up.`],
    [{ status: 'repair-required', engineLabel: 'Parakeet v3' }, `${NO_TRANSCRIPT} Repair Parakeet v3 in Settings to transcribe it.`],
    [{ status: 'device-unavailable', engineLabel: 'Parakeet v3' }, `${NO_TRANSCRIPT} Check Parakeet v3 in Settings to transcribe it.`],
    [{ status: 'error', engineLabel: 'Parakeet v3' }, `${NO_TRANSCRIPT} Check Parakeet v3 in Settings to transcribe it.`],
    // Nothing on this device can transcribe, so only audio can be recorded.
    [{ status: 'unsupported', engineLabel: 'Parakeet v3' }, 'After you stop, the audio is saved on this computer. It is not transcribed.'],
    [{ status: 'unsupported', engineLabel: 'Parakeet v3', readyEngineLabel: 'Qwen3-ASR 0.6B' }, `${NO_TRANSCRIPT} Switch to Qwen3-ASR 0.6B in Settings to transcribe it.`],
  ]) assert.equal(describeNextStop(status), expected);
  // An engine that this build leaves out cannot be set up.
  assert.equal(describeNextStop({ ...qwen, status: 'not-installed' }, { canSetUp: false }), `${NO_TRANSCRIPT} Choose another transcription engine in Settings to transcribe it.`);
  assert.equal(describeNextStop({ ...qwen, status: 'not-installed', readyEngineLabel: 'Parakeet v3' }, { canSetUp: false }), `${NO_TRANSCRIPT} Switch to Parakeet v3 in Settings to transcribe it.`);
});

test('while it is not known whether the engine is ready, nothing is promised', () => {
  for (const status of [null, undefined, {}, { status: '' }, { status: 'unknown' }, { status: 'checking' }]) assert.equal(describeNextStop(status), '');
});
