'use strict';

// A Retry of a recording whose file is damaged, with each of the three engines: the real service, library, FFmpeg and
// check. Only the engines are stand-ins. The made-up TinyASR models come first.

const { createDownloader, createTinyAsrHome } = require('./tinyasr-install-fixture');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { setupTinyAsr } = require('../../src/main/tinyasr-setup');
const { describeTranscriptionError } = require('../../src/renderer/transcription-error-helpers');
const { readMeasuredSeconds } = require('../../src/main/transcription/partial-recording');
const { createTinyAsrApp, skip: withoutPython, spawnFakeTranscriber } = require('./tinyasr-app-harness');

const skip = withoutPython || (spawnSync('ffmpeg', ['-version']).error ? 'needs ffmpeg' : false);
const KEPT = 'Transcription failed. Only a part of this recording can be read, because its file is damaged. The transcript it already has was kept, because a new one would miss words.';

function openApp(t) {
  const home = createTinyAsrHome(t);
  const ran = [];
  const app = createTinyAsrApp(home, {
    spawnTranscriber: (args) => { if (args.includes('transcribe')) ran.push('tinyasr'); return spawnFakeTranscriber(args); },
    setupTinyAsrImplementation: (options) => setupTinyAsr({ ...options, downloader: createDownloader() }),
    languageDetectorDownloader: createDownloader(),
    getParakeetStatusForImport: async () => ({ status: 'ready' }),
    getParakeetStatusForJob: async ({ adapterId }) => {
      const { getAdapterSpec } = require('../../src/main/transcription-engine-catalog');
      const { runtimeLockId, artifactRevision } = getAdapterSpec(adapterId);
      return { status: 'ready', runtimeDir: 'runtime', runtimeLockId, artifactRevision };
    },
    resolveDefaultParakeetAdapterId: () => null,
    probeParakeetRuntime: async (_dir, { expectedDevice }) => ({ deviceAvailable: true, device: expectedDevice }),
    runParakeetProcessForJob: async ({ candidatePath, request }) => {
      ran.push('parakeet');
      fs.writeFileSync(candidatePath, '# Audio Transcript\n\n## Transcript\n\nNew text.\n');
      const { getAdapterSpec } = require('../../src/main/transcription-engine-catalog');
      return { text: 'New text.', segments: [], duration: 1, engine: 'parakeet', language: 'en', device: getAdapterSpec(request.adapterId).device, computeType: 'int8' };
    },
    getQwen3AsrStatusImplementation: async ({ modelId }) => ({ status: 'ready', models: [{ id: modelId, status: 'ready' }] }),
    detectQwen3AsrCuda13: async () => false,
    detectCpuAvx2SupportImplementation: async () => true,
    verifyQwen3AsrModelFilesImplementation: async () => { ran.push('qwen3-asr files'); },
    verifyQwen3AsrRuntimeFilesImplementation: async () => ({ executablePath: 'crispasr' }),
    runQwen3AsrProcessForJob: async ({ candidatePath, device }) => {
      ran.push('qwen3-asr');
      fs.writeFileSync(candidatePath, '# Audio Transcript\n\n## Transcript\n\nNew text.\n');
      return { text: 'New text.', segments: [], duration: 1, engine: 'qwen3-asr', language: 'zh', device };
    },
  });
  const audio = path.join(home.root, 'talk.flac');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=d=30:a=0.3:r=16000', audio]);
  return { ...app, home, audio, ran };
}

/** Zeros from the middle to the end. The header still says how long the recording was. */
function damage(file) {
  const bytes = fs.readFileSync(file);
  fs.writeFileSync(file, bytes.fill(0, Math.floor(bytes.length / 2)));
}

// What a whole job with the engine leaves in `ran`. The files of Qwen3-ASR are only checked behind the guard.
const ENGINES = [['tinyasr', 'lt', ['tinyasr']], ['parakeet', 'en', ['parakeet']], ['qwen3-asr', 'zh', ['qwen3-asr files', 'qwen3-asr']]];

for (const [engine, language, job] of ENGINES) {
  test(`${engine}: a transcript is not replaced by one of a part of the recording`, { skip }, async (t) => {
    const app = openApp(t);
    await app.invoke('setup-transcription-engine', { engine: 'tinyasr', modelId: 'tinyasr-lt-lv' });
    const { meeting } = await app.record(app.audio, { engine, language });
    assert.equal((await app.settled(meeting.id)).status, 'ready', app.row(meeting.id).transcriptionError);
    await app.retry(meeting.id, { engine, language });
    assert.deepEqual(app.ran, [...job, ...job], 'a whole recording is transcribed again');

    const before = app.row(meeting.id);
    const text = fs.readFileSync(before.transcriptPath, 'utf8');
    damage(before.audioPath);
    await assert.rejects(app.retry(meeting.id, { engine, language }), (error) => {
      assert.equal(describeTranscriptionError(new Error(`Error invoking remote method 'retry-transcription': Error: ${error.message}`)).message, KEPT);
      return true;
    });
    const after = app.row(meeting.id);
    assert.deepEqual([after.transcriptPath, after.captionsPath, after.transcriptionResult], [before.transcriptPath, before.captionsPath, before.transcriptionResult]);
    assert.equal(fs.readFileSync(before.transcriptPath, 'utf8'), text);
    assert.deepEqual([after.transcriptionStatus, describeTranscriptionError(after.transcriptionError).message], ['failed', KEPT]);
    assert.deepEqual(app.ran, [...job, ...job], 'the engine ran');

    // The same request, saved by a Retry that the end of the app cut short.
    await app.client.stageTranscriptionRequest(meeting.id, { ...after.transcriptionRequest, attemptId: crypto.randomUUID() });
    assert.equal(app.row(meeting.id).transcriptionStatus, 'pending');
    assert.deepEqual((await app.service.resumePendingTranscriptions()).meetingIds, [meeting.id]);
    assert.equal((await app.settled(meeting.id)).status, 'failed');
    const resumed = app.row(meeting.id);
    assert.deepEqual([resumed.transcriptPath, resumed.transcriptionStatus, describeTranscriptionError(resumed.transcriptionError).message],
      [before.transcriptPath, 'failed', KEPT]);
    assert.equal(fs.readFileSync(before.transcriptPath, 'utf8'), text);
    assert.deepEqual(app.ran, [...job, ...job], 'the engine ran after a restart');
  });

  test(`${engine}: a part of the recording replaces the transcript once the person asked for it`, { skip }, async (t) => {
    const app = openApp(t);
    await app.invoke('setup-transcription-engine', { engine: 'tinyasr', modelId: 'tinyasr-lt-lv' });
    const { meeting } = await app.record(app.audio, { engine, language });
    await app.settled(meeting.id);
    const before = app.row(meeting.id);
    damage(before.audioPath);
    const ask = (more) => app.invoke('retry-transcription', { meetingId: meeting.id, transcriptionSelection: { engine, language }, ...more });
    for (const isPartAccepted of ['true', 1, false]) await assert.rejects(ask({ isPartAccepted }), /Only a part of this recording/);
    assert.deepEqual([app.row(meeting.id).transcriptPath, app.ran], [before.transcriptPath, job]);

    await ask({ isPartAccepted: true });
    const after = app.row(meeting.id);
    assert.equal(after.transcriptionStatus, 'completed');
    assert.notEqual(after.transcriptPath, before.transcriptPath);
    assert.deepEqual(app.ran, [...job, ...job]);
    // The yes counted for one transcription.
    await assert.rejects(ask({}), /Only a part of this recording/);
    assert.equal(app.row(meeting.id).transcriptPath, after.transcriptPath);
  });

  test(`${engine}: without an older transcript the words of a part are saved`, { skip }, async (t) => {
    const app = openApp(t);
    await app.invoke('setup-transcription-engine', { engine: 'tinyasr', modelId: 'tinyasr-lt-lv' });
    damage(app.audio);
    const { meeting } = await app.record(app.audio, { engine, language });
    assert.equal((await app.settled(meeting.id)).status, 'ready');
    assert.deepEqual(app.ran, job);
  });
}

// Both state only the length that they still have, or none. A length of whole seconds is measured like any other.
for (const [name, seconds, ...codec] of [['talk.opus', 30.5, '-c:a', 'libopus'], ['talk.wav', 30.5], ['talk.opus', 30, '-c:a', 'libopus'], ['talk.wav', 30]]) {
  test(`a cut-off ${name} of ${seconds} seconds is shorter than the library knows, and a whole one is not`, { skip }, async (t) => {
    const app = openApp(t);
    await app.invoke('setup-transcription-engine', { engine: 'tinyasr', modelId: 'tinyasr-lt-lv' });
    const audio = path.join(app.home.root, name);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `anoisesrc=d=${seconds}:a=0.3:r=48000`, ...codec, audio]);
    const choice = { engine: 'tinyasr', language: 'lt' };
    const { meeting } = await app.record(audio, choice, name, seconds);
    await app.settled(meeting.id);
    await app.retry(meeting.id, choice);
    const before = app.row(meeting.id);
    assert.deepEqual([before.transcriptionStatus, app.ran.length], ['completed', 2]);

    fs.truncateSync(before.audioPath, Math.floor(fs.statSync(before.audioPath).size / 2));
    await assert.rejects(app.retry(meeting.id, choice), /^Error: Only a part of this recording can be read/);
    assert.deepEqual([app.row(meeting.id).transcriptPath, fs.existsSync(before.transcriptPath), app.ran.length], [before.transcriptPath, true, 2]);
  });
}

test('only a length that the app counted itself is compared', () => {
  const read = (durationSeconds, name = 'meeting_20261230_101112.opus') => readMeasuredSeconds({ durationSeconds }, path.join('recordings', name));
  assert.equal(read(61.37), 61.37);
  assert.equal(read(61.37, 'meeting_20261230_101112_3.wav'), 61.37);
  // The scan keeps the name of a file, and takes the length from its header or from the text of a transcript.
  for (const name of ['recording_2026-12-30T10-11-12.opus', 'talk.wav', 'meeting_notes.opus']) assert.equal(read(61.37, name), null, name);
  // Whole seconds are what the text of a transcript says, also when a lost library was made again.
  for (const seconds of [61, 0, -1.5, null, undefined, '61.37', NaN, Infinity]) assert.equal(read(seconds), null, String(seconds));
  // The app marks the length that it measured, and only then whole seconds count.
  const marked = (meeting, name = 'meeting_20261230_101112.opus') => readMeasuredSeconds({ durationMeasured: true, ...meeting }, path.join('recordings', name));
  assert.deepEqual([marked({ durationSeconds: 61 }), marked({ durationSeconds: 61.37 })], [61, 61.37]);
  assert.equal(marked({ durationSeconds: 61 }, 'recording_2026-12-30T10-11-12.opus'), null);
  for (const mark of [false, 'true', 1]) assert.equal(marked({ durationSeconds: 61, durationMeasured: mark }), null, String(mark));
  for (const seconds of [0, -1, null, undefined, '61', NaN, Infinity]) assert.equal(marked({ durationSeconds: seconds }), null, String(seconds));
});
