'use strict';

// A finished recording is transcribed again and the new transcription is cancelled before it runs. The real
// service, IPC handlers and compute queue run here with the real meeting_manager.py on a library in a temp folder.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const { createTranscriptionService } = require('../../src/main/transcription-service');
const { createRecordingPathGuards } = require('../../src/main/recording-path-guards');
const { createAsyncActionQueue } = require('../../src/main/ai-compute-queue');
const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');

const backendPath = path.join(__dirname, '../../backend');
const pythonExe = path.join(__dirname, '../../.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const skip = fs.existsSync(pythonExe) ? false : 'no Python environment';
const runPython = promisify(execFile);
const TEXT = '# Weekly\n\n## Transcript\n\n**Speaker 1:** Hello.\n';

async function openLibrary(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-cancel-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const recordingsDir = path.join(root, 'recordings');
  fs.mkdirSync(recordingsDir);
  const file = (name, text) => { fs.writeFileSync(path.join(recordingsDir, name), text); return path.join(recordingsDir, name); };
  const hash = `sha256:${createHash('sha256').update(TEXT).digest('hex')}`;
  const finished = (id) => ({
    id, title: id, date: '2026-01-01T10:00:00', duration: '0:05', durationSeconds: 5, language: 'en', model: 'small',
    audioPath: file(`${id}.wav`, 'audio'), transcriptPath: file(`${id}.md`, TEXT),
    transcriptionStatus: 'completed', transcriptionError: null, transcriptionEngine: 'whisper',
    transcriptionResult: {
      schemaVersion: 1, attemptId: '00000000-0000-4000-8000-000000000001', engine: 'whisper', language: 'en', device: 'cpu',
      computeType: 'int8', artifactRevision: null, transcriptHash: hash, modelSize: 'small',
    },
    ai: { diarization: { status: 'completed', speakerCount: 1, speakerNames: { 'Speaker 1': 'Mina' } }, summary: { status: 'completed' } },
  });
  const library = path.join(recordingsDir, 'meetings.json');
  fs.writeFileSync(library, JSON.stringify([finished('weekly')]));

  const cli = (args) => ['-m', 'meeting_manager', '--recordings-dir', recordingsDir, ...args];
  const manage = async (...args) => JSON.parse((await runPython(pythonExe, cli(args), { cwd: backendPath })).stdout);
  const app = { getPath: () => root, isPackaged: false };
  const getRecordingsDir = () => recordingsDir;
  const computeQueue = createAsyncActionQueue();
  const service = createTranscriptionService({
    app, path, fs, os,
    pythonConfig: { pythonExe, backendPath, ffmpegPath: 'ffmpeg' },
    getBackendModuleArgs: (moduleName, args) => ['-m', moduleName, ...args],
    spawnTrackedPython: (args, options) => spawn(pythonExe, args, options),
    collectPythonProcessOutput: (python) => {
      const out = { stdout: '', stderr: '' };
      for (const stream of Object.keys(out)) python[stream].on('data', (data) => { out[stream] += data; });
      return { getStdout: () => out.stdout, getStderr: () => out.stderr, assertStdoutWithinLimit() {} };
    },
    enqueueAiComputeAction: (action) => computeQueue.enqueue(action),
    getCachedCudaStatus: () => ({ available: false }),
    sendToRenderer() {},
    assertTrustedRendererSender() {},
    getRecordingsDir,
    ...createRecordingPathGuards({ app, getRecordingsDir }),
    sanitizeTranscriptionError: (message) => String(message),
    terminateProcessBestEffort: async (process) => { process?.kill(); },
    getParakeetStatusForJob: async () => { throw new Error('a cancelled job must not start'); },
    stageTranscriptionRequest: (id, request) => manage('stage-transcription-request', id, '--request-json', JSON.stringify(request)),
    failTranscriptionAttempt: (id, attemptId, message) => manage('fail-transcription-attempt', id, '--attempt-id', attemptId, '--error', message),
  });
  const handlers = {};
  service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
  const row = () => JSON.parse(fs.readFileSync(library, 'utf8'))[0];
  return { computeQueue, handlers, manage, recordingsDir, row, service };
}

/** Everything of the earlier transcription is as before. Only the state of the new attempt is added. */
function assertKept({ row, recordingsDir }, before) {
  const { transcriptionRequest, transcriptionAttemptGuard, transcriptionStatus, transcriptionError, ...kept } = row();
  const { transcriptionStatus: _status, transcriptionError: _error, ...earlier } = before;
  assert.deepEqual(kept, earlier);
  assert.equal(kept.ai.diarization.speakerNames['Speaker 1'], 'Mina');
  assert.deepEqual([transcriptionStatus, transcriptionError], ['failed', 'Cancelled by user']);
  assert.equal(fs.readFileSync(before.transcriptPath, 'utf8'), TEXT);
  assert.deepEqual(fs.readdirSync(recordingsDir).filter((name) => name.startsWith('weekly')).sort(), ['weekly.md', 'weekly.wav']);
}

test('a cancel of a new transcription that waits in the queue keeps the earlier one', { skip }, async (t) => {
  const h = await openLibrary(t);
  const before = h.row();
  let release;
  const running = h.computeQueue.enqueue(() => new Promise((resolve) => { release = resolve; }));
  const { replacement } = await h.handlers['retry-transcription']({}, { meetingId: 'weekly' });
  const retry = h.handlers['retry-transcription']({}, { meetingId: 'weekly', replacementStamp: replacement.stamp });
  const ended = assert.rejects(retry, { code: 'TRANSCRIPTION_CANCELLED' });
  while (!h.service.getTranscriptionQueueStatePayload().jobs.length) await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.equal(h.row().transcriptionStatus, 'pending');

  const reply = await h.handlers['cancel-pending-transcription']({}, { meetingId: 'weekly' });
  assert.deepEqual([reply.success, reply.cancelled, reply.deferredSettlement], [true, true, false]);
  assertKept(h, before);
  release();
  await running;
  await ended;
  assertKept(h, before);
});

test('a cancel of a waiting new transcription that no job runs keeps the earlier one', { skip }, async (t) => {
  const h = await openLibrary(t);
  const before = h.row();
  const resolved = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en' },
    { platform: process.platform, arch: process.arch, osRelease: '24.0.0' });
  assert.ok(resolved.ok, resolved.message);
  // The app was closed while the new transcription waited.
  await h.manage('stage-transcription-request', 'weekly', '--request-json',
    JSON.stringify({ ...resolved.request, attemptId: '00000000-0000-4000-8000-000000000002' }));

  const reply = await h.handlers['cancel-pending-transcription']({}, { meetingId: 'weekly' });
  assert.deepEqual([reply.success, reply.cancelled, reply.durableOnly], [true, true, true]);
  assertKept(h, before);
});
