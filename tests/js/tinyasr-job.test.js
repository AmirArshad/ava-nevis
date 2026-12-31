'use strict';

// What a TinyASR meeting job does, in order, and how it ends when something stops it. The made-up models come first.

const { createTinyAsrHome, createDownloader } = require('./tinyasr-install-fixture');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createTinyAsrJob } = require('../../src/main/transcription/tinyasr-job');
const { createRequestResolution } = require('../../src/main/transcription/request-resolution');
const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
const { setupTinyAsr, verifyTinyAsrForJob } = require('../../src/main/tinyasr-setup');
const { TRANSCRIPT, createJobHarness } = require('./transcription-job-harness');

const SPEAKER_STATUS = { modelRef: 'speaker-model', requiredDevice: 'cuda', engine: 'speakrs' };
const TURNS = { speakerSegments: [{ start: 0, end: 1, speaker: 'S1' }], duration: 1, hasUsableWindows: true };
const NOBODY = { speakerSegments: [], duration: 1, hasUsableWindows: false };
const ATTEMPT = '11111111-1111-4111-8111-111111111111';
const { requestsHaveSameIdentity } = createRequestResolution({});

function createHarness(t, { language = 'fa', points = {}, speakers = null, turns = TURNS, child = {}, commit, overrides = {} } = {}) {
  const { request } = resolveTranscriptionRequest({ engine: 'tinyasr', language }, { generateAttemptId: () => ATTEMPT });
  const harness = createJobHarness(t, { request, points, commit });
  const { context, step, log, calls, fakeChild } = harness;
  const running = { now: 0, most: 0 };
  /** A child that runs until it is closed, so that two at a time are seen. */
  const start = (output) => {
    running.now += 1;
    running.most = Math.max(running.most, running.now);
    const process = fakeChild(output);
    process.on('close', () => { running.now -= 1; });
    return process;
  };
  const valueOf = (args, name) => args[args.indexOf(name) + 1];
  Object.assign(context, {
    requestsHaveSameIdentity,
    getTinyAsrResourcesPath: () => 'resources',
    activeEngineTempDirs: context.activeQwen3AsrTempDirs,
    transcriptionTargetOptions: () => ({}),
    summarizeDiarizationError: (message) => (message ? `speakers(${message})` : ''),
    getBackendModuleArgs: (module, args) => [module, ...args],
    buildDiarizationChildEnv: () => ({}),
    buildManagedDiarizationGuidedTranscriptionArgs: (options) => options,
    getGuidedDiarizationStatusForJob: async () => { await step('speaker status'); return speakers; },
    verifyTinyAsrImplementation: async (options) => {
      await step('verify', options);
      return { programPath: 'program', modelPath: 'model', detectorPath: 'detector' };
    },
    collectPythonProcessOutput: (process) => {
      let out = ''; let err = '';
      process.stdout.on('data', (chunk) => { out += chunk; });
      process.stderr.on('data', (chunk) => { err += chunk; });
      return { assertStdoutWithinLimit() {}, getStdout: () => out, getStderr: () => err };
    },
    spawnTrackedPython: (args, options) => {
      assert.equal(options.modelJob, true);
      if (!Array.isArray(args)) {
        log.push('speaker pass');
        calls.speakerDir = args.preparedAudioDir;
        fs.writeFileSync(path.join(args.preparedAudioDir, 'prepared.wav'), 'pcm');
        return start(points['speaker pass']?.(harness.control) || { stdout: JSON.stringify(turns) });
      }
      if (args[0] === 'transcription.readable_audio') {
        log.push('measure');
        return start({ stdout: JSON.stringify({ isPartlyReadable: false }) });
      }
      log.push('child');
      calls.child = args;
      calls.turns = args.includes('--speaker-turns-json') ? JSON.parse(fs.readFileSync(valueOf(args, '--speaker-turns-json'), 'utf8')) : null;
      calls.speakerCopyLeft = fs.existsSync(path.join(valueOf(args, '--temp-root'), 'speakers'));
      const hooked = points.child?.(harness.control);
      if (!hooked) {
        fs.writeFileSync(valueOf(args, '--output-markdown'), child.markdown || TRANSCRIPT);
        fs.writeFileSync(valueOf(args, '--output-captions'), '{}');
      }
      const result = { engine: 'tinyasr', modelId: request.modelId, device: 'cpu', duration: 1, text: 'x', segments: [], ...(calls.turns ? { diarization: { speakerCount: 2 } } : {}), ...child.result };
      return start(hooked || { stdout: JSON.stringify(result) });
    },
    persistGuidedDiarizationArtifacts: async (...args) => {
      await step('save speakers', args);
      return { meeting: { id: 'saved', ai: { diarization: { speakerCount: args[2].speakerCount } } } };
    },
    persistDiarizationFailureArtifacts: async (...args) => { await step('save speaker failure', args); return { id: 'without speakers' }; },
    ...overrides,
  });
  const job = createTinyAsrJob(context);
  const runJob = async (options) => {
    const ended = await harness.run(job.runTinyAsrMeetingJob, options);
    const tempRoot = path.join(harness.userDataDir, 'temp', 'tinyasr');
    assert.deepEqual(fs.existsSync(tempRoot) ? fs.readdirSync(tempRoot) : [], [], 'a temp folder was left behind');
    assert.ok(running.most <= 1, 'two model processes ran at the same time');
    return ended;
  };
  return { ...harness, request, job, runJob, valueOf };
}

const OWN_FILES = ['weekly.captions-ID.json', 'weekly.transcript-ID.md'];

test('a job without speakers checks the files, transcribes, and saves through the shared commit', async (t) => {
  const harness = createHarness(t);
  harness.meeting.date = '2026-12-18T10:30:00';
  const { result, ...ended } = await harness.runJob();
  assert.deepEqual(ended, { files: OWN_FILES, row: 'ready/completed', running: null, cancelFlag: false });
  assert.deepEqual(harness.log.filter((entry) => ['verify', 'child', 'measure', 'commit', 'speaker pass', 'run Transcription, 60 min'].includes(entry)),
    ['run Transcription, 60 min', 'verify', 'child', 'measure', 'commit']);
  const { reuseVerifiedHashes, modelId, userDataDir, resourcesPath } = harness.calls.verify[0];
  assert.deepEqual([reuseVerifiedHashes, modelId, userDataDir, resourcesPath], [true, 'tinyasr-fa', harness.userDataDir, 'resources']);
  const args = harness.calls.child;
  for (const [name, value] of [['--mode', 'transcribe'], ['--program', 'program'], ['--model-path', 'model'], ['--detector-path', 'detector'],
    ['--language-code', 'fa'], ['--language-name', 'Persian'], ['--audio-path', harness.meeting.audioPath], ['--ffmpeg-path', 'ffmpeg']]) assert.equal(harness.valueOf(args, name), value);
  assert.ok(args.includes('--recorded-at=2026-12-18T10:30:00'));
  const [{ result: saved, captionsCandidatePath }] = harness.calls.commit;
  assert.deepEqual(saved, {
    schemaVersion: 1, attemptId: ATTEMPT, engine: 'tinyasr', transcriptionEngine: 'tinyasr', modelId: 'tinyasr-fa', transcriptionModelId: 'tinyasr-fa',
    variant: 'fa, beam 1', artifactRevision: harness.request.artifactRevision, language: 'fa', device: 'cpu', transcriptionDevice: 'cpu', computeType: 'int4', transcriptionComputeType: 'int4',
  });
  assert.ok(captionsCandidatePath.endsWith('.json'));
  assert.equal(result.diarizationError, null);
});

test('the code of the model file goes to the program, and the code of the app is saved', async (t) => {
  const harness = createHarness(t, { language: 'sr-latn' });
  await harness.runJob();
  assert.equal(harness.valueOf(harness.calls.child, '--language-code'), 'sr_latn');
  assert.equal(harness.valueOf(harness.calls.child, '--language-name'), 'Serbian (Latin)');
  assert.deepEqual([harness.calls.commit[0].result.language, harness.calls.commit[0].result.variant], ['sr-Latn', 'sr_latn, beam 1']);
});

test('the speaker program ends first, then the files are checked again, and the names are saved after the transcript', async (t) => {
  const harness = createHarness(t, { speakers: SPEAKER_STATUS });
  const ended = await harness.runJob();
  assert.deepEqual(harness.log.filter((entry) => /^(?:verify|speaker pass|child|measure|commit|save speakers|run Transcription|row active|row ready)/.test(entry)), [
    'row active/waiting_resource, running', 'row active/identifying_speakers, running', 'run Transcription, 90 min', 'verify', 'speaker pass',
    'row active/transcribing, running', 'verify', 'child', 'measure', 'row active/persisting, running', 'commit', 'save speakers', 'row ready/completed 2 speakers',
  ]);
  assert.deepEqual(harness.calls.turns, TURNS);
  assert.equal(harness.calls.speakerCopyLeft, false, 'the copy of the sound was kept');
  assert.equal(ended.result.meeting.id, 'saved');
});

test('nobody who speaks is a result, and with an empty transcript it is said', async (t) => {
  const markdown = '# Audio Transcript\n\n## Transcript\n\nNo speech transcribed.\n';
  const harness = createHarness(t, { speakers: SPEAKER_STATUS, turns: NOBODY, child: { markdown } });
  const ended = await harness.runJob();
  assert.equal(ended.row, 'ready/completed');
  assert.equal(harness.calls.turns, null);
  const [, , saved] = harness.calls['save speakers'][0];
  assert.deepEqual([saved.status, saved.speakerCount, saved.speakerSegments], ['completed', 0, []]);
  assert.equal(harness.state.jobsByMeetingId.get('meeting-1').noSpeech, true);
});

test('a speaker step that fails costs the names, never the transcript', async (t) => {
  const harness = createHarness(t, { speakers: SPEAKER_STATUS, points: { 'speaker pass': () => ({ stderr: 'no GPU', code: 1 }) } });
  const ended = await harness.runJob();
  assert.deepEqual([ended.row, ended.files, ended.result.meeting.id], ['ready/completed', OWN_FILES, 'without speakers']);
  assert.equal(harness.calls.turns, null);
  assert.ok(harness.log.some((entry) => /^transcription-progress: Speaker Identification failed; transcribing with TinyASR without speaker names\. /.test(entry)));
  assert.equal(harness.state.jobsByMeetingId.get('meeting-1').noSpeech, false);
});

test('names that cannot be saved leave the transcript', async (t) => {
  const harness = createHarness(t, { speakers: SPEAKER_STATUS, points: { 'save speakers': (control) => control.fail('disk') } });
  const ended = await harness.runJob();
  assert.deepEqual([ended.row, ended.files, ended.result.diarizationError], ['ready/completed', OWN_FILES, 'speakers(disk)']);
});

test('a cancel, a deletion and Quit at every step leave no transcript and start nothing more', async (t) => {
  const later = { 'look up meeting': ['verify', 'speaker pass', 'child'], verify: ['speaker pass', 'child'], 'speaker pass': ['child'], child: ['commit'] };
  for (const [at, never] of Object.entries(later)) {
    for (const [way, row, code] of [['cancel', 'failed/cancelled', 'TRANSCRIPTION_CANCELLED'], ['remove', 'removed', 'TRANSCRIPTION_DELETED'], ['quit', 'removed', 'TRANSCRIPTION_QUIT_SKIPPED']]) {
      const harness = createHarness(t, { speakers: SPEAKER_STATUS, points: { [at]: (control) => { control[way](); } } });
      const ended = await harness.runJob();
      assert.deepEqual([ended.error?.code, ended.row, ended.files], [code, row, []], `${way} at ${at}`);
      for (const step of never) assert.ok(!harness.log.includes(step), `${step} ran after ${way} at ${at}`);
    }
  }
});

test('the reason of the program is stored as its code, and the old transcript stays', async (t) => {
  for (const code of ['TINYASR_ARTIFACT_INVALID', 'TINYASR_AUDIO_INVALID', 'TINYASR_PROCESS_FAILED', 'TINYASR_INVALID_OUTPUT']) {
    const harness = createHarness(t, { points: { child: () => ({ stderr: `warning\nERROR: ${code}: why\n`, code: 1 }) } });
    const ended = await harness.runJob();
    assert.deepEqual([ended.error.code, ended.row, ended.files], [code, 'failed/failed', []]);
    assert.ok(harness.log.includes(`save failure: clean(${code})`));
    assert.ok(!harness.log.includes('commit'));
  }
  const killed = await createHarness(t, { points: { child: () => ({ code: null }) } }).runJob();
  assert.equal(killed.error.code, 'TINYASR_PROCESS_FAILED');
  const other = await createHarness(t, { child: { result: { modelId: 'tinyasr-ar' } } }).runJob();
  assert.deepEqual([other.error.code, other.files], ['TINYASR_INVALID_OUTPUT', []]);
});

test('a transcript without its header is refused, and nothing is saved', async (t) => {
  const harness = createHarness(t, { child: { markdown: 'half a file' } });
  const ended = await harness.runJob();
  assert.deepEqual([ended.error?.code, ended.files], ['TINYASR_INVALID_OUTPUT', []]);
  assert.ok(!harness.log.includes('commit'));
});

test('a deletion while the speakers of the saved transcript are written ends as a deletion', async (t) => {
  const harness = createHarness(t, { speakers: SPEAKER_STATUS, points: { 'save speakers': (control) => { control.remove(); } } });
  const ended = await harness.runJob();
  assert.deepEqual([ended.error?.code, ended.row], ['TRANSCRIPTION_DELETED', 'removed']);
});

test('a request that changed since it was queued does not run', async (t) => {
  const harness = createHarness(t);
  harness.meeting.transcriptionRequest = { ...harness.request, language: 'ar', modelId: 'tinyasr-ar', variant: 'ar, beam 1' };
  const ended = await harness.runJob();
  assert.equal(ended.error.code, 'TINYASR_SELECTION_UNAVAILABLE');
  assert.ok(!harness.log.includes('verify'));
});

test('a damaged model, detector or program starts nothing, with the real check', async (t) => {
  for (const [damage, code] of [
    [(home) => fs.writeFileSync(home.fileOf('tinyasr-fa', 'fa.tzf'), Buffer.alloc(64)), 'TINYASR_ARTIFACT_INVALID'],
    [(home) => fs.writeFileSync(home.fileOf('silero-vad', 'silero_vad.onnx'), Buffer.alloc(64)), 'TINYASR_ARTIFACT_INVALID'],
    [(home) => fs.rmSync(path.dirname(home.fileOf('tinyasr-fa', 'fa.tzf')), { recursive: true }), 'TINYASR_NOT_INSTALLED'],
    [(home) => fs.appendFileSync(home.cliPath, 'x'), 'TINYASR_PROGRAM_INVALID'],
  ]) {
    const home = createTinyAsrHome(t);
    await setupTinyAsr({ ...home, modelId: 'tinyasr-fa', downloader: createDownloader(), runSmokeValidation: async () => {} });
    damage(home);
    const harness = createHarness(t, {
      speakers: SPEAKER_STATUS,
      overrides: { verifyTinyAsrImplementation: (options) => verifyTinyAsrForJob({ ...options, userDataDir: home.userDataDir, resourcesPath: home.resourcesPath, fsModule: fs }) },
    });
    const ended = await harness.runJob();
    assert.deepEqual([ended.error?.code, ended.files], [code, []]);
    assert.ok(!harness.log.includes('child') && !harness.log.includes('speaker pass'));
  }
});
