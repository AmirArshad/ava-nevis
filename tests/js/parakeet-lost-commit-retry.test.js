'use strict';

// The save of a Parakeet transcript works, but its reply is lost. The real service, IPC handlers,
// file checks, compute queue and wall clock run here; only Python and the engine are fakes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createTranscriptionService } = require('../../src/main/transcription-service');
const { createRecordingPathGuards } = require('../../src/main/recording-path-guards');
const { createAsyncActionQueue } = require('../../src/main/ai-compute-queue');
const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');

const stale = () => { throw new Error('STALE_TRANSCRIPTION_ATTEMPT'); };

/** The saved meeting, with the attempt guard of `meeting_manager.py`. */
function createMeetingStore(meeting) {
  let guard = meeting.transcriptionRequest.attemptId;
  const change = (updates) => ({ ...Object.assign(meeting, updates) });
  return {
    stage(request) {
      guard = request.attemptId;
      return change({ transcriptionRequest: { ...request }, transcriptionStatus: 'pending', transcriptionError: null });
    },
    fail(attemptId, transcriptionError) {
      if (guard !== attemptId) stale();
      guard = null;
      return change({ transcriptionStatus: 'failed', transcriptionError });
    },
    commit({ attemptId, candidatePath }) {
      if (guard !== attemptId) stale();
      guard = null;
      const previous = meeting.transcriptPath;
      const saved = change({ transcriptPath: candidatePath, transcriptionStatus: 'completed', transcriptionError: null });
      fs.rmSync(previous);
      return saved;
    },
  };
}

test('after a cancel during a save that worked, the transcript is there and Retry runs', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-lost-commit-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const recordingsDir = path.join(root, 'recordings');
  fs.mkdirSync(recordingsDir);
  const audioPath = path.join(recordingsDir, 'weekly.wav');
  const oldTranscript = path.join(recordingsDir, 'weekly.md');
  fs.writeFileSync(audioPath, 'audio');
  fs.writeFileSync(oldTranscript, '# Old\n');

  const resolved = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en' },
    { platform: process.platform, arch: process.arch, osRelease: '24.0.0' });
  assert.ok(resolved.ok, resolved.message);
  const request = { ...resolved.request, attemptId: '00000000-0000-4000-8000-000000000001' };
  const meeting = { id: 'weekly', title: 'Weekly', audioPath, transcriptPath: oldTranscript, transcriptionStatus: 'pending', transcriptionRequest: request };
  const store = createMeetingStore(meeting);

  const app = { getPath: () => root, isPackaged: false };
  const getRecordingsDir = () => recordingsDir;
  const child = () => Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  const computeQueue = createAsyncActionQueue();
  let runs = 0;
  let savedOnce;
  const firstSave = new Promise((resolve) => { savedOnce = resolve; });
  const service = createTranscriptionService({
    app, path, fs, os,
    pythonConfig: { pythonExe: 'python', backendPath: root, ffmpegPath: 'ffmpeg' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    // The only direct Python call left is the meeting lookup.
    spawnTrackedPython: () => {
      const python = child();
      setImmediate(() => python.emit('close', 0));
      return python;
    },
    collectPythonProcessOutput: () => ({ getStdout: () => JSON.stringify(meeting), getStderr: () => '', assertStdoutWithinLimit() {} }),
    enqueueAiComputeAction: (action) => computeQueue.enqueue(action),
    getCachedCudaStatus: () => ({ available: false }),
    sendToRenderer() {},
    assertTrustedRendererSender() {},
    getRecordingsDir,
    ...createRecordingPathGuards({ app, getRecordingsDir }),
    sanitizeTranscriptionError: (message) => String(message),
    terminateProcessBestEffort: async (process) => { process?.emit('close', null); },
    getGuidedDiarizationStatusForJob: async () => null,
    getParakeetStatusForJob: async () => ({ status: 'ready', runtimeDir: root, artifactRevision: request.artifactRevision, runtimeLockId: request.runtimeLockId }),
    probeParakeetRuntime: async (_runtime, { expectedDevice }) => ({ deviceAvailable: true, device: expectedDevice }),
    runParakeetProcessForJob: async ({ candidatePath }) => {
      runs += 1;
      fs.writeFileSync(candidatePath, `# Weekly\n\n## Transcript\n\nRun ${runs}.\n`);
      return { text: '', segments: [], duration: 1, engine: 'parakeet', device: 'cpu', computeType: 'int8', language: 'en' };
    },
    stageTranscriptionRequest: async (_id, next) => store.stage(next),
    failTranscriptionAttempt: async (_id, attemptId, message) => store.fail(attemptId, message),
    commitTranscriptionAttempt: (_id, payload, registerProcess) => {
      const saved = store.commit(payload);
      if (runs > 1) return Promise.resolve(saved);
      // The first save is on disk, but the child is stopped before it answers.
      const python = registerProcess(child());
      return new Promise((_resolve, reject) => {
        python.on('close', () => reject(new Error('Meeting manager command failed')));
        savedOnce();
      });
    },
  });
  const handlers = {};
  service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });

  const first = service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  const firstEnd = assert.rejects(first, { code: 'TRANSCRIPTION_CANCELLED' });
  await firstSave;
  await handlers['cancel-pending-transcription']({}, { meetingId: meeting.id });
  await firstEnd;
  assert.equal(meeting.transcriptionStatus, 'completed');
  assert.equal(fs.existsSync(oldTranscript), false);
  assert.match(fs.readFileSync(meeting.transcriptPath, 'utf8'), /Run 1\./);

  const { meeting: retried } = await handlers['retry-transcription']({}, { meetingId: meeting.id });
  assert.equal(retried.transcriptionStatus, 'completed');
  assert.match(fs.readFileSync(meeting.transcriptPath, 'utf8'), /Run 2\./);
  assert.deepEqual(fs.readdirSync(recordingsDir).sort(), ['weekly.wav', path.basename(meeting.transcriptPath)].sort());
  assert.deepEqual(service.getTranscriptionQueueStatePayload().jobs.map((job) => `${job.status}/${job.phase}`), ['ready/completed']);
});
