'use strict';

// A finished recording is transcribed again in another language with another engine, and that ends early. The real
// service, IPC handlers, compute queue and meeting_manager.py run here. Only the engine is a stand-in.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { openLibrary, skip, until } = require('./transcription-library-harness');
const { getAdapterSpec } = require('../../src/main/transcription-engine-catalog');
const { openThreeEngineApp } = require('./three-engine-app');

const EDITED = '# Weekly\n\n## Transcript\n\n**Speaker 1:** Hello, as I wrote it.\n';
// A Mac has Qwen3-ASR only for its own GPU. The device has to be one that the system has, or no job starts.
const CHOICE = { engine: 'qwen3-asr', modelId: 'qwen3-asr-0.6b', language: 'zh', device: process.platform === 'darwin' ? 'metal' : 'cpu' };

/** `run` stands in for the model. It gets the path that the new transcript would be written to. */
async function openWithEngine(t, run) {
  const state = { quit: false };
  const h = await openLibrary(t, {
    distributionMode: 'direct',
    isQuitCommitted: () => state.quit,
    getQwen3AsrStatusImplementation: async ({ modelId }) => ({ status: 'ready', supported: true, models: [{ id: modelId, status: 'ready', ready: true }] }),
    detectQwen3AsrCuda13: async () => false,
    detectCpuAvx2SupportImplementation: async () => true,
    verifyQwen3AsrModelFilesImplementation: async () => {},
    verifyQwen3AsrRuntimeFilesImplementation: async () => ({ executablePath: 'crispasr' }),
    runQwen3AsrProcessForJob: (options) => run(options, h, state),
  });
  fs.writeFileSync(h.row().transcriptPath, EDITED);
  return h;
}

/** The transcript, its names, its text and its summary are as before, and no file of the attempt is left. */
function assertKept(h, before) {
  const { transcriptionRequest: _request, transcriptionAttemptGuard: _guard, transcriptionStatus: _s, transcriptionError: _e, ...kept } = h.row();
  const { transcriptionStatus: _status, transcriptionError: _error, ...earlier } = before;
  assert.deepEqual(kept, earlier);
  assert.equal(kept.ai.diarization.speakerNames['Speaker 1'], 'Mina');
  assert.equal(fs.readFileSync(before.transcriptPath, 'utf8'), EDITED);
}
const files = (h) => fs.readdirSync(h.recordingsDir).filter((name) => name.startsWith('weekly')).sort();

async function retranscribe(h) {
  const ask = (more) => h.handlers['retry-transcription']({}, { meetingId: 'weekly', transcriptionSelection: CHOICE, isNewChoice: true, isPartAccepted: true, ...more });
  const question = await ask({ shownAttemptId: h.row().transcriptionResult.attemptId });
  assert.deepEqual([question.code, question.replacement.speakerNameCount, question.replacement.textEdited], ['REPLACEMENT_NOT_CONFIRMED', 1, true]);
  return ask({ replacementStamp: question.replacement.stamp });
}

for (const [name, run, error] of [
  ['the model fails', async () => { throw new Error('Qwen3-ASR stopped.'); }, /Qwen3-ASR stopped/],
  ['the disk is full', async ({ candidatePath }) => {
    fs.writeFileSync(candidatePath, '# Audio Tr');
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  }, { code: 'ENOSPC' }],
  ['the person cancels', async (_options, h) => {
    void h.handlers['cancel-pending-transcription']({}, { meetingId: 'weekly' });
    await until(() => h.service.getTranscriptionQueueStatePayload().jobs.some((job) => job.status === 'cancelled' || job.phase === 'cancelled'));
    throw new Error('the process was stopped');
  }, { code: 'TRANSCRIPTION_CANCELLED' }],
]) {
  test(`Retranscribe keeps the old transcript, its names, edits and summary when ${name}`, { skip }, async (t) => {
    const h = await openWithEngine(t, run);
    const before = h.row();
    await assert.rejects(retranscribe(h), error);
    await until(() => h.row().transcriptionStatus === 'failed');
    assertKept(h, before);
    assert.deepEqual(files(h), ['weekly.md', 'weekly.wav']);
    assert.equal(h.row().transcriptionRequest.language, 'zh', 'a Retry uses what the person chose');
  });
}

test('Retranscribe keeps the old transcript when the app is closed meanwhile', { skip }, async (t) => {
  const h = await openWithEngine(t, async (_options, _h, state) => { state.quit = true; throw new Error('Transcription was terminated because the app is quitting.'); });
  const before = h.row();
  await assert.rejects(retranscribe(h));
  assert.equal(h.row().transcriptionStatus, 'pending');
  assertKept(h, before);
});

test('a yes to lost names counts for the state that was shown: the new transcript is saved, and a name changed meanwhile keeps the old one', { skip }, async (t) => {
  for (const changes of [false, true]) {
    let onRun = () => {};
    const app = openThreeEngineApp(t, {
      runParakeetProcessForJob: async ({ candidatePath, request }) => {
        onRun();
        fs.writeFileSync(candidatePath, '# Audio Transcript\n\n## Transcript\n\n**Speaker 1:** New text.\n');
        return { text: 'New text.', segments: [], duration: 1, engine: 'parakeet', language: 'en', device: getAdapterSpec(request.adapterId).device, computeType: 'int8' };
      },
    });
    const audio = path.join(app.home.root, 'talk.flac');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=d=3:a=0.3:r=16000', audio]);
    const choice = { engine: 'parakeet', language: 'en' };
    const { meeting: { id } } = await app.record(audio, choice);
    await app.settled(id);
    const library = path.join(app.recordingsDir, 'meetings.json');
    const name = (speaker) => {
      const [row] = JSON.parse(fs.readFileSync(library, 'utf8'));
      row.ai = { ...row.ai, diarization: { ...row.ai?.diarization, status: 'completed', speakerCount: 1, speakerNames: { 'Speaker 1': speaker } } };
      fs.writeFileSync(library, JSON.stringify([row]));
    };
    name('Mina');
    const old = app.row(id);
    const ask = (more) => app.invoke('retry-transcription', { meetingId: id, transcriptionSelection: choice, isNewChoice: true, ...more });
    const question = await ask({});
    assert.equal(question.code, 'REPLACEMENT_NOT_CONFIRMED');
    if (changes) onRun = () => name('Omid');
    const answer = ask({ replacementStamp: question.replacement.stamp });
    if (changes) await assert.rejects(answer, /changed during transcription/);
    else await answer;
    const now = app.row(id);
    assert.equal(now.transcriptPath === old.transcriptPath, changes);
    assert.equal(fs.existsSync(old.transcriptPath), changes);
    if (changes) assert.equal(now.ai.diarization.speakerNames['Speaker 1'], 'Omid');
  }
});
