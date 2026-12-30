'use strict';

// The check of the spoken language after a transcript was saved: the real service, job queue and library with a job of
// each engine. Only the programs are stand-ins. The made-up models come first, and the table is made to know them.

const { openThreeEngineApp } = require('./three-engine-app');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const TABLE = require('../../build/tinyasr/tinyasr-language-check.json');
const { LOCK } = require('../../src/main/tinyasr-model-files');
const { isLanguageInDoubt } = require('../../src/main/transcription/language-check');
const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
const { getAdapterSpec } = require('../../src/main/transcription-engine-catalog');
const { createTinyAsrApp, skip } = require('./tinyasr-app-harness');

const MEASURED_DETECTOR = TABLE.detector;
TABLE.detector = LOCK.languageDetector.sha256;

const answer = (heard) => spawn(process.execPath, ['-e', `console.log(${JSON.stringify(JSON.stringify(heard))})`]);
const failing = () => spawn(process.execPath, ['-e', 'console.error("ERROR: no"); process.exit(1)']);
const hanging = () => spawn(process.execPath, ['-e', 'console.log("started"); setInterval(() => {}, 1000)']);
// What the pinned detector can say: the list at the start of tinylid.bin. The program writes `ckb` and `kmr` as `ku-…`.
const DETECTOR_CODES = new Set(`af am ar as az ba be bg bn bs ca cs da de el en es et fa fi fr gu he hi hr hu hy id is it ja ka kk
  km kn ko ky lo lt lv mk ml mn mr ms my ne nl no or pa pl pt ro ru si sk sl sq sr sv sw ta te tg th tk tl tr tt uk ur uz vi yue zh
  ku-Sorani ku-Kurmanji`.split(/\s+/));
const SURE = { certainty: 0.99, speechSeconds: 60 };
const WRONG = { ...SURE, language: 'ko' };
const ENGINES = [['tinyasr', 'lt'], ['parakeet', 'en'], ['qwen3-asr', 'fa']];

/** An app with the model, and the files of the check unless `withFiles` is false. `heard` can be changed between jobs. */
async function openApp(t, { heard = WRONG, spawnLanguageCheck, withFiles = true, ...deps } = {}) {
  const state = { heard, asked: [], sawSaved: [] };
  const app = openThreeEngineApp(t, {
    spawnLanguageCheck: (args) => {
      state.asked.push(args);
      const [row] = JSON.parse(fs.readFileSync(path.join(app.recordingsDir, 'meetings.json'), 'utf8'));
      state.sawSaved.push([row.transcriptionStatus, fs.existsSync(row.transcriptPath), app.ran.length]);
      return spawnLanguageCheck ? spawnLanguageCheck(state) : answer(state.heard);
    },
    ...deps,
  });
  await app.invoke('setup-transcription-engine', { engine: 'tinyasr', modelId: 'tinyasr-lt-lv' });
  const files = path.join(app.home.modelsRoot, 'language-detector');
  assert.equal(fs.existsSync(files), true);
  if (!withFiles) fs.rmSync(files, { recursive: true });
  const audio = path.join(app.home.root, 'talk.wav');
  fs.writeFileSync(audio, 'audio');
  const start = app.record;
  const record = async (engine, language) => {
    const { meeting: { id } } = await start(audio, { engine, language });
    return { id, job: await app.settled(id), row: app.row(id) };
  };
  return Object.assign(app, { state, files, record, start });
}
const doubtOf = (row) => row.transcriptionResult.languageDoubt;
const tempOf = (app) => { const dir = path.join(app.home.userDataDir, 'temp', 'tinyasr'); return fs.existsSync(dir) ? fs.readdirSync(dir) : []; };
const until = async (isDone) => { while (!isDone()) await new Promise((resolve) => { setTimeout(resolve, 10); }); };

for (const [engine, language] of ENGINES) {
  test(`${engine}: a doubt is stored with the saved transcript, and a new transcript drops it`, { skip }, async (t) => {
    const app = await openApp(t);
    const { id, job, row } = await app.record(engine, language);
    assert.deepEqual([job.status, job.phase, row.transcriptionStatus, row.transcriptionError, doubtOf(row)], ['ready', 'completed', 'completed', null, true]);
    assert.deepEqual([row.transcriptionResult.language, row.transcriptionResult.engine], [language, engine]);
    // It starts when the transcript is in the library and the engine has ended, with the recording itself.
    assert.deepEqual(app.state.sawSaved, [['completed', true, app.ran.length]]);
    const valueOf = (name) => app.state.asked[0][app.state.asked[0].indexOf(name) + 1];
    assert.equal(valueOf('--audio-path'), row.audioPath);
    assert.deepEqual([valueOf('--language-path'), valueOf('--speech-path')], ['tinylid.bin', 'silero_vad.onnx'].map((name) => path.join(app.files, name)));
    assert.deepEqual(tempOf(app), []);
    assert.equal((await app.client.getMeeting(id)).transcriptionResult.languageDoubt, true);
    assert.equal((await app.client.listMeetings())[0].transcriptionResult.languageDoubt, true);
    const text = fs.readFileSync(row.transcriptPath, 'utf8');
    assert.doesNotMatch(JSON.stringify(row), /"ko"/);

    app.state.heard = { ...SURE, language };
    await app.retry(id, { engine, language });
    assert.deepEqual([doubtOf(app.row(id)), app.state.asked.length], [undefined, 2]);
    assert.equal(fs.readFileSync(app.row(id).transcriptPath, 'utf8'), text);
  });

  test(`${engine}: whatever goes wrong in the check, the job ends well and says nothing`, { skip }, async (t) => {
    t.mock.method(console, 'warn', () => {});
    for (const [word, options, isAsked = true] of [
      ['a failed program', { spawnLanguageCheck: failing }],
      ['an answer that is none', { heard: 'text' }],
      ['nothing heard', { heard: { language: null, certainty: null, speechSeconds: 0 } }],
      ['missing files', { withFiles: false }, false],
    ]) {
      const app = await openApp(t, options);
      const { id, job, row } = await app.record(engine, language);
      assert.deepEqual([job.status, job.phase, row.transcriptionStatus, row.transcriptionError, 'languageDoubt' in row.transcriptionResult],
        ['ready', 'completed', 'completed', null, false], word);
      assert.equal(app.state.asked.length, isAsked ? 1 : 0, word);
      // A Retry answers the page with the job, so an error of the check that got out would be shown there.
      const again = await app.retry(id, { engine, language });
      assert.equal(again.meeting.transcriptionStatus, 'completed', word);
      assert.deepEqual(tempOf(app), [], word);
    }
  });

  test(`${engine}: a cancel ends only the check, and the transcript is ready`, { skip }, async (t) => {
    t.mock.method(console, 'warn', () => {});
    let child;
    const app = await openApp(t, { spawnLanguageCheck: () => { child = hanging(); return child; } });
    const audio = path.join(app.home.root, 'talk.wav');
    const { meeting: { id } } = await app.start(audio, { engine, language });
    await until(() => child);
    await app.invoke('cancel-pending-transcription', { meetingId: id });
    const job = await app.settled(id);
    const row = app.row(id);
    assert.deepEqual([job.status, job.phase, row.transcriptionStatus, row.transcriptionError, doubtOf(row)], ['ready', 'completed', 'completed', null, undefined]);
    assert.ok(fs.readFileSync(row.transcriptPath, 'utf8').includes('New text.'));
    assert.notEqual(child.signalCode ?? child.exitCode, null, 'the check still runs');
    // Nothing of the cancel is left for the next job.
    assert.equal((await app.service.resumePendingTranscriptions()).meetingIds.length, 0);
  });

  test(`${engine}: Quit in the check keeps the saved transcript, and nothing starts again`, { skip }, async (t) => {
    t.mock.method(console, 'warn', () => {});
    let child;
    let quitting = false;
    const app = await openApp(t, { isQuitCommitted: () => quitting, spawnLanguageCheck: () => { child = hanging(); return child; } });
    const audio = path.join(app.home.root, 'talk.wav');
    const { meeting: { id } } = await app.start(audio, { engine, language });
    await until(() => child);
    quitting = true;
    child.kill();
    await until(() => !app.computeQueue.hasPendingWork());
    const row = app.row(id);
    assert.deepEqual([row.transcriptionStatus, row.transcriptionError, doubtOf(row)], ['completed', null, undefined]);
    assert.ok(fs.readFileSync(row.transcriptPath, 'utf8').includes('New text.'));
    const next = createTinyAsrApp(app.home, {});
    assert.deepEqual((await next.service.resumePendingTranscriptions()).meetingIds, []);
  });
}

test('a recording that is deleted in the check stays deleted', { skip }, async (t) => {
  t.mock.method(console, 'warn', () => {});
  let child;
  const app = await openApp(t, { spawnLanguageCheck: () => { child = hanging(); return child; } });
  const { meeting: { id } } = await app.start(path.join(app.home.root, 'talk.wav'), { engine: 'tinyasr', language: 'lt' });
  await until(() => child);
  const { generation } = await app.service.cancelJobForDelete(id);
  assert.equal(app.service.getTranscriptionQueueStatePayload().jobs.some((job) => job.meetingId === id), false);
  await app.service.clearMeetingDeleteGuard(id, generation);
});

test('a damaged detector and one that the table was not measured with give no doubt', { skip }, async (t) => {
  t.mock.method(console, 'warn', () => {});
  const damaged = await openApp(t);
  fs.writeFileSync(path.join(damaged.files, 'tinylid.bin'), Buffer.alloc(64));
  assert.equal(doubtOf((await damaged.record('tinyasr', 'lt')).row), undefined);
  assert.equal(damaged.state.asked.length, 0, 'a file that is not the pinned one was opened');

  const other = await openApp(t);
  TABLE.detector = MEASURED_DETECTOR;
  t.after(() => { TABLE.detector = LOCK.languageDetector.sha256; });
  assert.equal(doubtOf((await other.record('tinyasr', 'lt')).row), undefined);
});

test('Parakeet hears the language itself, so its transcript is compared and not the choice', { skip }, async (t) => {
  for (const [heard, doubt] of [['en', undefined], ['ko', true]]) {
    const app = await openApp(t, {
      heard: { ...SURE, language: heard },
      runParakeetProcessForJob: async ({ candidatePath, request }) => {
        fs.writeFileSync(candidatePath, '# Audio Transcript\n\n**Language:** English\n\n## Transcript\n\nThis is spoken in English.\n');
        return {
          text: 'This is spoken in English.', segments: [], duration: 1, engine: 'parakeet', language: 'en', detectedLanguage: 'en',
          languageSource: 'parakeet-v3-auto', device: getAdapterSpec(request.adapterId).device, computeType: 'int8',
        };
      },
    });
    const { row } = await app.record('parakeet', 'de');
    assert.deepEqual([row.transcriptionRequest.language, row.transcriptionResult.language, doubtOf(row)], ['de', 'en', doubt], heard);
  }
});

test('Auto-detect, and a language that the table does not have, are not checked', { skip }, async (t) => {
  const app = await openApp(t);
  for (const [engine, language] of [['parakeet', 'auto'], ['qwen3-asr', 'auto'], ['parakeet', 'mt']]) {
    assert.equal(doubtOf((await app.record(engine, language)).row), undefined, language);
  }
  assert.deepEqual(app.state.asked, []);
});

test('a closed doubt stays closed after a restart, and only the page of that transcript closes it', { skip }, async (t) => {
  const app = await openApp(t);
  const { id, row } = await app.record('tinyasr', 'lt');
  const handlers = {};
  app.client.registerIpc({ handle: (channel, handler) => { handlers[channel] = handler; } });
  const update = (updates) => handlers['update-meeting']({}, { meetingId: id, updates });
  const { attemptId } = row.transcriptionResult;
  await assert.rejects(update({ languageDoubt: false }), /Invalid transcription attempt/);
  await assert.rejects(update({ languageDoubt: false, expectedTranscriptionAttemptId: '11111111-1111-4111-8111-111111111111' }), /STALE_TRANSCRIPTION_ATTEMPT/);
  assert.equal(doubtOf(app.row(id)), true);
  assert.equal((await update({ languageDoubt: false, expectedTranscriptionAttemptId: attemptId })).transcriptionResult.languageDoubt, undefined);
  // A page can close a doubt and never make one.
  await update({ languageDoubt: true, expectedTranscriptionAttemptId: attemptId, title: 'Other' });
  const next = createTinyAsrApp(app.home, {});
  assert.deepEqual([next.row(id).title, 'languageDoubt' in next.row(id).transcriptionResult], ['Other', false]);
  assert.equal((await next.client.getMeeting(id)).transcriptionResult.languageDoubt, undefined);
  const { languageDoubt: _doubt, ...rest } = row.transcriptionResult;
  assert.deepEqual(next.row(id).transcriptionResult, rest);
});

test('the rule: certainty, speech, the list of the chosen language and the detector', () => {
  const doubt = (chosen, heard) => isLanguageInDoubt(chosen, { ...WRONG, sha256: TABLE.detector, ...heard });
  assert.equal(doubt('fa', {}), true);
  const { minCertainty, minSpeechSeconds } = TABLE.rule;
  assert.equal(doubt('fa', { certainty: minCertainty, speechSeconds: minSpeechSeconds }), true);
  for (const heard of [{ certainty: minCertainty - 0.001 }, { speechSeconds: minSpeechSeconds - 0.001 }, { certainty: null }, { speechSeconds: undefined },
    { language: 'fa' }, { language: undefined }, { language: 'xx' }, { sha256: 'a'.repeat(64) }]) assert.equal(doubt('fa', heard), false, JSON.stringify(heard));
  for (const chosen of ['auto', 'is', 'mt', 'constructor', '', null, undefined]) assert.equal(doubt(chosen, {}), false, String(chosen));
});

test('the code of the app and that of the detector are never compared: each has its own side of the table', () => {
  for (const [chosen, heard] of Object.entries(TABLE.languages)) {
    // The table is asked with the code of a real request, exactly as the job has it.
    const requests = ['parakeet', 'qwen3-asr', 'tinyasr'].map((engine) => resolveTranscriptionRequest({ engine, language: chosen }, { platform: 'linux', arch: 'x64', osRelease: '6.8.0' }))
      .filter(({ ok }) => ok).map(({ request }) => request.language);
    assert.ok(requests.length > 0 && requests.every((code) => code === chosen), `${chosen}: ${requests}`);
    for (const code of heard) assert.ok(DETECTOR_CODES.has(code), `the detector never says ${code}`);
  }
  // The same language under two codes is no doubt.
  for (const [chosen, own] of [['nb', 'no'], ['fil', 'tl'], ['ckb', 'ku-Sorani'], ['sr-Latn', 'sr'], ['uz', 'uz'], ['zh', 'zh']]) {
    if (TABLE.languages[chosen]) assert.equal(isLanguageInDoubt(chosen, { ...SURE, language: own, sha256: TABLE.detector }), false, chosen);
  }
});
