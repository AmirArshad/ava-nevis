'use strict';

/** The words of the result line after a recording, and of the line that says what the next Stop leads to. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { describeNextStop, describeRecordingReason, describeRecordingWarning, describeSavedRecording, describeStartFailure, resolveTranscriptOutcome } = require('../../src/renderer/recording-outcome-helpers');

const PARAKEET = { engine: 'parakeet', modelId: 'parakeet-tdt-0.6b-v3' };
const line = (saved) => {
  const { title, duration, details } = describeSavedRecording(saved);
  return [title, duration, ...details].filter(Boolean).join(' · ');
};

test('a saved recording names its length and what happens to its transcript', () => {
  for (const [saved, expected] of [
    [{ durationSeconds: 2530, transcript: { state: 'waiting', request: PARAKEET } }, 'Recording saved · 42:10 · Waiting to be transcribed with Parakeet v3.'],
    [{ durationSeconds: 2530, transcript: { state: 'waiting', request: { engine: 'qwen3-asr', modelId: 'qwen3-asr-1.7b' } } }, 'Recording saved · 42:10 · Waiting to be transcribed with Qwen3-ASR 1.7B.'],
    [{ durationSeconds: 2530, transcript: { state: 'audio-only' } }, 'Recording saved · 42:10 · Audio only, not transcribed.'],
    [{ durationSeconds: 2530, transcript: { state: 'not-queued' } }, 'Recording saved · 42:10 · Transcription did not start.'],
    [{ endedEarly: true, endReason: 'DESKTOP_ONLY_SOURCE_LOST', durationSeconds: 1082, transcript: { state: 'waiting', request: PARAKEET } },
      'Recording ended early and was saved · 18:02 · Desktop audio was lost. · Waiting to be transcribed with Parakeet v3.'],
    [{ hasErrors: true, durationSeconds: 5, transcript: { state: 'audio-only' } }, 'Recording saved with errors · 00:05 · Audio only, not transcribed.'],
  ]) assert.equal(line(saved), expected);
});

test('only a transcript that is known to be empty is called silent', () => {
  const words = (transcript) => line({ transcript }).split(' · ').at(-1);
  assert.equal(words({ state: 'ready', noSpeech: true }), 'No speech was heard in this recording.');
  for (const noSpeech of [undefined, null, false, '']) assert.equal(words({ state: 'ready', noSpeech }), 'Transcript ready.');
  assert.equal(words({ state: 'failed', noSpeech: true }), 'Transcription failed.');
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

test('before a start, the line says why there will be no transcript, by the readiness that Start uses, and nothing when there will be one', () => {
  const qwen = { engine: 'qwen3-asr', engineLabel: 'Qwen3-ASR 0.6B' };
  const NO_TRANSCRIPT = 'After you stop, the recording is saved without a transcript.';
  for (const [status, expected] of [
    [{ status: 'ready', engineLabel: 'Parakeet v3' }, ''],
    [{ ...qwen, status: 'ready' }, ''],
    [{ ...qwen, status: 'not-installed' }, `${NO_TRANSCRIPT} Set up Qwen3-ASR 0.6B in Settings to transcribe it.`],
    [{ ...qwen, status: 'not-installed', readyEngineLabel: 'Parakeet v3' }, `${NO_TRANSCRIPT} Set up Qwen3-ASR 0.6B or switch to Parakeet v3 in Settings to transcribe it.`],
    [{ status: 'downloading', engineLabel: 'Parakeet v3' }, `${NO_TRANSCRIPT} Parakeet v3 is still being set up.`],
    [{ status: 'repair-required', engineLabel: 'Parakeet v3' }, `${NO_TRANSCRIPT} Repair Parakeet v3 in Settings to transcribe it.`],
    [{ status: 'device-unavailable', engineLabel: 'Parakeet v3' }, `${NO_TRANSCRIPT} Check Parakeet v3 in Settings to transcribe it.`],
    [{ status: 'error', engineLabel: 'Parakeet v3' }, `${NO_TRANSCRIPT} Check Parakeet v3 in Settings to transcribe it.`],
    // Nothing on this device can transcribe, so only audio can be recorded.
    [{ status: 'unsupported', engineLabel: 'Parakeet v3' }, 'After you stop, the audio is saved on this device. It is not transcribed.'],
    [{ status: 'unsupported', engineLabel: 'Parakeet v3', readyEngineLabel: 'Qwen3-ASR 0.6B' }, `${NO_TRANSCRIPT} Switch to Qwen3-ASR 0.6B in Settings to transcribe it.`],
  ]) assert.equal(describeNextStop(status), expected);
  // An engine that this build leaves out cannot be set up.
  assert.equal(describeNextStop({ ...qwen, status: 'not-installed' }, { canSetUp: false }), `${NO_TRANSCRIPT} Choose another transcription engine in Settings to transcribe it.`);
  assert.equal(describeNextStop({ ...qwen, status: 'not-installed', readyEngineLabel: 'Parakeet v3' }, { canSetUp: false }), `${NO_TRANSCRIPT} Switch to Parakeet v3 in Settings to transcribe it.`);
});

test('while it is not known whether the engine is ready, nothing is promised', () => {
  for (const status of [null, undefined, {}, { status: '' }, { status: 'unknown' }, { status: 'checking' }]) assert.equal(describeNextStop(status), '');
});

const TRACEBACK = [
  'Recording stopped with exit code 1: Recording... Send \'stop\' or \'cancel\' to stdin or Press Ctrl+C to stop',
  'Stopping recording...',
  'Error: [Errno 28] No space left on device',
  'Traceback (most recent call last):',
  '  File "C:\\Users\\Jane Doe\\AppData\\Local\\Programs\\AvaNevis\\backend\\audio\\windows_recorder.py", line 1337, in main',
  'OSError: [Errno 28] No space left on device',
].join('\n');
const IPC = "Error invoking remote method 'stop-recording': Error: ";

test('the reason of a failed stop or save is plain, by its code or number, and the raw text is only a detail', () => {
  for (const [failure, reason] of [
    // A report ends with what stopped the recorder. Without a fault there, it is told by how the recorder ended.
    [new Error(`${IPC}${TRACEBACK}`), 'Storage is full.'],
    [new Error(`${IPC}${TRACEBACK}\nKeyError: 7`), 'The recorder stopped unexpectedly.'],
    [{ code: 'RECORDER_FAILED', message: 'Recorder failed: [Errno 28] No space left on device: \'/home/jane/recordings/a.pcm.part\'' }, 'Storage is full.'],
    [{ code: 'RECORDER_FAILED', message: "Recorder failed: [Errno 13] Permission denied: 'C:\\\\Users\\\\Jane\\\\a.opus'" }, 'A file could not be saved. It may be open in another program or protected.'],
    [new Error("ENOENT: no such file or directory, open '/Users/jane/a.opus'"), 'A file that AvaNevis needs was not found.'],
    [new Error(`${IPC}Recording stop timeout - process took too long to finish`), 'The recorder did not finish saving.'],
    [new Error('Recording cancel timeout - process took too long to discard'), 'The recorder did not answer in time.'],
    [new Error('Recording completed but output file not found.'), 'No audio file was found.'],
    [{ code: 'RECORDER_EXITED', message: 'Broken pipe' }, 'The recorder stopped unexpectedly.'],
    // Not known: nothing is guessed, also not from a word like "device" or "access".
    [{ code: 'RECORDER_FAILED', message: 'Recorder failed: device access lost' }, ''],
    [{ code: 'NEW_CODE', message: 'Broken pipe' }, ''],
    // A warning about a number before the last line is not the cause of the report.
    [new Error('Python process exited with code 1: [Errno 28] retried\nKeyError: 7'), ''],
    [null, ''],
  ]) {
    const told = describeRecordingReason(failure);
    assert.equal(told.reason, reason, String(failure?.message));
    assert.doesNotMatch(told.details, /jane|Jane Doe|Error invoking remote method/);
  }
  assert.match(describeRecordingReason(new Error(`${IPC}${TRACEBACK}`)).details, /OSError: \[Errno 28\]/);
});

test('a start that failed says what to do, by the cause that the recorder or main names', () => {
  const failed = (reason, message = 'Failed to open microphone stream (device 3): [Errno -9996] Invalid input device') => ({ code: 'STARTUP_FAILED', reason, message });
  const UNKNOWN = 'Recording did not start, for an unknown reason. Refresh the audio devices or restart AvaNevis, then try again.';
  for (const [failure, hostFamily, message] of [
    [failed('MIC_START_FAILED'), 'win32', 'Recording did not start. The microphone could not be opened. Check that it is connected, that no other app is using it and that Windows lets desktop apps use the microphone, then try again.'],
    [failed('MIC_START_FAILED'), 'darwin', 'Recording did not start. The microphone could not be opened. Check that it is connected, that no other app is using it and that AvaNevis may use it in System Settings > Privacy & Security > Microphone, then try again.'],
    [failed('MIC_START_FAILED'), 'linux', 'Recording did not start. The microphone could not be opened. Check that it is connected, that no other app is using it and that PipeWire or PulseAudio is running, then try again.'],
    [failed('DESKTOP_START_FAILED', 'Failed to open desktop audio stream (device 9): x'), 'win32', 'Recording did not start. Desktop audio could not be opened. Choose another desktop audio source, or record the microphone only.'],
    [failed('CAPTURE_SPOOL_OPEN_FAILED', 'Failed to open capture spools: [Errno 28] No space left on device'), 'win32', 'Recording did not start. Storage is full. Free some space, then try again.'],
    [failed('START_TIMEOUT', 'Recording failed to start within 10 seconds.'), 'linux', 'Recording did not start. The recorder did not start in time. Check that your audio devices are connected, then try again.'],
    [failed('RECORDER_FAILED', 'Recorder failed: [WinError 5] Access is denied'), 'win32', 'Recording did not start. A file could not be saved. Close other programs that may use it, then try again.'],
    // No permission advice for a cause that nobody knows, whatever words the text has.
    [failed('RECORDER_FAILED', 'Recorder failed: permission or device access'), 'darwin', UNKNOWN],
    [failed(undefined, 'Odd.'), 'win32', UNKNOWN],
    [new Error("Error invoking remote method 'start-recording': Error: spawn C:\\Users\\Jane\\python.exe EPERM"), 'win32', UNKNOWN],
    [{ success: false, code: 'MISSING_MICROPHONE_SELECTION', message: 'Select a microphone before starting this recording.' }, 'win32', 'Recording did not start. Select a microphone before starting this recording.'],
  ]) {
    const told = describeStartFailure(failure, hostFamily);
    assert.equal(told.message, message, failure.message);
    assert.equal(told.needsPermission, false);
    assert.doesNotMatch(told.details, /Jane/);
  }
  // Only a denied permission offers System Settings.
  assert.deepEqual(describeStartFailure(failed('PERMISSION_DENIED', 'Screen capture was denied'), 'darwin'), {
    message: 'Recording did not start. macOS has not allowed AvaNevis to record desktop audio. Allow it in System Settings > Privacy & Security, then try again.',
    details: 'Screen capture was denied',
    needsPermission: true,
  });
});

test('every code that a recorder or main gives a failed start has its own sentence', () => {
  const unknown = describeStartFailure({ code: 'STARTUP_FAILED' }, 'linux').message;
  for (const reason of ['MIC_START_FAILED', 'MIC_START_TIMEOUT', 'MIC_NOT_FOUND', 'DESKTOP_START_FAILED', 'DESKTOP_START_TIMEOUT', 'DESKTOP_NOT_FOUND', 'PERMISSION_DENIED',
    'NO_DESKTOP_AUDIO_BACKEND', 'DEVICE_QUERY_FAILED', 'DEVICE_ENUMERATION_FAILED', 'CAPTURE_SPOOL_OPEN_FAILED', 'START_TIMEOUT', 'RECORDER_NOT_STARTED', 'TOO_MANY_OPEN_FILES', 'RECORDER_EXITED']) {
    for (const hostFamily of ['win32', 'darwin', 'linux']) {
      const { message } = describeStartFailure({ code: 'STARTUP_FAILED', reason }, hostFamily);
      assert.notEqual(message, unknown, reason);
      assert.doesNotMatch(message, /capture|for good/i, reason);
    }
  }
});

test('a warning about lost desktop audio never shows the text of the exception', () => {
  const LOST_DESKTOP = new Set(['DESKTOP_RECORDING_FAILED']);
  const lost = { code: 'DESKTOP_RECORDING_FAILED', message: 'Desktop audio recording failed: [Errno -9999]. Continuing with microphone audio only.', help: 'Desktop audio capture failed. The saved file will contain microphone audio only.' };
  assert.equal(describeRecordingWarning(lost, LOST_DESKTOP), lost.help);
  assert.equal(describeRecordingWarning({ ...lost, help: undefined }, LOST_DESKTOP), 'Desktop audio is no longer recorded.');
  const startFailed = {
    code: 'DESKTOP_START_FAILED',
    message: 'Desktop monitor pulse-monitor:stale.monitor was not found. Continuing with microphone audio only.',
    help: 'Desktop audio capture failed. The saved file will contain microphone audio only.',
  };
  assert.equal(describeRecordingWarning(startFailed, LOST_DESKTOP), startFailed.help);
  const mic = { code: 'MIC_NO_DATA', message: 'No microphone audio has arrived for 10 seconds. The recording is still running.', help: 'Check that the microphone is connected and switched on.' };
  assert.equal(describeRecordingWarning(mic, LOST_DESKTOP), `${mic.message} ${mic.help}`);
});

test('the notification of a failed recording gives a plain reason by its code, and what History refused in its own words', () => {
  const { describeFailureNotice } = require('../../src/renderer/recording-outcome-helpers');
  const open = 'Open AvaNevis to see the result.';
  const refused = 'The recording has ended. Its audio is kept, but it could not be added to History.';
  for (const [failure, body] of [
    [{ code: 'RECORDING_HISTORY_SAVE_FAILED', message: refused }, refused],
    [{ code: 'DESKTOP_ONLY_SOURCE_LOST', message: 'Lost.' }, `Desktop audio was lost. ${open}`],
    [{ code: 'RECORDER_EXITED', message: 'Recorder exited unexpectedly with code 3.' }, `The recorder stopped unexpectedly. ${open}`],
    [{ code: 'QUIT_CANCEL_STOP_FAILED', message: 'Python process exited with code 1' }, `The recorder did not finish saving. ${open}`],
    [{ code: 'NEW_CODE', message: 'Broken pipe' }, open],
  ]) assert.equal(describeFailureNotice(failure), body, failure.code);
});
