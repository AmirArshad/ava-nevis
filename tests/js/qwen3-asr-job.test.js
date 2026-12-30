'use strict';

// What a Qwen3-ASR meeting job does, in order, and how it ends when something stops it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createQwen3AsrJob } = require('../../src/main/transcription/qwen3-asr-job');
const { createRequestResolution } = require('../../src/main/transcription/request-resolution');
const { validateStoredRequest } = require('../../src/main/transcription-engine-resolver');
const catalog = require('../../src/main/qwen3-asr-catalog');
const { getQwen3AsrModelDir, getQwen3AsrRuntimeDir, getQwen3AsrRuntimeExecutablePath } = require('../../src/main/qwen3-asr-runtime');
const { markTranscriptionJobCancelled } = require('../../src/main-process-helpers');
const { buildTranscriptionQueueStatePayload } = require('../../src/main-process/transcription-queue-helpers');
const { MEETING_ID, TRANSCRIPT, createJobHarness } = require('./transcription-job-harness');

const LINUX = { platform: 'linux', arch: 'x64', osRelease: '6.8.0', cpuSupportsAvx2: true };
const MAC = { platform: 'darwin', arch: 'arm64', osRelease: '24.0.0', cpuSupportsAvx2: false };
const MODEL = catalog.getQwen3AsrModelSpec(catalog.QWEN3_ASR_DEFAULT_MODEL_ID);
const { requestsHaveSameIdentity } = createRequestResolution({});

function qwenRequest(target = LINUX, language = 'en') {
  const stored = validateStoredRequest({
    engine: 'qwen3-asr', attemptId: 'attempt-1', modelId: MODEL.id, artifactRevision: MODEL.revision,
    boundaryPolicy: catalog.QWEN3_ASR_BOUNDARY_POLICY, language, device: target === MAC ? 'metal' : 'cpu',
  }, target);
  assert.ok(stored.ok, stored.message);
  return stored.request;
}

const HOST = Object.fromEntries(['platform', 'arch'].map((name) => [name, Object.getOwnPropertyDescriptor(process, name)]));
function setProcess(target) {
  for (const [name, original] of Object.entries(HOST)) {
    Object.defineProperty(process, name, target ? { ...original, value: target[name] } : original);
  }
}
test.afterEach(() => setProcess(null));

function createQwenHarness(t, { target = LINUX, request = qwenRequest(target), points = {}, child = {}, captions = true, commit, store = false, overrides = {} } = {}) {
  const harness = createJobHarness(t, { request, points, commit });
  const { context, step } = harness;
  const device = target === MAC ? 'metal' : 'cpu';
  Object.assign(context, {
    requestsHaveSameIdentity,
    isStoreDistributionMode: () => store,
    createQwen3AsrError: (message, code) => Object.assign(new Error(message), { code }),
    createQwen3AsrStoreDisabledError: () => Object.assign(new Error('Not in Store builds.'), { code: 'STORE' }),
    qwen3AsrTargetOptions: async () => { await step('target options'); return target; },
    detectHasCuda13: async (options) => { await step('GPU check', options); return false; },
    resolveCpuAvx2Support: async () => (await step('CPU check')) ?? target.cpuSupportsAvx2,
    verifyQwen3AsrModelFilesImplementation: async (...args) => { await step('verify model', args); },
    verifyQwen3AsrRuntimeFilesImplementation: async (...args) => step('verify runtime', args),
    runQwen3AsrProcessForJob: async (options) => {
      fs.writeFileSync(options.candidatePath, TRANSCRIPT);
      if (captions) fs.writeFileSync(options.captionsCandidatePath, '{}');
      await step('child', options);
      return { text: 'Hello.', segments: [], duration: 1, engine: 'qwen3-asr', device, language: 'en', ...child };
    },
    ...overrides,
  });
  const job = createQwen3AsrJob(context);
  return { ...harness, request, runJob: async (options) => {
    setProcess(target);
    return harness.run(job.runQwen3AsrMeetingJob, options);
  } };
}

const READ = 'read weekly.transcript-ID.md';
const START = ['slot taken', 'row active/waiting_resource, running', 'look up meeting', 'target options',
  'row active/transcribing, running', 'run Transcription, 60 min', 'GPU check', 'CPU check', 'verify model', 'verify runtime', 'child', READ];
const SAVE = ['row active/persisting, running'];
const COMMIT = ['run Meeting status update, 1 min', 'commit'];
const CLEAN = ['clean captions weekly.captions-ID.json', 'rm weekly.transcript-ID.md'];
// After a sent commit the captions can have their final name already.
const CLEAN_SENT = [...CLEAN, 'rm weekly.transcript-ID.captions.json'];
const BOTH = ['weekly.captions-ID.json', 'weekly.transcript-ID.md'];
const WAYS = {
  cancel: { code: 'TRANSCRIPTION_CANCELLED', save: ['save failure: Cancelled by user'], end: ['row failed/cancelled'], row: 'failed/cancelled', cancelFlag: false },
  remove: { code: 'TRANSCRIPTION_DELETED', save: [], end: ['row removed'], row: 'removed', cancelFlag: true },
  quit: { code: 'TRANSCRIPTION_QUIT_SKIPPED', save: [], end: ['row removed'], row: 'removed', cancelFlag: false },
};
const candidateOf = (harness) => path.join(harness.recordingsDir, 'weekly.transcript-attempt-1.md');
const captionsOf = (harness) => path.join(harness.recordingsDir, 'weekly.captions-attempt-1.json');

test('a long recording gets more time than a short one', async (t) => {
  const harness = createQwenHarness(t);
  harness.meeting.durationSeconds = 3 * 60 * 60;
  await harness.runJob();
  assert.ok(harness.log.includes('run Transcription, 360 min'), harness.log.join(' | '));
});

test('a job runs its steps in order and returns the committed meeting', async (t) => {
  const harness = createQwenHarness(t, { commit: { ai: { diarization: { speakerCount: 2 } } } });
  const { result, ...ended } = await harness.runJob();
  assert.deepEqual(harness.log, [...START, ...SAVE, ...COMMIT, 'row ready/completed 2 speakers']);
  assert.deepEqual(ended, { files: BOTH, row: 'ready/completed', running: null, cancelFlag: false });
  assert.deepEqual(result, {
    text: 'Hello.', segments: [], duration: 1, engine: 'qwen3-asr', device: 'cpu', language: 'en', modelId: MODEL.id, computeType: MODEL.precision,
    transcriptContent: TRANSCRIPT, output_file: candidateOf(harness), meeting: harness.committedMeeting,
  });
  const { registerProcess, beforeSpawn, ...child } = harness.calls.child[0];
  assert.deepEqual([typeof registerProcess, typeof beforeSpawn], ['function', 'function']);
  const modelDir = getQwen3AsrModelDir(harness.userDataDir, MODEL.id, MODEL.revision);
  const { runtime } = catalog.resolveQwen3AsrRuntimeSpec({ platform: 'linux', arch: 'x64', device: 'cpu', cpuSupportsAvx2: true });
  assert.deepEqual(child, {
    audioFile: harness.meeting.audioPath, candidatePath: candidateOf(harness), captionsCandidatePath: captionsOf(harness), title: 'Weekly', recordedAt: '',
    request: harness.request, runtimeBin: getQwen3AsrRuntimeExecutablePath(harness.userDataDir, runtime),
    modelPath: path.join(modelDir, ...MODEL.files[0].path.split('/')), device: 'cpu', meetingId: MEETING_ID,
  });
  assert.ok(Object.isFrozen(child.request));
  const [[checkedModel, spec, modelOptions]] = harness.calls['verify model'];
  const [[checkedRuntime, runtimeSpec, runtimeOptions]] = harness.calls['verify runtime'];
  assert.deepEqual([checkedModel, spec.id, checkedRuntime, runtimeSpec.id],
    [modelDir, MODEL.id, getQwen3AsrRuntimeDir(harness.userDataDir, runtime.id), runtime.id]);
  for (const options of [modelOptions, runtimeOptions]) {
    assert.deepEqual([options.rootDir, options.fsModule, options.cancelSignal.aborted, options.reuseVerifiedHashes],
      [harness.userDataDir, harness.context.fs, false, true]);
  }
  assert.deepEqual([harness.calls['GPU check'][0].allowLiveProbe, harness.calls['GPU check'][0].cancelSignal], [true, modelOptions.cancelSignal]);
});

test('the row says when nothing was heard in the recording', async (t) => {
  for (const [text, noSpeech] of [['# Audio Transcript\n\n## Transcript\n\n\nNo speech transcribed.\n', true], [TRANSCRIPT, undefined]]) {
    const harness = createQwenHarness(t, { points: { child: (job, { candidatePath }) => fs.writeFileSync(candidatePath, text) } });
    await harness.runJob();
    assert.equal(buildTranscriptionQueueStatePayload(harness.state).jobs[0].noSpeech, noSpeech);
  }
});

test('the child gets the checked program and an empty title when there is none', async (t) => {
  for (const [verified, title, expected] of [[{ executablePath: '/checked/llama' }, '', '/checked/llama'], [{}, 'Weekly', null], [null, 'Weekly', null]]) {
    const harness = createQwenHarness(t, { points: { 'verify runtime': () => verified } });
    harness.meeting.title = title || undefined;
    await harness.runJob();
    const [child] = harness.calls.child;
    assert.equal(child.title, title);
    assert.equal(child.runtimeBin === '/checked/llama', expected !== null);
    assert.ok(expected || child.runtimeBin.startsWith(harness.userDataDir));
  }
});

test('captions come from the child, or from the result when it wrote none', async (t) => {
  for (const [name, options, steps, sent, files] of [
    ['written by the child', {}, [], true, BOTH],
    ['made from the result', { captions: false, child: { captionCues: [1] } }, ['write captions'], true, BOTH],
    ['none', { captions: false }, ['write captions'], false, ['weekly.transcript-ID.md']],
  ]) {
    const harness = createQwenHarness(t, options);
    const ended = await harness.runJob();
    assert.deepEqual(harness.after('row active/persisting, running'), [...steps, ...COMMIT, 'row ready/completed'], name);
    assert.equal(harness.calls.commit[0].captionsCandidatePath, sent ? captionsOf(harness) : undefined, name);
    assert.equal('captionsCandidatePath' in harness.calls.commit[0], sent, name);
    assert.deepEqual(ended.files, files, name);
    if (steps.length > 0) {
      const { transcriptionResult, ...written } = harness.calls['write captions'][0];
      assert.deepEqual(written, { audioFile: harness.meeting.audioPath, attemptId: 'attempt-1', transcriptMarkdown: TRANSCRIPT, transcriptPath: candidateOf(harness) });
      assert.equal(transcriptionResult.engine, 'qwen3-asr');
    }
  }
  const blind = createQwenHarness(t);
  delete blind.context.fs.existsSync;
  await blind.runJob();
  assert.ok(blind.log.includes('write captions'));
});

test('the commit carries the saved request, the language found and the device', async (t) => {
  for (const [name, target, language, child, expected] of [
    ['requested language', LINUX, 'en', { language: 'de' }, { language: 'en' }],
    ['detected language', LINUX, 'en', { detectedLanguage: 'fr', languageSource: 'audio' }, { language: 'fr', detectedLanguage: 'fr', languageSource: 'audio' }],
    ['automatic, reported', LINUX, 'auto', { language: 'de' }, { language: 'de' }],
    ['automatic, unknown', LINUX, 'auto', { language: '' }, { language: 'auto' }],
    ['no device reported', LINUX, 'en', { device: '' }, { language: 'en' }],
    ['another device reported', LINUX, 'en', { device: 'cuda' }, { language: 'en', device: 'cuda', transcriptionDevice: 'cuda' }],
    ['Apple GPU', MAC, 'en', {}, { language: 'en', device: 'mps', transcriptionDevice: 'mps' }],
  ]) {
    const request = qwenRequest(target, language);
    const harness = createQwenHarness(t, { target, request, child });
    await harness.runJob();
    assert.deepEqual(harness.calls.commit, [{
      attemptId: 'attempt-1', candidatePath: candidateOf(harness), captionsCandidatePath: captionsOf(harness),
      result: { ...request, transcriptionEngine: 'qwen3-asr', transcriptionModelId: MODEL.id, device: 'cpu', transcriptionDevice: 'cpu',
        computeType: MODEL.precision, transcriptionComputeType: MODEL.precision, ...expected },
      cancelGeneration: null, deleteGeneration: null,
    }], name);
  }
});

test('the commit carries the accepted state of the transcript it replaces', async (t) => {
  const harness = createQwenHarness(t);
  await harness.runJob({ replacementStamp: 'stamp-1' });
  assert.equal(harness.calls.commit[0].replacementStamp, 'stamp-1');
});

test('cancel, delete and Quit at any step before the commit stop the job there', async (t) => {
  for (const [point, steps, clean] of [
    ['slot taken', [], ['clean captions none']],
    ['look up meeting', [], ['clean captions none']],
    ['run Transcription, 60 min', [], CLEAN],
    ['GPU check', ['CPU check', 'verify model', 'verify runtime'], CLEAN],
    ['verify runtime', [], CLEAN],
    ['child', [READ], CLEAN],
    [READ, [], CLEAN],
    ['write captions', [], ['clean captions none', CLEAN[1]]],
    ['run Meeting status update, 1 min', [], CLEAN],
  ]) {
    for (const [way, expected] of Object.entries(WAYS)) {
      const name = `${way} at ${point}`;
      const harness = createQwenHarness(t, { captions: point !== 'write captions', points: { [point]: (job) => { job[way](); } } });
      const { error, files, row, running, cancelFlag } = await harness.runJob();
      assert.equal(error?.code, expected.code, name);
      assert.deepEqual(harness.after(point), [...steps, ...expected.save, ...clean, ...expected.end], name);
      assert.deepEqual([files, row, running, cancelFlag], [[], expected.row, null, expected.cancelFlag], name);
    }
  }
  const late = createQwenHarness(t, { points: { 'Transcription done': (job) => { job.cancel(); } } });
  await late.runJob();
  assert.deepEqual(late.after(READ), [...WAYS.cancel.save, ...CLEAN, ...WAYS.cancel.end]);
  const stale = createQwenHarness(t);
  assert.equal((await stale.runJob({ epoch: 7 })).error.code, 'TRANSCRIPTION_CANCELLED');
});

test('a job that would replace a transcript measures the recording first, and a cancel ends that', async (t) => {
  for (const [name, answer, act, code, row] of [
    ['damaged', { stdout: '{"isPartlyReadable":true}' }, () => {}, 'RECORDING_PARTLY_READABLE', 'failed/failed'],
    ['cancelled', { code: 1, stderr: 'killed' }, (job) => job.cancel(), 'TRANSCRIPTION_CANCELLED', 'failed/cancelled'],
  ]) {
    const spawned = [];
    const registered = [];
    const harness = createQwenHarness(t, { overrides: {
      runWallClockComputeAction: ({ action }) => action((child) => registered.push(child), { signal: { aborted: false } }),
      getBackendModuleArgs: (module) => [module],
      spawnTrackedPython: ([module]) => {
        const child = harness.fakeChild(answer);
        spawned.push([module, child]);
        act(harness.control);
        return child;
      },
      collectPythonProcessOutput: (child) => {
        const out = { stdout: '', stderr: '' };
        for (const stream of Object.keys(out)) child[stream].on('data', (data) => { out[stream] += data; });
        return { getStdout: () => out.stdout, getStderr: () => out.stderr };
      },
    } });
    harness.meeting.transcript = TRANSCRIPT;
    const ended = await harness.runJob();
    assert.deepEqual([ended.error.code, ended.row, ended.files], [code, row, []], name);
    assert.deepEqual(spawned.map(([module]) => module), ['transcription.readable_audio'], name);
    assert.deepEqual(registered, [spawned[0][1]], `${name}: a cancel can stop the measurement`);
    assert.ok(!harness.log.includes('GPU check') && !harness.log.includes('verify model'), name);
  }
});

test('a deadline ends the job with its reason', async (t) => {
  for (const [reason, message] of [[new Error('timed out'), 'timed out'], [undefined, 'Qwen3-ASR transcription deadline expired.']]) {
    for (const [point, steps] of [['run Transcription, 60 min', []], ['verify runtime', []], ['child', [READ]]]) {
      const harness = createQwenHarness(t, { points: { [point]: (job) => { job.expire(reason); } } });
      const { error, row, files } = await harness.runJob();
      assert.deepEqual([error.message, row, files], [message, 'failed/failed', []], point);
      assert.deepEqual(harness.after(point), [...steps, `save failure: clean(${message})`, ...CLEAN, 'row failed/failed'], point);
    }
  }
});

test('a Store build refuses the job before taking the slot', async (t) => {
  const harness = createQwenHarness(t, { store: true });
  const { error, row } = await harness.runJob();
  assert.deepEqual([error.code, row], ['STORE', 'failed/failed']);
  assert.deepEqual(harness.log, ['save failure: clean(STORE)', 'clean captions none', 'row failed/failed']);
});

test('a request, runtime or file that does not match is refused with its reason', async (t) => {
  const request = qwenRequest();
  const cuda = { ...request, device: 'cuda' };
  const anyRequest = { requestsHaveSameIdentity: () => true };
  const selection = 'QWEN3_ASR_SELECTION_UNAVAILABLE';
  const saved = 'Saved Qwen3-ASR selection is unavailable.';
  const model = 'The exact saved Qwen3-ASR model revision is unavailable.';
  const invalid = 'QWEN3_ASR_INVALID_OUTPUT';
  const write = (text) => ({ child: (job, { candidatePath }) => { fs.writeFileSync(candidatePath, text); } });
  for (const [name, options, code, message, last] of [
    ['no saved request', { points: { 'look up meeting': () => null }, overrides: anyRequest }, selection, saved, 'target options'],
    ['another attempt', { points: { 'look up meeting': () => ({ transcriptionRequest: { ...request, attemptId: 'attempt-2' } }) } }, selection, saved, 'target options'],
    ['unknown model', { request: { ...request, modelId: 'other' }, saved: request, overrides: anyRequest }, selection, model, 'run Transcription, 60 min'],
    ['another revision', { request: { ...request, artifactRevision: 'other' }, saved: request, overrides: anyRequest }, selection, model, 'run Transcription, 60 min'],
    ['GPU gone', { request: cuda, saved: request, overrides: anyRequest }, 'QWEN3_ASR_GPU_UNAVAILABLE',
      'Qwen3-ASR CUDA acceleration requires an NVIDIA GPU with CUDA 13. CPU is not substituted for an explicit GPU request.', 'CPU check'],
    ['another runtime', { points: { 'CPU check': () => false } }, selection, 'The exact saved Qwen3-ASR runtime is unavailable.', 'CPU check'],
    ['empty transcript', { points: write(' \n') }, invalid, 'Qwen3-ASR candidate transcript is invalid.', READ],
    ['no transcript heading', { points: write('# Weekly\n') }, invalid, 'Qwen3-ASR candidate transcript is invalid.', READ],
  ]) {
    const harness = createQwenHarness(t, options);
    if (options.saved) harness.meeting.transcriptionRequest = options.saved;
    const { error, files, row } = await harness.runJob();
    assert.deepEqual([error.message, error.code, files, row], [message, code, [], 'failed/failed'], name);
    assert.equal(harness.after(last)[0], `save failure: clean(${code})`, name);
  }
});

test('a runtime from before an app update asks for Repair, and a missing one stays missing', async (t) => {
  const request = qwenRequest();
  const older = request.runtimeId.replace(/-v[\d.]+$/, '-v0.8.60');
  const otherBuild = older.replace('linux', 'windows');
  assert.ok(older !== request.runtimeId && otherBuild !== older);
  const missing = () => { throw Object.assign(new Error('Qwen3-ASR runtime folder is missing.'), { code: 'QWEN3_ASR_RUNTIME_INVALID' }); };
  for (const [name, installed, code] of [
    ['older version', [older], 'QWEN3_ASR_REPAIR_NEEDED'],
    ['nothing', [], 'QWEN3_ASR_RUNTIME_INVALID'],
    ['older version of another build', [otherBuild], 'QWEN3_ASR_RUNTIME_INVALID'],
    ['both versions, this one damaged', [older, request.runtimeId], 'QWEN3_ASR_RUNTIME_INVALID'],
  ]) {
    const harness = createQwenHarness(t, { request, points: { 'verify runtime': missing } });
    for (const id of installed) fs.mkdirSync(getQwen3AsrRuntimeDir(harness.context.app.getPath('userData'), id), { recursive: true });
    const { error, row } = await harness.runJob();
    assert.deepEqual([error.code, row], [code, 'failed/failed'], name);
    assert.equal(harness.calls.child, undefined, name);
  }
});

test('a request without a runtime or device uses what the computer has', async (t) => {
  const { runtimeId, device, ...request } = qwenRequest();
  assert.ok(runtimeId && device);
  const harness = createQwenHarness(t, { request, child: { device: undefined } });
  const { row } = await harness.runJob();
  assert.equal(row, 'ready/completed');
  assert.deepEqual([harness.calls.child[0].device, harness.calls.commit[0].result.device], ['cpu', 'cpu']);
});

test('files outside the recordings folder are refused', async (t) => {
  const outside = createQwenHarness(t);
  outside.meeting.audioPath = path.join(outside.root, 'weekly.wav');
  const { error } = await outside.runJob();
  assert.deepEqual([error.message, error.code], ['Invalid candidate transcript path.', 'QWEN3_ASR_INVALID_OUTPUT']);
  assert.deepEqual(outside.after('target options'),
    ['save failure: clean(QWEN3_ASR_INVALID_OUTPUT)', 'clean captions none', 'rm weekly.transcript-ID.md', 'row failed/failed']);

  // The folder is read again for the captions file.
  let reads = 0;
  const moved = createQwenHarness(t, { overrides: { getRecordingsDir: () => {
    reads += 1;
    return reads === 1 ? moved.recordingsDir : path.join(moved.root, 'other');
  } } });
  const ended = await moved.runJob();
  assert.deepEqual([ended.error.message, ended.error.code], ['Invalid candidate captions path.', 'QWEN3_ASR_INVALID_OUTPUT']);
  assert.deepEqual(moved.after('target options'), ['save failure: clean(QWEN3_ASR_INVALID_OUTPUT)', ...CLEAN, 'row failed/failed']);
});

test('a failed commit keeps the files unless saving the failure proves it was lost', async (t) => {
  const lost = () => ({ transcriptionStatus: 'failed' });
  const cancelled = { save: WAYS.cancel.save, end: WAYS.cancel.end, code: 'TRANSCRIPTION_CANCELLED' };
  // Deleting a recording removes only the files it refers to, so its failed commit has to be proved too.
  const deleted = { save: ['save failure: Cancelled by user'], end: ['row removed'] };
  const failed = (text, code) => ({ save: [`save failure: clean(${text})`], end: ['row failed/failed'], code });
  for (const [name, hook, saved, expected] of [
    ['no reply, failure not recorded', (job) => job.fail('no reply'), () => ({ transcriptionStatus: 'completed' }), failed('no reply')],
    ['no reply, nothing returned', (job) => job.fail('no reply'), () => undefined, failed('no reply')],
    ['no reply, saving fails', (job) => job.fail('no reply'), (job) => job.fail('stale'), failed('no reply')],
    ['failure recorded', (job) => job.fail('no reply', 'E_COMMIT'), lost, { ...failed('E_COMMIT', 'E_COMMIT'), clean: true }],
    ['refused, the names changed', (job) => job.fail('The names changed.', 'TRANSCRIPT_CHANGED_DURING_ATTEMPT'), lost,
      { ...failed('The names changed.', 'TRANSCRIPT_CHANGED_DURING_ATTEMPT'), clean: true }],
    ['skipped for Quit, not quitting', (job) => job.fail('skipped', 'TRANSCRIPTION_QUIT_SKIPPED'), lost, { save: [], end: ['row failed/failed'], code: 'TRANSCRIPTION_QUIT_SKIPPED' }],
    ['cancelled by its code', (job) => job.fail('stopped', 'TRANSCRIPTION_CANCELLED'), lost, { ...cancelled, clean: true }],
    ['cancelled by the epoch', (job, harness) => { harness.queue.bumpJobEpoch(MEETING_ID); job.fail('stopped'); }, lost, { ...cancelled, clean: true }],
    ['cancelled by the flag', (job, harness) => { markTranscriptionJobCancelled(harness.state, MEETING_ID); job.fail('stopped'); }, () => null, cancelled],
    ['deleted by its code', (job) => job.fail('gone', 'TRANSCRIPTION_DELETED'), lost, { ...deleted, code: 'TRANSCRIPTION_DELETED', clean: true }],
    ['deleted meanwhile', (job) => { job.remove(); job.fail('stopped'); }, lost, { ...deleted, cancelFlag: true, clean: true }],
    ['deleted, maybe saved', (job) => { job.remove(); job.fail('stopped'); }, (job) => job.fail('STALE_TRANSCRIPTION_ATTEMPT'), { ...deleted, cancelFlag: true }],
    ['quitting meanwhile', (job) => { job.cancel(); job.quit(); job.fail('stopped'); }, lost, { save: [], end: ['row removed'] }],
  ]) {
    const harness = createQwenHarness(t, { points: { commit: (job) => hook(job, harness), 'save failure': saved } });
    const { error, files, running, cancelFlag } = await harness.runJob();
    assert.equal(error.code, expected.code, name);
    assert.deepEqual(harness.after('commit'), [...expected.save, ...(expected.clean ? CLEAN_SENT : []), ...expected.end], name);
    assert.deepEqual([files, running, cancelFlag], [expected.clean ? [] : BOTH, null, expected.cancelFlag || false], name);
  }
  const silent = createQwenHarness(t, { points: { commit: (job) => job.fail('no reply') }, overrides: { failTranscriptionAttempt: undefined } });
  assert.deepEqual((await silent.runJob()).files, BOTH);
  assert.deepEqual(silent.after('commit'), ['row failed/failed']);
});

test('captions that a stopped commit had already renamed are removed with the transcript', async (t) => {
  const harness = createQwenHarness(t, { points: {
    commit: (job, { candidatePath, captionsCandidatePath }) => {
      fs.renameSync(captionsCandidatePath, candidatePath.replace(/\.md$/, '.captions.json'));
      job.cancel();
      job.fail('stopped');
    },
    'save failure': () => ({ transcriptionStatus: 'failed' }),
  } });
  assert.deepEqual((await harness.runJob()).files, []);
});

test('after the commit the transcript stays, whatever stops the job', async (t) => {
  for (const [way, end] of [['cancel', ['row ready/completed']], ['remove', ['row removed']], ['quit', ['row removed']]]) {
    const harness = createQwenHarness(t, { points: { commit: (job) => { job[way](); } } });
    const { error, files, running, cancelFlag } = await harness.runJob();
    assert.equal(error?.code, WAYS[way].code, way);
    assert.deepEqual(harness.after('commit'), end, way);
    assert.deepEqual([files, running, cancelFlag], [BOTH, null, way !== 'quit'], way);
  }
});

test('an attempt replaced by a newer one leaves the queue row to it', async (t) => {
  const attemptToken = {};
  for (const [name, hook, save, code, cancelFlag] of [
    ['cancelled', (job) => { job.cancel(); }, 'save failure: Cancelled by user', 'TRANSCRIPTION_CANCELLED', true],
    ['failed', () => {}, 'save failure: clean(stopped)', undefined, false],
  ]) {
    const harness = createQwenHarness(t, { points: { commit: (job) => { job.supersede(); hook(job); job.fail('stopped'); } } });
    const ended = await harness.runJob({ attemptToken });
    assert.equal(ended.error.code, code, name);
    assert.deepEqual(harness.after('commit'), [save], name);
    assert.deepEqual([ended.row, ended.running, ended.cancelFlag], ['active/persisting', MEETING_ID, cancelFlag], name);
  }
  for (const [name, options, supersede] of [
    ['its own token', { attemptToken }, (harness) => harness.queue.inFlightAttemptTokenByMeetingId.set(MEETING_ID, attemptToken)],
    ['no newer token', { attemptToken }, () => {}],
    ['started without a token', {}, (harness) => harness.control.supersede()],
  ]) {
    const harness = createQwenHarness(t, { points: { commit: (job) => { supersede(harness); job.fail('no reply'); } } });
    const ended = await harness.runJob(options);
    assert.deepEqual([ended.row, ended.running], ['failed/failed', null], name);
  }
  const other = createQwenHarness(t, { points: { commit: (job) => { other.state.activeMeetingId = 'meeting-2'; job.fail('no reply'); } } });
  assert.equal((await other.runJob()).running, 'meeting-2');
});

test('an attempt whose transcript is already saved is refused and its files stay', async (t) => {
  const harness = createQwenHarness(t);
  fs.writeFileSync(candidateOf(harness), 'saved');
  harness.meeting.transcriptPath = candidateOf(harness);
  const { error, files } = await harness.runJob();
  assert.equal(error?.code, 'STALE_TRANSCRIPTION_ATTEMPT');
  assert.deepEqual(files, ['weekly.transcript-ID.md']);
  assert.equal(fs.readFileSync(candidateOf(harness), 'utf8'), 'saved');
});
