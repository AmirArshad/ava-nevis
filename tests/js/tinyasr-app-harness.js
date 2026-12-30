'use strict';

// The real transcription service, its handlers and queues, the real library client and the real meeting_manager.py, on
// a library in a temp folder. `userDataDir` has the models and `resourcesPath` the program. A test may run another
// child in place of `transcription.tinyasr_transcriber` (`spawnTranscriber`) and of `transcription.language_check`.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createTranscriptionService } = require('../../src/main/transcription-service');
const { createMeetingManagerClient } = require('../../src/main/meeting-manager-client');
const { createRecordingPathGuards } = require('../../src/main/recording-path-guards');
const { terminateProcessBestEffort } = require('../../src/main/process-termination');
const { createAsyncActionQueue } = require('../../src/main/ai-compute-queue');
const { buildTranscriptionPlaceholderMarkdown } = require('../../src/main-process/transcription-placeholder');

const backendPath = path.join(__dirname, '../../backend');
const pythonExe = path.join(__dirname, '../../.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

/** Writes what the Python job writes, and answers as it does. */
const FAKE_TRANSCRIBER = `
const fs = require('node:fs');
const args = process.argv.slice(1);
const valueOf = (name) => args[args.indexOf(name) + 1];
if (valueOf('--mode') === 'validate') console.log(JSON.stringify({ ok: true, engine: 'tinyasr' }));
else {
  fs.writeFileSync(valueOf('--output-markdown'), '# Audio Transcript\\n\\n**Language:** ' + valueOf('--language-name') + '\\n**Transcribed with:** TinyASR\\n\\n---\\n\\n## Transcript\\n\\n**[00:00 - 00:01]**  \\nNew text.\\n');
  console.log(JSON.stringify({ engine: 'tinyasr', modelId: valueOf('--model-id'), device: 'cpu', duration: 1, text: 'New text.', segments: [],
    captionCues: [{ startMs: 0, endMs: 900, text: 'New text.' }], captionTimingPrecision: 'word' }));
}`;
const spawnFakeTranscriber = (args) => spawn(process.execPath, ['-e', FAKE_TRANSCRIBER, '--', ...args]);

function createTinyAsrApp({ userDataDir, resourcesPath }, { ffmpegPath = 'ffmpeg', spawnTranscriber = null, spawnLanguageCheck = null, ...deps } = {}) {
  const recordingsDir = path.join(userDataDir, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });
  const app = { getPath: () => userDataDir, isPackaged: true };
  const events = [];
  const children = [];
  const spawnTrackedPython = (args, { modelJob: _modelJob, ...options } = {}) => {
    const spawnFake = { 'transcription.tinyasr_transcriber': spawnTranscriber, 'transcription.language_check': spawnLanguageCheck }[args[1]];
    const child = spawnFake
      ? spawnFake(args.slice(2))
      : spawn(pythonExe, args, { detached: process.platform !== 'win32', ...options });
    // As src/main/python-runtime.js starts them, so a cancel reaches the programs that Python runs.
    child.avanevisProcessGroup = process.platform !== 'win32' && !spawnFake;
    if (args[1] !== 'meeting_manager') children.push({ module: args[1], child, args });
    return child;
  };
  const common = {
    app, path, fs, os,
    pythonConfig: { pythonExe, backendPath, ffmpegPath },
    getBackendModuleArgs: (moduleName, args) => ['-m', moduleName, ...args],
    spawnTrackedPython,
    collectPythonProcessOutput: (python) => {
      const out = { stdout: '', stderr: '' };
      for (const stream of Object.keys(out)) {
        python[stream].setEncoding('utf8');
        python[stream].on('data', (data) => { out[stream] += data; });
      }
      return { getStdout: () => out.stdout, getStderr: () => out.stderr, assertStdoutWithinLimit() {} };
    },
    assertTrustedRendererSender() {},
    getRecordingsDir: () => recordingsDir,
    ...createRecordingPathGuards({ app, getRecordingsDir: () => recordingsDir }),
    sanitizeTranscriptionError: (message) => String(message),
  };
  const client = createMeetingManagerClient(common);
  const computeQueue = createAsyncActionQueue();
  const gpuQueue = createAsyncActionQueue();
  const service = createTranscriptionService({
    ...common,
    resourcesPath,
    enqueueAiComputeAction: (action) => computeQueue.enqueue(() => gpuQueue.enqueue(action)),
    enqueueGpuResourceAction: (action) => gpuQueue.enqueue(action),
    hasPendingAiComputeWork: () => computeQueue.hasPendingWork(),
    getCachedCudaStatus: () => ({ available: false }),
    sendToRenderer: (channel, payload) => events.push([channel, payload]),
    terminateProcessBestEffort,
    summarizeDiarizationError: (message) => String(message || ''),
    getGuidedDiarizationStatusForJob: async () => null,
    buildTranscriptionPlaceholderMarkdown,
    ...client,
    ...deps,
  });
  const handlers = {};
  service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
  const library = path.join(recordingsDir, 'meetings.json');
  return {
    children, client, computeQueue, events, gpuQueue, recordingsDir, service,
    invoke: (channel, options) => handlers[channel]({}, options),
    row: (id) => JSON.parse(fs.readFileSync(library, 'utf8')).find((item) => item.id === id),
    /** Saves a recording and queues it, as after Stop. */
    async record(audioFile, transcriptionSelection, name = path.basename(audioFile), duration = 1) {
      const audioPath = path.join(recordingsDir, name);
      fs.copyFileSync(audioFile, audioPath);
      return service.finalizeRecordingTranscription({ audioPath, duration, transcriptionSelection });
    },
    /** A Retry with a yes to the question about the transcript that it replaces. */
    async retry(id, transcriptionSelection) {
      const ask = (more) => handlers['retry-transcription']({}, { meetingId: id, ...(transcriptionSelection ? { transcriptionSelection } : {}), ...more });
      const answer = await ask();
      return answer?.code === 'REPLACEMENT_NOT_CONFIRMED' ? ask({ replacementStamp: answer.replacement.stamp }) : answer;
    },
    /** The state of a recording once its job has ended. */
    async settled(id) {
      const end = Date.now() + 10 * 60 * 1000;
      for (;;) {
        const job = service.getTranscriptionQueueStatePayload().jobs.find((item) => item.meetingId === id);
        if (job && ['ready', 'failed'].includes(job.status) && !computeQueue.hasPendingWork()) return job;
        if (Date.now() > end) throw new Error('the job never ended');
        await new Promise((resolve) => { setTimeout(resolve, 20); });
      }
    },
  };
}

module.exports = { createTinyAsrApp, pythonExe, skip: fs.existsSync(pythonExe) ? false : 'no Python environment', spawnFakeTranscriber };
