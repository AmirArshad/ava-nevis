'use strict';

// The real transcription service, IPC handlers and compute queue with the real meeting_manager.py, on a library
// in a temp folder with one finished recording, "weekly". No engine runs: a test says what an engine start does.

const { execFile, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const { createTranscriptionService } = require('../../src/main/transcription-service');
const { createRecordingPathGuards } = require('../../src/main/recording-path-guards');
const { createAsyncActionQueue } = require('../../src/main/ai-compute-queue');

const backendPath = path.join(__dirname, '../../backend');
const pythonExe = path.join(__dirname, '../../.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const skip = fs.existsSync(pythonExe) ? false : 'no Python environment';
const runPython = promisify(execFile);
const TEXT = '# Weekly\n\n## Transcript\n\n**Speaker 1:** Hello.\n';

async function openLibrary(t, { ids = ['weekly'], speakerNames = { 'Speaker 1': 'Mina' }, ...deps } = {}) {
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
    ai: { diarization: { status: 'completed', speakerCount: 1, speakerNames }, summary: { status: 'completed' } },
  });
  const library = path.join(recordingsDir, 'meetings.json');
  fs.writeFileSync(library, JSON.stringify(ids.map(finished)));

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
    listMeetings: () => manage('list'),
    ...deps,
  });
  const handlers = {};
  service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
  const row = (id = ids[0]) => JSON.parse(fs.readFileSync(library, 'utf8')).find((item) => item.id === id);
  return { computeQueue, handlers, manage, recordingsDir, row, service };
}

/** Start a new transcript of a finished recording, as after a yes to the question. `job` ends with the job. */
async function startRetry({ handlers, manage, service }, meetingId) {
  const { transcriptReplacement } = await manage('get', meetingId, '--with-replacement');
  const job = handlers['retry-transcription']({}, { meetingId, replacementStamp: transcriptReplacement.stamp });
  job.catch(() => {});
  await until(() => service.getTranscriptionQueueStatePayload().jobs.some((row) => row.meetingId === meetingId && row.status !== 'failed'));
  return { job };
}

/** Wait for something that has no promise. */
async function until(condition) {
  const end = Date.now() + 20_000;
  while (!await condition()) {
    if (Date.now() > end) throw new Error(`it never happened: ${condition}`);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

module.exports = { openLibrary, startRetry, until, pythonExe, skip, TEXT };
