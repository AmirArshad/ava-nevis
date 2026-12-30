'use strict';

// TinyASR as an engine of the app: its requests, its set-up handlers, a recording, a Retry and a resume, on the real
// service and the real library. The made-up models come first.

const { LOCK, createDownloader, createTinyAsrHome } = require('./tinyasr-install-fixture');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { resolveTranscriptionRequest, validateStoredRequest } = require('../../src/main/transcription-engine-resolver');
const { setupTinyAsr } = require('../../src/main/tinyasr-setup');
const { buildRecordingFacts } = require('../../src/renderer/recording-facts-helpers');
const { describeTranscriptionError } = require('../../src/renderer/transcription-error-helpers');
const { cleanupQwen3AsrTempDirs } = require('../../src/main/transcription/qwen3-asr-temp');
const { createTinyAsrApp, skip, spawnFakeTranscriber } = require('./tinyasr-app-harness');

const TINY = 'tinyasr';
const resolve = (options) => resolveTranscriptionRequest({ engine: TINY, ...options }, { generateAttemptId: () => 'attempt' });

function openApp(t, deps = {}) {
  const home = createTinyAsrHome(t);
  const downloader = createDownloader();
  const app = createTinyAsrApp(home, {
    spawnTranscriber: spawnFakeTranscriber,
    setupTinyAsrImplementation: (options) => setupTinyAsr({ ...options, downloader }),
    languageDetectorDownloader: downloader,
    ...deps,
  });
  const audio = path.join(home.root, 'talk.wav');
  fs.writeFileSync(audio, 'audio');
  const setUp = (modelId, more) => app.invoke('setup-transcription-engine', { engine: TINY, modelId, ...more });
  return { ...app, home, audio, downloader, setUp };
}

test('a request has the model of its language, and is refused without a language that has one', () => {
  assert.deepEqual(resolve({ language: 'fa' }).request, {
    schemaVersion: 1, attemptId: 'attempt', engine: TINY, modelId: 'tinyasr-fa', variant: 'fa, beam 1', artifactRevision: LOCK.revision, language: 'fa',
  });
  for (const language of [undefined, null, '', ' ', 'auto', 'Auto']) assert.equal(resolve({ language }).code, 'TINYASR_LANGUAGE_REQUIRED', String(language));
  for (const language of ['fil', 'mt', 'xx', 'fa-IR']) assert.equal(resolve({ language }).code, 'TINYASR_UNSUPPORTED_LANGUAGE', language);
  assert.equal(resolve({ language: 'fa', modelId: 'tinyasr-ar' }).code, 'TINYASR_SELECTION_UNAVAILABLE');
  assert.equal(resolve({ language: 'fa', modelPath: '/tmp/x' }).code, 'TINYASR_SELECTION_UNAVAILABLE');
  // It only has the processor, so a device is no part of its request.
  assert.equal('device' in resolve({ language: 'fa', device: 'cuda' }).request, false);
});

test('a stored request runs exactly as it was saved, or not at all', () => {
  const { request } = resolve({ language: 'sr-Latn' });
  assert.deepEqual(validateStoredRequest(request).request, request);
  for (const change of [{ artifactRevision: 'a'.repeat(40) }, { modelId: 'tinyasr-ar' }, { variant: 'sr, beam 1' }, { modelId: undefined }]) {
    assert.equal(validateStoredRequest({ ...request, ...change }).code, 'TINYASR_SELECTION_UNAVAILABLE', JSON.stringify(change));
  }
});

test('the handlers set up, check, list, and remove one model', { skip }, async (t) => {
  const app = openApp(t);
  const statusOf = async () => app.invoke('get-transcription-engine-status', { engine: TINY });
  assert.equal((await statusOf()).status, 'not-installed');
  const done = await app.setUp('tinyasr-fa');
  assert.deepEqual([done.ok, done.modelId, done.installedModels], [true, 'tinyasr-fa', ['tinyasr-fa']], done.message);
  const progress = app.events.filter(([channel]) => channel === 'transcription-engine-setup-progress').map(([, payload]) => payload);
  assert.ok(progress.every((event) => event.engine === TINY && event.modelId === 'tinyasr-fa' && event.label === 'TinyASR Persian'));
  assert.deepEqual([...new Set(progress.map((event) => event.phase))], ['downloading', 'downloading-model', 'waiting-for-validation', 'validating', 'completed']);
  assert.equal((await app.invoke('validate-transcription-engine', { engine: TINY, modelId: 'tinyasr-fa' })).ok, true);
  assert.deepEqual(app.children.map(({ args }) => args[3]), ['validate', 'validate']);
  assert.deepEqual(app.service.getActiveDownloadsSnapshot(), []);
  const removed = await app.invoke('remove-transcription-engine', { engine: TINY, modelId: 'tinyasr-fa' });
  assert.deepEqual([removed.ok, removed.removedModels, removed.removedShared, removed.status], [true, ['tinyasr-fa'], ['silero-vad'], 'not-installed']);
  for (const channel of ['setup-transcription-engine', 'validate-transcription-engine', 'remove-transcription-engine']) {
    assert.equal((await app.invoke(channel, { engine: TINY })).code, 'TINYASR_SELECTION_UNAVAILABLE', channel);
  }
});

test('the check finds damaged files, and a Repair brings them back', { skip }, async (t) => {
  const app = openApp(t);
  await app.setUp('tinyasr-fa');
  fs.writeFileSync(app.home.fileOf('tinyasr-fa', 'fa.tzf'), Buffer.alloc(64));
  const checked = await app.invoke('validate-transcription-engine', { engine: TINY, modelId: 'tinyasr-fa' });
  assert.deepEqual([checked.ok, checked.code], [false, 'TINYASR_ARTIFACT_INVALID']);
  assert.equal((await app.invoke('get-transcription-engine-status', { engine: TINY })).status, 'repair-required');
  assert.equal((await app.setUp('tinyasr-fa', { operation: 'repair' })).status, 'ready');
});

test('a running set-up is in the list of downloads, keeps others out, and ends with a cancel', { skip }, async (t) => {
  let app;
  const seen = {};
  const setupTinyAsrImplementation = async ({ cancelSignal }) => {
    seen.list = app.service.getActiveDownloadsSnapshot().map(({ id, label, source, operation, cancellable }) => ({ id, label, source, operation, cancellable }));
    seen.second = await app.setUp('tinyasr-ar');
    seen.removal = await app.invoke('remove-transcription-engine', { engine: TINY, modelId: 'tinyasr-ar' });
    await app.invoke('cancel-transcription-engine-setup', { engine: TINY });
    assert.equal(cancelSignal.aborted, true);
    throw new Error('stopped');
  };
  app = openApp(t, { setupTinyAsrImplementation });
  const ended = await app.setUp('tinyasr-fa', { operation: 'repair' });
  assert.deepEqual([ended.ok, ended.code], [false, 'AI_ADDON_SETUP_CANCELLED']);
  assert.deepEqual(seen.list, [{ id: 'tinyasr:tinyasr-fa', label: 'TinyASR Persian', source: TINY, operation: 'repair', cancellable: true }]);
  assert.deepEqual([seen.second.code, seen.removal.code], ['TINYASR_SETUP_BUSY', 'TINYASR_SETUP_BUSY']);
  assert.equal(app.events.at(-1)[1].phase, 'cancelled');
});

test('neither a test of a model nor its removal runs beside a transcription', { skip }, async (t) => {
  let finish;
  const app = openApp(t, {
    // Stays until the test lets it go.
    spawnTranscriber: (args) => {
      if (args.includes('validate')) return spawnFakeTranscriber(args);
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
      finish = () => child.emit('close', 1);
      return child;
    },
  });
  await app.setUp('tinyasr-fa');
  const { meeting } = await app.record(app.audio, { engine: TINY, language: 'fa' });
  while (!finish) await new Promise((done) => { setTimeout(done, 5); });
  const tests = () => app.children.filter(({ args }) => args.includes('validate')).length;
  const before = tests();
  const check = app.invoke('validate-transcription-engine', { engine: TINY, modelId: 'tinyasr-fa' });
  const removal = await app.invoke('remove-transcription-engine', { engine: TINY, modelId: 'tinyasr-fa' });
  await new Promise((done) => { setTimeout(done, 200); });
  assert.deepEqual([tests(), removal.code, fs.existsSync(app.home.fileOf('tinyasr-fa', 'fa.tzf'))], [before, 'TINYASR_SETUP_BUSY', true]);
  finish();
  await app.settled(meeting.id);
  assert.equal((await check).ok, true);
  assert.equal(tests(), before + 1);
});

test('a removal is refused while a transcription runs', { skip }, async (t) => {
  const app = openApp(t, { hasPendingAiComputeWork: () => true });
  await app.setUp('tinyasr-fa');
  assert.equal((await app.invoke('remove-transcription-engine', { engine: TINY, modelId: 'tinyasr-fa' })).code, 'TINYASR_SETUP_BUSY');
  assert.ok(fs.existsSync(app.home.fileOf('tinyasr-fa', 'fa.tzf')));
});

test('a cancel and the time limit both end the test program of a set-up', { skip }, async (t) => {
  for (const way of ['cancel', 'time limit']) {
    let killed = 0;
    const app = openApp(t, {
      spawnTranscriber: () => Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() }),
      terminateProcessBestEffort: async (child) => { child.emit('close', null); killed += 1; },
      ...(way === 'cancel' ? {} : {
        runWallClockComputeAction: async ({ action, terminateProcess }) => {
          let child;
          const result = action((started) => { child = started; });
          while (!app.children.some(({ args }) => args.includes('validate'))) await new Promise((done) => { setTimeout(done, 5); });
          await terminateProcess(child);
          return result;
        },
      }),
    });
    const setUp = app.setUp('tinyasr-fa');
    if (way === 'cancel') {
      while (!app.children.some(({ args }) => args.includes('validate'))) await new Promise((done) => { setTimeout(done, 5); });
      await app.invoke('cancel-transcription-engine-setup', { engine: TINY });
    }
    assert.deepEqual([(await setUp).ok, killed], [false, 1], way);
  }
});

test('the Microsoft Store version may set up a model, because it is data', { skip }, async (t) => {
  const app = openApp(t, { distributionMode: { isStoreBuild: true, allowsRuntimeCodeDownload: false } });
  assert.equal((await app.setUp('tinyasr-fa')).ok, true);
});

test('a recording is transcribed, saved with its facts and captions, and a Retry uses the same engine', { skip }, async (t) => {
  const app = openApp(t);
  await app.setUp('tinyasr-bg-sr-hr-bs-sl-mk');
  const { meeting, enqueued } = await app.record(app.audio, { engine: TINY, language: 'sr-Latn' });
  assert.equal(enqueued, true);
  assert.equal((await app.settled(meeting.id)).status, 'ready');
  const first = app.row(meeting.id);
  assert.deepEqual([first.transcriptionStatus, first.transcriptionEngine, first.model, first.language, first.transcriptionDevice, first.transcriptionComputeType],
    ['completed', TINY, 'tinyasr-bg-sr-hr-bs-sl-mk', 'sr-Latn', 'cpu', 'int4']);
  const shown = await app.client.getMeeting(meeting.id);
  const captions = JSON.parse(fs.readFileSync(shown.captionsPath, 'utf8'));
  assert.deepEqual([captions.engine, captions.cues[0].text], [TINY, 'New text.']);
  const { engine, items } = buildRecordingFacts(shown, { hasTranscript: true });
  assert.deepEqual([engine.text, items.at(-1).text], ['TinyASR', 'Serbian (Latin)']);
  assert.deepEqual(engine.more, [
    { label: 'Language asked for', value: 'Serbian (Latin)' }, { label: 'Model precision', value: '4-bit integer (int4)', code: 'int4' },
    { label: 'Engine build', value: 'sr_latn, beam 1', code: 'sr_latn, beam 1' },
  ]);

  await app.retry(meeting.id);
  const second = app.row(meeting.id);
  assert.deepEqual([second.transcriptionResult.engine, second.language], [TINY, 'sr-Latn']);
  assert.notEqual(second.transcriptPath, first.transcriptPath);
  assert.equal(fs.existsSync(first.transcriptPath), false);
});

test('a Retry with TinyASR takes the language it is given, else the one that was detected, and asks nothing about the processor', { skip }, async (t) => {
  const app = openApp(t);
  await app.setUp('tinyasr-lt-lv');
  const { meeting } = await app.record(app.audio, { engine: TINY, language: 'lt' });
  await app.settled(meeting.id);
  const library = path.join(app.recordingsDir, 'meetings.json');
  const change = (fields) => fs.writeFileSync(library, JSON.stringify([{ ...app.row(meeting.id), ...fields }]));
  const gpu = resolveTranscriptionRequest({ engine: 'parakeet', language: 'de', device: process.platform === 'darwin' ? 'metal' : 'cuda' }, { platform: process.platform, arch: process.arch, osRelease: '24.0.0' });
  change({ transcriptionRequest: { ...gpu.request, attemptId: '00000000-0000-4000-8000-000000000001' }, language: 'lv', detectedLanguage: 'lv', languageSource: 'parakeet-v3-auto' });
  await app.retry(meeting.id, { engine: TINY });
  assert.equal(app.row(meeting.id).language, 'lv');
  await app.retry(meeting.id, { engine: TINY, language: 'lt' });
  assert.equal(app.row(meeting.id).language, 'lt');
});

test('after a save that failed, a Retry uses the request that was kept, or the language that is named now', { skip }, async (t) => {
  for (const [selection, language] of [[{ engine: TINY }, 'lt'], [undefined, 'lt'], [{ engine: TINY, language: 'lv' }, 'lv']]) {
    const kept = resolveTranscriptionRequest({ engine: TINY, language: 'lt' }).request;
    const app = openApp(t);
    await app.setUp('tinyasr-lt-lv');
    const { meeting } = await app.record(app.audio, { engine: TINY, language: 'lt' });
    await app.settled(meeting.id);
    // The library has the recording, but nothing about its request. A new service knows no save of it.
    const { transcriptionRequest: _request, transcriptionResult: _result, ...row } = app.row(meeting.id);
    fs.writeFileSync(path.join(app.recordingsDir, 'meetings.json'), JSON.stringify([{ ...row, transcriptionStatus: 'failed', language: 'en' }]));
    const again = createTinyAsrApp(app.home, { spawnTranscriber: spawnFakeTranscriber, consumeCapturedTranscriptionRequest: () => kept });
    await again.retry(meeting.id, selection);
    assert.equal(again.row(meeting.id).transcriptionResult.language, language, JSON.stringify(selection));
  }
});

test('a Retry without the model changes nothing and says what to do', { skip }, async (t) => {
  const app = openApp(t);
  await app.setUp('tinyasr-fa');
  const { meeting } = await app.record(app.audio, { engine: TINY, language: 'fa' });
  await app.settled(meeting.id);
  await app.invoke('remove-transcription-engine', { engine: TINY, modelId: 'tinyasr-fa' });
  const before = app.row(meeting.id);
  for (const [damage, text] of [
    [() => {}, 'Set up TinyASR Persian in Settings > Transcription first.'],
    [() => fs.mkdirSync(path.join(app.home.modelsRoot, 'tinyasr-fa'), { recursive: true }), 'Repair TinyASR Persian in Settings > Transcription first.'],
    [() => fs.rmSync(app.home.cliPath), 'The TinyASR program that ships with AvaNevis is missing or damaged.'],
  ]) {
    damage();
    await assert.rejects(app.retry(meeting.id), (error) => {
      assert.equal(error.message, text);
      assert.equal(describeTranscriptionError(new Error(`Error invoking remote method 'retry-transcription': Error: ${text}`)).known, true);
      return true;
    });
    assert.deepEqual(app.row(meeting.id), before);
  }
});

test('a request that waited while the app was closed runs as it was saved', { skip }, async (t) => {
  const closed = openApp(t, { enqueueAiComputeAction: () => new Promise(() => {}) });
  await setupTinyAsr({ ...closed.home, modelId: 'tinyasr-nl-sv-no-da-is-af', downloader: closed.downloader, runSmokeValidation: async () => {} });
  const { meeting } = await closed.record(closed.audio, { engine: TINY, language: 'nb' });
  const waiting = closed.row(meeting.id);
  assert.deepEqual([waiting.transcriptionStatus, waiting.transcriptionRequest.variant], ['pending', 'no-Bokmål, beam 1']);

  const app = createTinyAsrApp(closed.home, { spawnTranscriber: spawnFakeTranscriber });
  assert.deepEqual((await app.service.resumePendingTranscriptions()).meetingIds, [meeting.id]);
  assert.equal((await app.settled(meeting.id)).status, 'ready');
  const { transcriptionRequest, transcriptionResult } = app.row(meeting.id);
  assert.deepEqual(transcriptionRequest, waiting.transcriptionRequest);
  assert.deepEqual([transcriptionResult.attemptId, transcriptionResult.variant, transcriptionResult.language], [transcriptionRequest.attemptId, 'no-Bokmål, beam 1', 'nb']);
});

test('a waiting request that this version cannot read stays, waits for the person, and gives way to a Retry', { skip }, async (t) => {
  for (const newer of [{ schemaVersion: 2 }, { engine: 'later' }, { variant: 'lt; beam 1' }]) {
    const closed = openApp(t, { enqueueAiComputeAction: () => new Promise(() => {}) });
    await setupTinyAsr({ ...closed.home, modelId: 'tinyasr-lt-lv', downloader: closed.downloader, runSmokeValidation: async () => {} });
    const { meeting } = await closed.record(closed.audio, { engine: TINY, language: 'lt' });
    const library = path.join(closed.recordingsDir, 'meetings.json');
    const saved = { ...closed.row(meeting.id).transcriptionRequest, ...newer };
    fs.writeFileSync(library, JSON.stringify([{ ...closed.row(meeting.id), transcriptionRequest: saved }]));

    const app = createTinyAsrApp(closed.home, { spawnTranscriber: spawnFakeTranscriber });
    const { meetingIds, skipped } = await app.service.resumePendingTranscriptions();
    assert.deepEqual([meetingIds, skipped.map(({ code, error }) => [code, error])], [[],
      [['TRANSCRIPTION_WAITS_FOR_USER', 'Another version of AvaNevis saved how to transcribe this recording. Open the recording in Library to retry.']]]);
    assert.deepEqual(app.service.getTranscriptionQueueStatePayload().waitingForUser, [meeting.id]);
    assert.deepEqual([app.row(meeting.id).transcriptionRequest, app.row(meeting.id).transcriptionStatus], [saved, 'pending']);

    await app.retry(meeting.id, { engine: TINY, language: 'lt' });
    assert.deepEqual([app.row(meeting.id).transcriptionStatus, app.row(meeting.id).transcriptionRequest.variant], ['completed', 'lt, beam 1']);
  }
});

test('a stored request of a model that this version does not have stays readable and is not run', { skip }, async (t) => {
  const app = openApp(t);
  await app.setUp('tinyasr-fa');
  const { meeting } = await app.record(app.audio, { engine: TINY, language: 'fa' });
  await app.settled(meeting.id);
  const row = app.row(meeting.id);
  const newer = { modelId: 'tinyasr-xx', variant: 'xx, beam 4', language: 'xx', artifactRevision: 'b'.repeat(40) };
  fs.writeFileSync(path.join(app.recordingsDir, 'meetings.json'), JSON.stringify([{ ...row, transcriptionResult: { ...row.transcriptionResult, ...newer }, transcriptionRequest: { ...row.transcriptionRequest, ...newer } }]));
  const shown = await app.client.getMeeting(meeting.id);
  assert.deepEqual([shown.transcriptionResult.modelId, shown.transcriptionResult.variant], ['tinyasr-xx', 'xx, beam 4']);
  await assert.rejects(app.retry(meeting.id), { code: 'TINYASR_UNSUPPORTED_LANGUAGE' });
});

test('the next start removes the sound that a killed TinyASR job left', async (t) => {
  const { userDataDir } = createTinyAsrHome(t);
  const left = path.join(userDataDir, 'temp', TINY, 'avanevis-tinyasr-1');
  fs.mkdirSync(left, { recursive: true });
  fs.writeFileSync(path.join(left, 'sound.wav'), 'x');
  // The app names a folder by its real path: Windows can shorten the name of a person, and /var is a link on a Mac.
  const realPath = fs.realpathSync.native(left);
  assert.deepEqual((await cleanupQwen3AsrTempDirs(userDataDir)).removed, [realPath]);
  assert.equal(fs.existsSync(left), false);
});
