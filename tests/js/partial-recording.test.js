'use strict';

// A Retry of a recording whose file is damaged, with Parakeet and with TinyASR: the real service, library, FFmpeg and
// check. Only the engines are stand-ins. The made-up TinyASR models come first.

const { createDownloader, createTinyAsrHome } = require('./tinyasr-install-fixture');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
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

for (const [engine, language] of [['tinyasr', 'lt'], ['parakeet', 'en']]) {
  test(`${engine}: a transcript is not replaced by one of a part of the recording`, { skip }, async (t) => {
    const app = openApp(t);
    await app.invoke('setup-transcription-engine', { engine: 'tinyasr', modelId: 'tinyasr-lt-lv' });
    const { meeting } = await app.record(app.audio, { engine, language });
    assert.equal((await app.settled(meeting.id)).status, 'ready', app.row(meeting.id).transcriptionError);
    await app.retry(meeting.id, { engine, language });
    assert.deepEqual(app.ran, [engine, engine], 'a whole recording is transcribed again');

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
    assert.deepEqual(app.ran, [engine, engine], 'the engine ran');
  });

  test(`${engine}: without an older transcript the words of a part are saved`, { skip }, async (t) => {
    const app = openApp(t);
    await app.invoke('setup-transcription-engine', { engine: 'tinyasr', modelId: 'tinyasr-lt-lv' });
    damage(app.audio);
    const { meeting } = await app.record(app.audio, { engine, language });
    assert.equal((await app.settled(meeting.id)).status, 'ready');
    assert.deepEqual(app.ran, [engine]);
  });
}

// Both state only the length that they still have, or none.
for (const [name, ...codec] of [['talk.opus', '-c:a', 'libopus'], ['talk.wav']]) {
  test(`a cut-off ${name} is shorter than the library knows, and a whole one is not`, { skip }, async (t) => {
    const app = openApp(t);
    await app.invoke('setup-transcription-engine', { engine: 'tinyasr', modelId: 'tinyasr-lt-lv' });
    const audio = path.join(app.home.root, name);
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=d=30.5:a=0.3:r=48000', ...codec, audio]);
    const choice = { engine: 'tinyasr', language: 'lt' };
    const { meeting } = await app.record(audio, choice, name, 30.5);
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
});
