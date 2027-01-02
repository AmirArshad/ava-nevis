'use strict';

// What a Parakeet meeting job does, in order, when it reaches the commit.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { buildTranscriptionQueueStatePayload, upsertQueueJob } = require('../../src/main-process/transcription-queue-helpers');
const { MEETING_ID, TRANSCRIPT } = require('./transcription-job-harness');
const { LINUX, MAC, SPEAKER_STATUS, TURNS, parakeetRequest, createParakeetHarness } = require('./parakeet-job-fixture');

const START = ['slot taken', 'row active/waiting_resource, running', 'look up meeting',
  'run Speaker Identification admission, 1 min', 'speaker status'];
const PLAIN = ['engine status', 'probe', 'plain child', 'read weekly.transcript-ID.md'];
const TURNS_FOLDER = ['mkdtemp avanevis-parakeet-turns', 'write speaker-turns.json'];
const GUIDED = ['engine status', 'probe', ...TURNS_FOLDER, 'guided child', 'read weekly.transcript-ID.md', 'rm avanevis-parakeet-turns'];
const GUIDED_START = [...START, 'row active/identifying_speakers, running', 'run Speaker-guided transcription, 90 min', 'engine status', 'probe'];
const COMMIT = ['row active/persisting, running', 'write captions', 'run Meeting status update, 1 min', 'commit'];
const retry = (reason) => [
  `transcription-progress: Speaker-guided transcription failed; retrying with Parakeet on the full recording. ${reason}`,
  'row active/transcribing, running'];

const candidateOf = (harness) => path.join(harness.recordingsDir, 'weekly.transcript-attempt-1.md');

test('a long recording gets more time than a short one', async (t) => {
  for (const [speakers, line] of [[null, 'run Transcription, 360 min'], [SPEAKER_STATUS, 'run Speaker-guided transcription, 540 min']]) {
    const harness = createParakeetHarness(t, { speakers });
    harness.meeting.durationSeconds = 3 * 60 * 60;
    await harness.runJob();
    assert.ok(harness.log.includes(line), harness.log.join(' | '));
  }
});

test('a plain job runs its steps in order and returns the committed meeting', async (t) => {
  const harness = createParakeetHarness(t);
  const { result, ...ended } = await harness.runJob();
  assert.deepEqual(harness.log, [...START, 'row active/transcribing, running', 'run Transcription, 60 min', ...PLAIN, ...COMMIT, 'row ready/completed']);
  assert.deepEqual(ended, { files: ['weekly.transcript-ID.md'], row: 'ready/completed', running: null, cancelFlag: false });
  assert.deepEqual(result, {
    text: 'Hello.', segments: [], duration: 1, engine: 'parakeet', device: 'cpu', computeType: 'int8', language: 'en',
    transcriptContent: TRANSCRIPT, output_file: candidateOf(harness), meeting: harness.committedMeeting,
    diarization: null, diarizationStatus: null, diarizationError: null,
  });
  const [child] = harness.calls['plain child'];
  assert.deepEqual([child.audioFile, child.candidatePath, child.runtimePath, child.speakerTurnsPath, 'preparedAudioPath' in child],
    [harness.meeting.audioPath, candidateOf(harness), 'runtime', null, false]);
  assert.deepEqual(child.request, harness.request);
  assert.ok(Object.isFrozen(child.request));
  assert.equal(typeof child.registerProcess, 'function');
  assert.ok(child.modelPath.startsWith(harness.userDataDir) && child.vadPath.startsWith(harness.userDataDir));
  const [captions] = harness.calls['write captions'];
  assert.deepEqual([captions.audioFile, captions.attemptId, captions.transcriptMarkdown, captions.transcriptPath, captions.transcriptionResult.text],
    [harness.meeting.audioPath, 'attempt-1', TRANSCRIPT, candidateOf(harness), 'Hello.']);
});

test('a guided job identifies speakers first and removes both temp folders', async (t) => {
  const harness = createParakeetHarness(t, { speakers: SPEAKER_STATUS });
  const { result, files, row } = await harness.runJob();
  assert.deepEqual(harness.log, [...GUIDED_START, 'mkdtemp avanevis-parakeet-guided-audio', 'speaker pass', ...GUIDED,
    'rm avanevis-parakeet-guided-audio', ...COMMIT, 'save speakers', 'row ready/completed 2 speakers']);
  assert.deepEqual([files, row], [['weekly.transcript-ID.md'], 'ready/completed']);
  const [pass] = harness.calls['speaker pass'];
  assert.deepEqual({ ...pass, preparedAudioDir: path.basename(pass.preparedAudioDir).startsWith('avanevis-parakeet-guided-audio-') },
    { audioPath: harness.meeting.audioPath, modelRef: 'speaker-model', requiredDevice: 'cpu', engine: 'speakrs', preparedAudioDir: true });
  const [child] = harness.calls['guided child'];
  assert.equal(child.preparedAudioPath, path.join(pass.preparedAudioDir, 'prepared.wav'));
  assert.deepEqual(JSON.parse(harness.calls['write speaker-turns.json'][0]), { ...TURNS, preparedAudioPath: child.preparedAudioPath });
  assert.deepEqual(harness.calls['save speakers'], [[harness.committedMeeting, SPEAKER_STATUS, { speakers: 2 }]]);
  assert.deepEqual([result.meeting.id, result.diarization, result.diarizationStatus, result.diarizationError],
    ['saved', { speakers: 2 }, SPEAKER_STATUS, null]);
});

test('speakers that cannot be used lead to a plain job that saves why', async (t) => {
  const failing = { modelRef: 'm', error: 'not set up' };
  for (const [name, options, status, saved] of [
    ['status with an error', { speakers: failing }, failing, 'speakers(not set up)'],
    ['status that throws', { points: { 'speaker status': (job) => job.fail('no answer') } }, null, 'speakers(no answer)'],
    ['no speaker summary', { speakers: failing, overrides: { summarizeDiarizationError: () => '' } }, failing, 'clean(not set up)'],
  ]) {
    const harness = createParakeetHarness(t, options);
    const { result, row } = await harness.runJob();
    assert.deepEqual(harness.log, [...START, 'row active/transcribing, running', 'run Transcription, 60 min', ...PLAIN, ...COMMIT,
      'save speaker failure', 'row ready/completed'], name);
    assert.deepEqual(harness.calls['save speaker failure'], [[MEETING_ID, status, saved]], name);
    assert.deepEqual([result.meeting.id, result.diarizationStatus, result.diarizationError, row], ['without speakers', status, saved, 'ready/completed'], name);
  }
});

test('a guided attempt that fails is repeated without speakers on the prepared audio', async (t) => {
  const audioFolder = ['mkdtemp avanevis-parakeet-guided-audio', 'speaker pass'];
  const boom = { 'guided child': (job) => { job.percent(40); job.fail('boom'); } };
  const guidedFailed = [...GUIDED.filter((name) => !name.startsWith('read'))];
  const noWindows = 'Speaker Identification produced no usable transcription windows.';
  let folder = 0;
  for (const [name, options, reason, steps, prepared] of [
    ['the guided child fails', { points: boom }, 'speakers(boom)', [...audioFolder, ...guidedFailed], true],
    ['the guided transcript is empty', { points: { 'guided child': (job, { candidatePath }) => require('node:fs').writeFileSync(candidatePath, ' \n') } },
      'speakers(Parakeet candidate transcript is invalid.)', [...audioFolder, ...GUIDED], true],
    ['only the general summary has text', { points: boom, overrides: { summarizeDiarizationError: () => '' } }, 'clean(boom)', [...audioFolder, ...guidedFailed], true],
    ['no summary has text', { points: boom, overrides: { summarizeDiarizationError: () => '', sanitizeTranscriptionError: () => '' } },
      'Speaker-guided transcription failed.', [...audioFolder, ...guidedFailed], true],
    ['the speaker pass fails', { points: { 'speaker pass': () => ({ stderr: 'crashed', code: 1 }) } }, 'speakers(speakers(crashed))',
      [...audioFolder, 'transcription-progress: crashed'], false],
    ['the speaker pass finds no windows', { turns: { ...TURNS, hasUsableWindows: false } }, `speakers(${noWindows})`, audioFolder, true],
    ['the turns folder is unsafe', { overrides: { resolveJailedParakeetUserDataTempRoot: async () => {
      folder += 1;
      return folder === 1 ? { status: 'unsupported' } : { status: 'unsafe' };
    } } }, 'speakers(Parakeet temporary directory path failed safety checks.)', [...audioFolder, 'engine status', 'probe'], true],
  ]) {
    const harness = createParakeetHarness(t, { speakers: SPEAKER_STATUS, ...options });
    const { result, files, row } = await harness.runJob();
    assert.deepEqual(harness.log, [...GUIDED_START, ...steps, ...retry(reason), ...PLAIN, 'rm avanevis-parakeet-guided-audio', ...COMMIT,
      'save speaker failure', 'row ready/completed'], name);
    assert.equal(harness.calls['plain child'][0].preparedAudioPath,
      prepared ? path.join(harness.calls['speaker pass'][0].preparedAudioDir, 'prepared.wav') : undefined, name);
    assert.deepEqual([files, row, result.diarization, result.meeting.id], [['weekly.transcript-ID.md'], 'ready/completed', null, 'without speakers'], name);
  }
});

test('a guided job goes on without the shared audio folder when it cannot be made', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const harness = createParakeetHarness(t, { speakers: SPEAKER_STATUS, points: { 'mkdtemp avanevis-parakeet-guided-audio': (job) => job.fail('disk full') } });
  const { row } = await harness.runJob();
  assert.deepEqual(harness.log, [...GUIDED_START, 'mkdtemp avanevis-parakeet-guided-audio', 'speaker pass', ...GUIDED, ...COMMIT,
    'save speakers', 'row ready/completed 2 speakers']);
  assert.equal(harness.calls['speaker pass'][0].preparedAudioDir, null);
  assert.equal('preparedAudioPath' in harness.calls['guided child'][0], false);
  assert.equal(row, 'ready/completed');
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments),
    [['Could not allocate guided audio cache directory; continuing without shared decode cache:', 'disk full']]);
});

test('without temp folders the guided attempt fails and the plain one runs', async (t) => {
  const harness = createParakeetHarness(t, { speakers: SPEAKER_STATUS });
  delete harness.context.fs.promises.mkdtemp;
  await harness.runJob();
  assert.deepEqual(harness.log, [...GUIDED_START, 'speaker pass', 'engine status', 'probe',
    ...retry('speakers(Could not create speaker-guided turns directory.)'), ...PLAIN, ...COMMIT, 'save speaker failure', 'row ready/completed']);
});

test('an injected speaker pass gets no audio folder, and unusable turns are refused', async (t) => {
  const reason = 'speakers(Speaker Identification produced no usable transcription windows.)';
  for (const [name, turns, usable] of [
    ['usable', TURNS, true], ['nothing', null, false], ['no windows', { ...TURNS, hasUsableWindows: false }, false],
    ['windows not confirmed', { speakerSegments: [] }, false], ['no turns', { hasUsableWindows: true }, false],
  ]) {
    const passes = [];
    const harness = createParakeetHarness(t, { speakers: SPEAKER_STATUS,
      overrides: { runParakeetDiarizationProcessForJob: async (options) => { passes.push(options); return turns; } } });
    await harness.runJob();
    assert.deepEqual(passes.map(({ registerProcess, ...rest }) => [typeof registerProcess, rest]),
      [['function', { audioFile: harness.meeting.audioPath, diarizationStatus: SPEAKER_STATUS }]], name);
    assert.deepEqual(harness.log, usable
      ? [...GUIDED_START, ...GUIDED, ...COMMIT, 'save speakers', 'row ready/completed 2 speakers']
      : [...GUIDED_START, ...retry(reason), ...PLAIN, ...COMMIT, 'save speaker failure', 'row ready/completed'], name);
  }
});

test('a recording in which nobody speaks ends without a speaker failure', async (t) => {
  const silence = '# Audio Transcript\n\n## Transcript\n\n\nNo speech transcribed.\n';
  const noTurns = { ...TURNS, speakerSegments: [], hasUsableWindows: false, modelRef: 'speaker-model', device: 'cpu', speakerCount: 0 };
  const segments = [{ start: 0, end: 1, text: 'Hello.' }];
  for (const [name, text, child, noSpeech] of [
    ['nothing heard', silence, { text: '', segments: [] }, true],
    ['text without speakers', TRANSCRIPT, { segments }, undefined],
  ]) {
    const harness = createParakeetHarness(t, { speakers: SPEAKER_STATUS, turns: noTurns, child, points: {
      'plain child': (job, { candidatePath }) => require('node:fs').writeFileSync(candidatePath, text),
      'save speakers': () => ({ meeting: { id: 'saved', ai: { diarization: { speakerCount: 0 } } } }),
    } });
    const { result, files, row } = await harness.runJob();
    assert.deepEqual(harness.log, [...GUIDED_START, 'mkdtemp avanevis-parakeet-guided-audio', 'speaker pass',
      'transcription-progress: No speakers were found. Transcribing the full recording.', 'row active/transcribing, running',
      ...PLAIN, 'rm avanevis-parakeet-guided-audio', ...COMMIT, 'save speakers', 'row ready/completed'], name);
    const [[meeting, status, saved]] = harness.calls['save speakers'];
    assert.deepEqual([meeting, status], [harness.committedMeeting, SPEAKER_STATUS], name);
    assert.ok(Date.parse(saved.completedAt), name);
    assert.deepEqual({ ...saved, completedAt: '' }, { status: 'completed', model: 'speaker-model', completedAt: '', audioPath: harness.meeting.audioPath,
      speakerCount: 0, annotationSource: '', device: 'cpu', speakerSegments: [], segments: child.segments }, name);
    assert.deepEqual([files, row, result.diarization, result.diarizationError, result.meeting.id],
      [['weekly.transcript-ID.md'], 'ready/completed', null, null, 'saved'], name);
    const [job] = buildTranscriptionQueueStatePayload(harness.state).jobs;
    assert.equal(job.noSpeech, noSpeech, name);
  }
});

test('an empty transcript is not called silent when the speaker step failed or could not be saved', async (t) => {
  const silence = '# Audio Transcript\n\n## Transcript\n\n\nNo speech transcribed.\n';
  const noTurns = { ...TURNS, speakerSegments: [], hasUsableWindows: false };
  const plain = { 'plain child': (job, { candidatePath }) => require('node:fs').writeFileSync(candidatePath, silence) };
  for (const [name, options, noSpeech] of [
    ['the speaker program crashed', { speakers: SPEAKER_STATUS, points: { ...plain, 'speaker pass': () => ({ stderr: 'crashed', code: 1 }) } }, undefined],
    ['the result was not saved', { speakers: SPEAKER_STATUS, turns: noTurns, points: { ...plain, 'save speakers': (job) => job.fail('disk full') } }, undefined],
    ['Speaker Identification is not set up', { points: plain }, true],
  ]) {
    const harness = createParakeetHarness(t, { child: { text: '', segments: [] }, ...options });
    // What an earlier attempt said about this recording counts no more.
    upsertQueueJob(harness.state, { meetingId: MEETING_ID, noSpeech: true });
    await harness.runJob();
    assert.equal(buildTranscriptionQueueStatePayload(harness.state).jobs[0].noSpeech, noSpeech, name);
  }
});

test('every attempt gets the date that the library has for the recording', async (t) => {
  for (const [date, expected] of [['2026-07-09T23:30:05.123456', '2026-07-09T23:30:05.123456'], [undefined, ''], [null, ''], [5, '']]) {
    const harness = createParakeetHarness(t, { speakers: SPEAKER_STATUS, points: { 'guided child': (job) => job.fail('boom') } });
    harness.meeting.date = date;
    await harness.runJob();
    assert.deepEqual([harness.calls['guided child'][0].recordedAt, harness.calls['plain child'][0].recordedAt], [expected, expected], String(date));
  }
});

test('a guided child without speakers saves none', async (t) => {
  const harness = createParakeetHarness(t, { speakers: SPEAKER_STATUS, child: { diarization: undefined }, commit: { ai: { diarization: { speakerCount: 3 } } } });
  const { result } = await harness.runJob();
  assert.deepEqual(harness.after('commit'), ['row ready/completed 3 speakers']);
  assert.deepEqual([result.diarization, result.diarizationError, result.meeting], [null, null, harness.committedMeeting]);
});

test('the commit carries the saved request, the language found and the device', async (t) => {
  const cases = [
    ['requested language', LINUX, 'en', { language: 'de' }, { language: 'en', device: 'cpu' }],
    ['detected language', LINUX, 'en', { detectedLanguage: 'fr', languageSource: 'text' },
      { language: 'fr', detectedLanguage: 'fr', languageSource: 'text', device: 'cpu' }],
    ['automatic, reported', LINUX, 'auto', { language: 'de' }, { language: 'de', device: 'cpu' }],
    ['automatic, unknown', LINUX, 'auto', { language: '' }, { language: 'auto', device: 'cpu' }],
    ['Apple GPU', MAC, 'en', {}, { language: 'en', device: 'mps' }],
  ];
  for (const [name, target, language, child, expected] of cases) {
    const request = parakeetRequest(target, language);
    const harness = createParakeetHarness(t, { target, request, child });
    await harness.runJob();
    assert.deepEqual(harness.calls.commit, [{
      attemptId: 'attempt-1', candidatePath: candidateOf(harness), result: { ...request, computeType: 'int8', ...expected },
      cancelGeneration: null, deleteGeneration: null,
    }], name);
  }
  const harness = createParakeetHarness(t, { child: { captionCues: [{ start: 0 }] } });
  const { files } = await harness.runJob();
  assert.equal(harness.calls.commit[0].captionsCandidatePath, path.join(harness.recordingsDir, 'weekly.captions-attempt-1.json'));
  assert.deepEqual(files, ['weekly.captions-ID.json', 'weekly.transcript-ID.md']);
});

test('the commit carries the accepted state of the transcript it replaces', async (t) => {
  const harness = createParakeetHarness(t);
  await harness.runJob({ replacementStamp: 'stamp-1' });
  assert.equal(harness.calls.commit[0].replacementStamp, 'stamp-1');
});

test('trouble saving the speakers never loses the committed transcript', async (t) => {
  const failed = { speakers: { error: 'not set up' } };
  const guided = { speakers: SPEAKER_STATUS };
  const noSummary = { summarizeDiarizationError: () => '' };
  const lost = (job) => job.fail('disk full');
  for (const [name, options, point, hook, meeting, error] of [
    ['nothing returned', guided, 'save speakers', () => null, MEETING_ID, null],
    ['no meeting returned', guided, 'save speakers', () => ({}), MEETING_ID, null],
    ['save fails', guided, 'save speakers', lost, MEETING_ID, 'speakers(disk full)'],
    ['save fails without a summary', { ...guided, overrides: noSummary }, 'save speakers', lost, MEETING_ID, 'clean(disk full)'],
    ['failure not returned', failed, 'save speaker failure', () => null, MEETING_ID, 'speakers(not set up)'],
    ['failure not saved', failed, 'save speaker failure', lost, MEETING_ID, 'speakers(disk full)'],
    ['failure not saved, no summary', { ...failed, overrides: noSummary }, 'save speaker failure', lost, MEETING_ID, 'clean(disk full)'],
  ]) {
    const harness = createParakeetHarness(t, { ...options, points: { [point]: hook } });
    const { result, row, files } = await harness.runJob();
    assert.deepEqual([result.meeting.id, result.diarizationError, row, files], [meeting, error, 'ready/completed', ['weekly.transcript-ID.md']], name);
  }
});

test('the process of a transcription gets the folder and the key of the copy, and nothing of it without one', async (t) => {
  const copies = [{ dir: 'copy folder', key: 'its key' }, null];
  for (const copy of copies) {
    const seen = [];
    const harness = createParakeetHarness(t, { overrides: {
      runParakeetProcessForJob: null, probeParakeetRuntime: null, getBackendModuleArgs: (_name, args) => args,
      buildCudaProbeFingerprint: async () => 'none', recordVerifiedParakeetProbe: () => {},
      collectPythonProcessOutput: (child) => {
        let out = '';
        child.stdout.on('data', (data) => { out += data; });
        return { getStdout: () => out, getStderr: () => '', assertStdoutWithinLimit() {} };
      },
      spawnParakeetWithStoreCache: (args) => {
        seen.push(args);
        const output = args[args.indexOf('--output') + 1];
        require('node:fs').writeFileSync(output, TRANSCRIPT);
        const { modelId, boundaryPolicy, adapterId, artifactRevision, runtimeLockId } = harness.request;
        return harness.fakeChild({ stdout: JSON.stringify({
          engine: 'parakeet', device: 'cpu', computeType: 'int8', language: 'en', modelId, boundaryPolicy, adapterId, artifactRevision, runtimeLockId,
          output_file: output, segments: [], duration: 1, text: 'Hello.', modelStart: { startCopy: copy ? 'used' : 'none', seconds: 1 },
        }) });
      },
    } });
    const startCopy = require('../../src/main/parakeet/start-copy');
    t.mock.method(startCopy, 'readRecord', () => (copy ? { verdict: 'kept', machine: copy.key, pins: 'p' } : null));
    t.mock.method(startCopy, 'startCopyPins', () => 'p');
    t.mock.method(startCopy, 'verifyStartCopy', async () => copy.dir);
    const { row } = await harness.runJob();
    t.mock.restoreAll();
    assert.equal(row, 'ready/completed');
    const at = (name) => (seen[0].includes(name) ? seen[0][seen[0].indexOf(name) + 1] : null);
    assert.deepEqual([at('--start-copy-dir'), at('--start-copy-key')], [copy?.dir ?? null, copy?.key ?? null]);
  }
});

test('a guided and a plain attempt both use the copy for a faster start, until it fails once', async (t) => {
  const { createHash } = require('node:crypto');
  const fs = require('node:fs');
  const catalog = require('../../src/main/transcription-engine-catalog');
  const startCopy = require('../../src/main/parakeet/start-copy');
  const { modelDir } = require('../../src/main/parakeet-setup');
  t.mock.method(console, 'warn', () => {});
  for (const [name, speakers, failsWith, seen] of [
    ['plain', null, false, ['plain child +']],
    ['guided', SPEAKER_STATUS, false, ['guided child +']],
    ['guided, and the copy breaks', SPEAKER_STATUS, true, ['guided child +', 'guided child']],
  ]) {
    const runs = [];
    const note = (step) => (job, options) => {
      runs.push(options.startCopy ? `${step} +` : step);
      if (options.startCopy && failsWith) job.fail('the process died');
    };
    const harness = createParakeetHarness(t, {
      speakers, points: { 'plain child': note('plain child'), 'guided child': note('guided child') },
      child: { modelStart: { startCopy: failsWith ? 'none' : 'used', seconds: 1 } },
    });
    const { lock, artifactRevision, executionPrecision } = catalog.getAdapterSpec(harness.request.adapterId);
    const modelPath = modelDir(harness.userDataDir, artifactRevision, executionPrecision);
    const kept = path.join(modelPath, 'start-copy', 'copy');
    fs.mkdirSync(kept, { recursive: true });
    // The real lock pins the two small files. Their content is not at hand here, so their checksums are answered.
    const pinned = (file) => lock.model.files.find((entry) => entry.path === file).sha256;
    const parts = ['encoder-model.int8.onnx', 'decoder_joint-model.int8.onnx', 'config.json', 'vocab.txt'];
    parts.forEach((file) => fs.writeFileSync(path.join(kept, file), file));
    t.mock.method(startCopy, 'verifyStartCopy', async () => kept);
    startCopy.writeRecord(modelPath, {
      pins: startCopy.startCopyPins({ adapterId: harness.request.adapterId, lock, ...LINUX }), machine: 'a'.repeat(64), attempts: 1, verdict: 'kept',
      files: parts.map((file) => ({ name: file, sizeBytes: file.length, sha256: file.endsWith('.onnx') ? createHash('sha256').update(file).digest('hex') : pinned(file) })),
    });
    const { result, row } = await harness.runJob();
    assert.deepEqual([runs, row.slice(0, 15), 'modelStart' in result], [seen, 'ready/completed', false], name);
    assert.equal(startCopy.readRecord(modelPath).verdict, failsWith ? 'failed' : 'kept', name);
  }
});
