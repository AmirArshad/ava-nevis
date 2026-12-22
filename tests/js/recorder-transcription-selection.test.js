'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { makeTempDir } = require('./temp-dir');
const { readAppSource } = require('./renderer-source-helpers');

const { createRecorderService } = require('../../src/main/recorder-service');
const { createTranscriptionService } = require('../../src/main/transcription-service');
const { getRecorderModule } = require('../../src/main-process-helpers');
const {
  normalizeRecordingStopPayload,
} = require('../../src/main-process/recorder-output-helpers');
const catalog = require('../../src/main/transcription-engine-catalog');


function createProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { write() {} };
  proc.killed = false;
  proc.pid = 4242;
  proc.kill = () => { proc.killed = true; };
  return proc;
}

function createRecorderHarness(overrides = {}) {
  const userData = makeTempDir('avanevis-selection-');
  const recordingsDir = path.join(userData, 'recordings');
  fs.mkdirSync(recordingsDir);
  const spawned = [];
  const historyAdds = [];
  const staged = [];
  const proc = createProcess();
  let quitWorkflowPromise = null;
  let allowImmediateQuit = false;
  const deps = {
    app: { getPath: () => userData, quit() { deps.quitCalls += 1; } },
    path,
    fs,
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    powerSaveBlocker: { start: () => 1, stop() {} },
    pythonConfig: { pythonExe: 'python', backendPath: recordingsDir, ffmpegPath: 'ffmpeg' },
    spawnTrackedPython(args) {
      spawned.push(args);
      return proc;
    },
    sendToRenderer() {},
    assertTrustedRendererSender() {},
    getMainWindow: () => null,
    setIsQuitting() {},
    getAllowImmediateQuit: () => allowImmediateQuit,
    setAllowImmediateQuit(value) { allowImmediateQuit = value; },
    getQuitWorkflowPromise: () => quitWorkflowPromise,
    setQuitWorkflowPromise(value) { quitWorkflowPromise = value; },
    isQuitCommitted: () => false,
    validateSelectedDevices: async () => ({ ok: true }),
    checkDiskSpace: async () => ({ ok: true }),
    checkAudioOutputSupport: async () => ({ ok: true }),
    getMacOSPermissionStatus: async () => ({ ok: true }),
    addMeetingToHistory: async (meeting) => {
      historyAdds.push(meeting);
      return { id: 'meeting-1', ...meeting };
    },
    stageTranscriptionRequest: async (meetingId, request) => {
      staged.push({ meetingId, request });
      return { id: meetingId, transcriptionRequest: request };
    },
    listMeetings: async () => [],
    formatDurationForTranscript: () => '0:00',
    getRecordingsDir: () => recordingsDir,
    resolveRecorderModule: (platform) => getRecorderModule(platform),
    quitCalls: 0,
    ...overrides,
  };
  const service = createRecorderService(deps);
  const handlers = {};
  service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });
  return { deps, proc, spawned, historyAdds, staged, handlers, recordingsDir, service };
}

async function startRecording(harness, selection, extra = {}) {
  const startPromise = harness.handlers['start-recording']({ sender: {} }, {
    micId: 0,
    loopbackId: 1,
    captureMode: 'mic-and-desktop',
    isFirstRecording: false,
    transcriptionSelection: selection,
    ...extra,
  });
  await new Promise((resolve) => setImmediate(resolve));
  harness.proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    type: 'event',
    event: 'recording_started',
    message: 'Recording started!',
  })}\n`));
  return startPromise;
}

test('successful stop and failure with audio keep selection; cancel and missing audio do not', () => {
  const audioPath = '/tmp/avanevis-selection/meeting.opus';
  const selection = {
    schemaVersion: 1,
    attemptId: '11111111-1111-4111-8111-111111111111',
    engine: 'whisper',
    language: 'fr',
    modelSize: 'medium',
  };
  assert.equal(
    normalizeRecordingStopPayload({
      success: true,
      audioPath,
      duration: 3,
      transcriptionSelection: selection,
    }, { existsSync: () => true }).transcriptionSelection.language,
    'fr',
  );
  assert.equal(
    Object.hasOwn(
      normalizeRecordingStopPayload({
        success: true,
        cancelled: true,
        transcriptionSelection: selection,
      }, { existsSync: () => false }),
      'transcriptionSelection',
    ),
    false,
  );
  const failed = normalizeRecordingStopPayload({
    success: false,
    code: 'RECORDING_FAILED',
    message: 'failed',
    audioPath,
    transcriptionSelection: selection,
  }, { existsSync: () => true });
  assert.equal(failed.audioPath, audioPath);
  assert.equal(failed.transcriptionSelection.attemptId, selection.attemptId);
  assert.equal(
    Object.hasOwn(
      normalizeRecordingStopPayload({
        success: false,
        code: 'RECORDING_FAILED',
        message: 'failed',
        audioPath,
        transcriptionSelection: selection,
      }, { existsSync: () => false }),
      'transcriptionSelection',
    ),
    false,
  );
});

test('start refuses a Whisper selection before spawning the recorder (H-1)', async () => {
  const harness = createRecorderHarness();
  const started = await startRecording(harness, {
    engine: 'whisper',
    language: 'fr',
    modelSize: 'medium',
  });
  assert.equal(started.success, false);
  assert.equal(started.code, 'WHISPER_RETIRED');
  assert.equal(harness.spawned.length, 0);

  const unsupported = await startRecording(harness, { engine: 'parakeet', language: 'ja' });
  assert.equal(unsupported.success, false);
  assert.equal(unsupported.code, 'PARAKEET_UNSUPPORTED_LANGUAGE');
  assert.equal(harness.spawned.length, 0);
});

test('start snapshots the passed selection and stop keeps it when stdout omits it', async () => {
  const harness = createRecorderHarness();
  const started = await startRecording(harness, {
    engine: 'parakeet',
    language: 'fr',
  });
  assert.equal(started.success, true);
  const args = harness.spawned[0];
  const selection = JSON.parse(args[args.indexOf('--transcription-selection') + 1]);
  assert.equal(selection.engine, 'parakeet');
  assert.equal(selection.language, 'fr');
  assert.equal(selection.modelId, catalog.PARAKEET_MODEL_ID);
  assert.match(selection.attemptId, /^[0-9a-f-]{36}$/);

  const audioPath = path.join(harness.recordingsDir, 'recording_fr.wav');
  fs.writeFileSync(audioPath, 'audio');
  const stopPromise = harness.handlers['stop-recording']({ sender: {} });
  await new Promise((resolve) => setImmediate(resolve));
  harness.proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    success: true,
    audioPath,
    duration: 4,
  })}\n`));
  harness.proc.emit('close', 0);
  const stopped = await stopPromise;
  assert.equal(stopped.transcriptionSelection.engine, 'parakeet');
  assert.equal(stopped.transcriptionSelection.adapterId, selection.adapterId);
  assert.equal(stopped.transcriptionSelection.attemptId, selection.attemptId);
});

test('quit-stop stages the snapshotted request and does not enqueue transcription', async () => {
  const harness = createRecorderHarness();
  await startRecording(harness, {
    engine: 'parakeet',
    language: 'de',
  });
  const audioPath = path.join(harness.recordingsDir, 'recording_quit.wav');
  fs.writeFileSync(audioPath, 'audio');
  const quitPromise = harness.service.handleQuitDuringRecording({
    interceptQuit: true,
    state: 'recording',
    progressMessage: 'Saving before quit',
  });
  await new Promise((resolve) => setImmediate(resolve));
  harness.proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    success: true,
    audioPath,
    duration: 2,
  })}\n`));
  harness.proc.emit('close', 0);
  await quitPromise;

  assert.equal(harness.historyAdds.length, 1);
  assert.equal(harness.historyAdds[0].language, 'de');
  assert.equal(harness.historyAdds[0].model, catalog.PARAKEET_MODEL_ID);
  assert.equal(harness.historyAdds[0].transcriptionRequest.engine, 'parakeet');
  assert.equal(harness.historyAdds[0].transcriptionRequest.language, 'de');
  assert.equal(harness.historyAdds[0].transcriptionRequest.attemptId, harness.historyAdds[0].transcriptionRequest.attemptId);
  assert.equal(harness.staged.length, 0);
  assert.equal(harness.spawned.length, 1);
  assert.equal(fs.existsSync(audioPath), true);
  assert.equal(harness.deps.quitCalls, 1);
});

test('quit save excludes a pending row when the request is not stored', async () => {
  const excluded = [];
  const harness = createRecorderHarness({
    addMeetingToHistory: async (meeting) => ({
      id: 'meeting-1',
      audioPath: meeting.audioPath,
      transcriptionStatus: 'pending',
      language: meeting.language,
      model: meeting.model,
    }),
    stageTranscriptionRequest: async () => {
      throw new Error('metadata store unavailable');
    },
    excludeIncompleteTranscription: async (meetingId) => {
      excluded.push(meetingId);
      return { id: meetingId, transcriptionStatus: 'failed', transcriptionResumeExcluded: true };
    },
  });
  await startRecording(harness, {
    engine: 'parakeet',
    language: 'de',
  });
  const audioPath = path.join(harness.recordingsDir, 'recording_quit.wav');
  fs.writeFileSync(audioPath, 'audio');
  const quitPromise = harness.service.handleQuitDuringRecording({
    interceptQuit: true,
    state: 'recording',
    progressMessage: 'Saving before quit',
  });
  await new Promise((resolve) => setImmediate(resolve));
  harness.proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
    success: true,
    audioPath,
    duration: 2,
  })}\n`));
  harness.proc.emit('close', 0);
  await quitPromise;
  assert.deepEqual(excluded, ['meeting-1']);
  assert.equal(fs.existsSync(audioPath), true);
});

test('renderer stop uses the capture snapshot instead of live settings', () => {
  const source = readAppSource();
  assert.match(source, /activeRecordingTranscriptionSelection = snapshotTranscriptionSelection\(\)/);
  assert.match(source, /transcriptionSelection: activeRecordingTranscriptionSelection/);
  assert.match(
    source,
    /const capturedSelection = options\.transcriptionSelection\s*\|\| activeRecordingTranscriptionSelection/,
  );
  assert.match(source, /transcriptionSelection: capturedSelection \|\| null/);
  // H-2: the captured language is sent as chosen, not forced to 'auto'.
  assert.match(source, /const language = capturedSelection\?\.language \|\| 'auto';/);
  assert.doesNotMatch(source, /capturedSelection\?\.engine === 'parakeet'\s*\?\s*'auto'/);
});

test('failed request persistence does not enqueue, delete audio, or leave a resumable row', async () => {
  const recordingsDir = makeTempDir('avanevis-finalize-');
  const audioPath = path.join(recordingsDir, 'a.opus');
  fs.writeFileSync(audioPath, 'audio');
  let enqueued = 0;
  const rows = [];
  const service = createTranscriptionService({
    app: { getPath: () => recordingsDir, isPackaged: false },
    path,
    fs: {
      promises: {
        writeFile: async () => {},
        readFile: async () => '',
        rm: async () => { throw new Error('audio must not be deleted'); },
      },
      existsSync: () => true,
    },
    os,
    pythonConfig: { backendPath: recordingsDir, pythonPath: 'python' },
    spawnTrackedPython: () => { throw new Error('transcription must not spawn'); },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...(args || [])],
    enqueueAiComputeAction: async () => { enqueued += 1; },
    getCachedCudaStatus: () => ({ available: false }),
    buildCudaRuntimeEnv: (env) => env || {},
    getAiAddonRuntimeOptions: () => ({}),
    collectPythonProcessOutput: () => ({
      getStdout: () => '',
      getStderr: () => '',
      assertStdoutWithinLimit() {},
    }),
    sendToRenderer() {},
    sendRedactedProgress() {},
    flushRedactedProgress() {},
    appendSpawnLogBuffer: (buffer, chunk) => `${buffer}${chunk}`,
    appendSpawnJsonStdout: (buffer) => buffer,
    assertTrustedRendererSender() {},
    getRecordingsDir: () => recordingsDir,
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingSegmentsPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    terminateProcessBestEffort: async () => {},
    summarizeDiarizationError: (value) => value,
    sanitizeTranscriptionError: (value) => value,
    buildTranscriptionPlaceholderMarkdown: () => '# pending\n',
    formatDurationForTranscript: () => '0:00',
    addMeetingToHistory: async (meeting) => {
      const row = {
        id: 'm1',
        audioPath,
        transcriptionStatus: 'pending',
        language: meeting.language,
        model: meeting.model,
      };
      rows.push(row);
      return row;
    },
    stageTranscriptionRequest: async () => {
      throw new Error('metadata store unavailable');
    },
    excludeIncompleteTranscription: async (meetingId) => {
      const row = rows.find((item) => item.id === meetingId);
      row.transcriptionStatus = 'failed';
      row.transcriptionResumeExcluded = true;
      return row;
    },
    listMeetings: async () => rows.map((row) => ({ ...row })),
    isQuitCommitted: () => false,
  });

  const result = await service.finalizeRecordingTranscription({
    audioPath,
    language: 'en',
    modelSize: 'small',
  });
  assert.equal(result.success, false);
  assert.equal(result.code, 'PENDING_MEETING_PERSIST_FAILED');
  assert.equal(enqueued, 0);
  assert.equal(fs.existsSync(audioPath), true);
  const resumed = await service.resumePendingTranscriptions();
  assert.equal(resumed.enqueuedCount, 0);
  assert.equal(rows[0].transcriptionStatus, 'failed');
});

for (const [label, gpuReady] of [['the CPU base adapter when no GPU runtime is ready', false],
  ['the CUDA adapter when its runtime is ready', true]]) test(`a Parakeet request without an adapter queues with ${label}`, {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, async () => {
  const spec = catalog.getAdapterSpec(gpuReady ? catalog.ADAPTERS.LINUX_CUDA : catalog.ADAPTERS.LINUX_CPU);
  const recordingsDir = makeTempDir('avanevis-parakeet-finalize-');
  const audioPath = path.join(recordingsDir, 'a.opus');
  fs.writeFileSync(audioPath, 'audio');
  let enqueued = 0;
  let savedRequest = null;
  const service = createTranscriptionService({
    app: { getPath: () => recordingsDir, isPackaged: false },
    path,
    fs: {
      promises: { writeFile: async () => {}, readFile: async () => '' },
      existsSync: () => true,
    },
    os,
    pythonConfig: { backendPath: recordingsDir, pythonPath: 'python' },
    spawnTrackedPython: () => { throw new Error('transcription must not spawn'); },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...(args || [])],
    enqueueAiComputeAction: async () => { enqueued += 1; },
    getCachedCudaStatus: () => ({ available: false }),
    buildCudaRuntimeEnv: (env) => env || {},
    getAiAddonRuntimeOptions: () => ({}),
    collectPythonProcessOutput: () => ({
      getStdout: () => '',
      getStderr: () => '',
      assertStdoutWithinLimit() {},
    }),
    sendToRenderer() {},
    sendRedactedProgress() {},
    flushRedactedProgress() {},
    appendSpawnLogBuffer: (buffer, chunk) => `${buffer}${chunk}`,
    appendSpawnJsonStdout: (buffer) => buffer,
    assertTrustedRendererSender() {},
    getRecordingsDir: () => recordingsDir,
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingSegmentsPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    terminateProcessBestEffort: async () => {},
    summarizeDiarizationError: (value) => value,
    sanitizeTranscriptionError: (value) => value,
    buildTranscriptionPlaceholderMarkdown: () => '# pending\n',
    formatDurationForTranscript: () => '0:00',
    addMeetingToHistory: async (meeting) => {
      savedRequest = meeting.transcriptionRequest;
      return { id: 'm1', audioPath, ...meeting };
    },
    stageTranscriptionRequest: async () => {
      throw new Error('the request must be stored with the pending meeting');
    },
    listMeetings: async () => [],
    isQuitCommitted: () => false,
    resolveDefaultParakeetAdapterId: () => (gpuReady ? catalog.ADAPTERS.LINUX_CUDA : catalog.ADAPTERS.LINUX_CPU),
  });

  const result = await service.finalizeRecordingTranscription({
    audioPath,
    transcriptionSelection: {
      engine: 'parakeet',
      language: 'en',
    },
  });
  assert.equal(result.success, true);
  assert.equal(result.enqueued, true);
  assert.equal(enqueued, 1);
  assert.equal(savedRequest.engine, 'parakeet');
  assert.equal(savedRequest.adapterId, spec.adapterId);
  assert.equal(savedRequest.runtimeLockId, spec.runtimeLockId);
});

test('finalize uses the captured request and ignores a renderer attempt id', async () => {
  const recordingsDir = makeTempDir('avanevis-captured-');
  const audioPath = path.join(recordingsDir, 'a.opus');
  fs.writeFileSync(audioPath, 'audio');
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const captured = {
    ...resolveTranscriptionRequest({ engine: 'parakeet', language: 'fr' }, {
      platform: process.platform, arch: process.arch, osRelease: os.release(),
    }).request,
    attemptId: '11111111-1111-4111-8111-111111111111',
  };
  let saved = null;
  const service = createTranscriptionService({
    app: { getPath: () => recordingsDir, isPackaged: false },
    path,
    fs: {
      promises: { writeFile: async () => {}, readFile: async () => '' },
      existsSync: () => true,
    },
    os,
    pythonConfig: { backendPath: recordingsDir, pythonPath: 'python' },
    spawnTrackedPython: () => { throw new Error('transcription must not spawn'); },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...(args || [])],
    enqueueAiComputeAction: async () => {},
    getCachedCudaStatus: () => ({ available: false }),
    buildCudaRuntimeEnv: (env) => env || {},
    getAiAddonRuntimeOptions: () => ({}),
    collectPythonProcessOutput: () => ({
      getStdout: () => '',
      getStderr: () => '',
      assertStdoutWithinLimit() {},
    }),
    sendToRenderer() {},
    sendRedactedProgress() {},
    flushRedactedProgress() {},
    appendSpawnLogBuffer: (buffer, chunk) => `${buffer}${chunk}`,
    appendSpawnJsonStdout: (buffer) => buffer,
    assertTrustedRendererSender() {},
    getRecordingsDir: () => recordingsDir,
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingSegmentsPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    terminateProcessBestEffort: async () => {},
    summarizeDiarizationError: (value) => value,
    sanitizeTranscriptionError: (value) => value,
    buildTranscriptionPlaceholderMarkdown: () => '# pending\n',
    formatDurationForTranscript: () => '0:00',
    consumeCapturedTranscriptionRequest: (requestedPath) => (
      requestedPath === audioPath ? captured : null
    ),
    addMeetingToHistory: async (meeting) => {
      saved = meeting;
      return { id: 'm1', audioPath, ...meeting };
    },
    listMeetings: async () => [],
    isQuitCommitted: () => false,
  });

  const result = await service.finalizeRecordingTranscription({
    audioPath,
    transcriptionSelection: {
      schemaVersion: 1,
      attemptId: '22222222-2222-4222-8222-222222222222',
      engine: 'whisper',
      language: 'en',
      modelSize: 'tiny',
    },
  });
  assert.equal(result.success, true);
  assert.equal(saved.transcriptionRequest.attemptId, captured.attemptId);
  assert.equal(saved.transcriptionRequest.engine, 'parakeet');
  assert.equal(saved.transcriptionRequest.adapterId, captured.adapterId);
  assert.equal(saved.transcriptionRequest.runtimeLockId, captured.runtimeLockId);
});

const FRENCH = { engine: 'parakeet', language: 'fr' };

function writeRecording(harness, name) {
  const audioPath = path.join(harness.recordingsDir, name);
  fs.writeFileSync(audioPath, 'audio');
  return audioPath;
}

function emitResult(harness, audioPath) {
  harness.proc.stdout.emit('data', Buffer.from(`${JSON.stringify({ success: true, audioPath, duration: 2 })}\n`));
}

// Saved as "kept without a transcript": no request, nothing pending, so resume never queues it.
function assertSavedAudioOnly(harness, audioPath) {
  assert.equal(harness.historyAdds.length, 1);
  const saved = harness.historyAdds[0];
  assert.equal(saved.audioPath, audioPath);
  assert.equal(saved.transcriptionStatus, 'failed');
  assert.equal(saved.transcriptionError, 'AUDIO_ONLY_NOT_TRANSCRIBED');
  assert.equal('transcriptionRequest' in saved, false);
  assert.equal(saved.language, 'fr');
  assert.equal(harness.staged.length, 0);
  const placeholder = fs.readFileSync(saved.transcriptPath, 'utf8');
  assert.match(placeholder, /Saved without a transcript/);
  assert.doesNotMatch(placeholder, /failed|Retry/i);
}

test('start validates audioOnly strictly and passes it to the recorder', async () => {
  for (const audioOnly of ['true', 1, 0, '', {}, []]) {
    const harness = createRecorderHarness();
    const refused = await harness.handlers['start-recording']({ sender: {} }, {
      micId: 0, loopbackId: 1, captureMode: 'mic-and-desktop', transcriptionSelection: FRENCH, audioOnly,
    });
    assert.equal(refused.success, false, JSON.stringify(audioOnly));
    assert.equal(refused.code, 'INVALID_AUDIO_ONLY');
    assert.equal(harness.spawned.length, 0);
    assert.equal(harness.service.getCaptureState().state, 'idle');
  }
  for (const [audioOnly, expected] of [[true, true], [false, false], [undefined, false], [null, false]]) {
    const harness = createRecorderHarness();
    assert.equal((await startRecording(harness, FRENCH, { audioOnly })).success, true);
    assert.equal(harness.spawned[0].includes('--audio-only'), expected, String(audioOnly));
    harness.service.clearRecordingRuntimeState('test finished');
  }
});

test('quitting during an audio-only recording saves it without a transcription request', async () => {
  const harness = createRecorderHarness();
  await startRecording(harness, FRENCH, { audioOnly: true });
  const audioPath = writeRecording(harness, 'recording_quit.wav');
  const quitPromise = harness.service.handleQuitDuringRecording({ interceptQuit: true, state: 'recording' });
  await new Promise((resolve) => setImmediate(resolve));
  emitResult(harness, audioPath);
  harness.proc.emit('close', 0);
  await quitPromise;
  assertSavedAudioOnly(harness, audioPath);
  assert.equal(harness.deps.quitCalls, 1);
});

test('a cancelled quit that finishes an audio-only recording keeps it audio only', async () => {
  const harness = createRecorderHarness({
    getRecordingStopTimeoutMs: () => 5,
    dialog: { showMessageBox: async () => ({ response: 0 }) },
  });
  await startRecording(harness, FRENCH, { audioOnly: true });
  const audioPath = writeRecording(harness, 'recording_quit_cancelled.wav');
  const quitPromise = harness.service.handleQuitDuringRecording({ interceptQuit: true, state: 'recording' });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(harness.historyAdds.length, 0);
  emitResult(harness, audioPath);
  harness.proc.emit('close', 0);
  await quitPromise;
  assertSavedAudioOnly(harness, audioPath);
  assert.equal(harness.deps.quitCalls, 0);
});

test('an audio-only recording recovered after an unexpected recorder exit stays audio only', async () => {
  const harness = createRecorderHarness();
  await startRecording(harness, FRENCH, { audioOnly: true });
  const audioPath = writeRecording(harness, 'recording_exit.wav');
  emitResult(harness, audioPath);
  harness.proc.emit('close', 1);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assertSavedAudioOnly(harness, audioPath);
});

test('a stop that fails and is retried still reports audio only, and the next recording does not', async () => {
  const harness = createRecorderHarness();
  let writes = 0;
  harness.proc.stdin = {
    write() {
      writes += 1;
      if (writes === 1) throw new Error('EPIPE');
    },
  };
  await startRecording(harness, FRENCH, { audioOnly: true });
  await assert.rejects(harness.handlers['stop-recording']({ sender: {} }), /Could not send stop command/);

  const stopAndFinish = async (name) => {
    const audioPath = writeRecording(harness, name);
    const stopPromise = harness.handlers['stop-recording']({ sender: {} });
    await new Promise((resolve) => setImmediate(resolve));
    emitResult(harness, audioPath);
    harness.proc.emit('close', 0);
    return { audioPath, stopped: await stopPromise };
  };

  const retried = await stopAndFinish('recording_retry.wav');
  assert.equal(retried.stopped.audioOnly, true);
  assert.equal(harness.service.isCapturedAudioOnly(retried.audioPath), true);
  assert.equal(harness.service.consumeCapturedAudioOnly(retried.audioPath), true);
  assert.equal(harness.service.isCapturedAudioOnly(retried.audioPath), false);
  assert.equal(harness.service.consumeCapturedAudioOnly(retried.audioPath), false);

  assert.equal((await startRecording(harness, FRENCH)).success, true);
  const next = await stopAndFinish('recording_next.wav');
  assert.equal('audioOnly' in next.stopped, false);
  assert.equal(next.stopped.transcriptionSelection.language, 'fr');
  assert.equal(harness.service.isCapturedAudioOnly(next.audioPath), false);
});

test('renderer stop keeps the audio-only choice until a stop returns, then uses main\'s answer', async () => {
  const source = readAppSource();
  const start = source.indexOf('async function stopRecording() {');
  const stopSource = source.slice(start, source.indexOf('async function discardRecording() {', start));
  const transcribed = [];
  const stops = [];
  const context = require('node:vm').createContext({
    console: { error() {}, warn() {} },
    activeRecordingAudioOnly: true,
    activeRecordingTranscriptionSelection: FRENCH,
    recordingStartTime: null,
    recordingState: 'recording',
    stripIpcErrorPrefix: String,
    currentAudioFile: null,
    currentRecordingDurationSeconds: 0,
    frozenPresenceElapsedText: '',
    addLog() {},
    setTranscriptMessage() {},
    setRecordingState() {},
    showStateAfterFailedCommand: async () => {},
    stopTimer() {},
    audioVisualizer: { stop() {} },
    loadMeetingHistory: async () => {},
    transcribeAudio: async (options) => { transcribed.push(options.skipTranscription); },
    window: { electronAPI: { stopRecording: () => stops.shift()() } },
  });
  require('node:vm').runInContext(stopSource, context);

  stops.push(async () => { throw new Error('Could not send stop command to recorder'); });
  await context.stopRecording();
  assert.equal(context.activeRecordingAudioOnly, true);

  stops.push(async () => ({ success: true, audioPath: '/r/a.opus', duration: 2 }));
  await context.stopRecording();
  assert.deepEqual(transcribed, [true]);
  assert.equal(context.activeRecordingAudioOnly, false);

  // After a reload the renderer has forgotten; main's result still says so. The next one is normal.
  stops.push(async () => ({ success: true, audioPath: '/r/b.opus', duration: 2, audioOnly: true }));
  stops.push(async () => ({ success: true, audioPath: '/r/c.opus', duration: 2 }));
  await context.stopRecording();
  await context.stopRecording();
  assert.deepEqual(transcribed, [true, true, false]);

  assert.match(source, /startRecording\(\{[\s\S]{0,500}?audioOnly: recordAudioOnly,/);
});

async function recordAndStop(harness, name, extra) {
  const started = await startRecording(harness, FRENCH, extra);
  assert.equal(started.success, true);
  const audioPath = writeRecording(harness, name);
  const stopPromise = harness.handlers['stop-recording']({ sender: {} });
  await new Promise((resolve) => setImmediate(resolve));
  emitResult(harness, audioPath);
  harness.proc.emit('close', 0);
  const stopped = await stopPromise;
  assert.equal(stopped.success, true);
  return audioPath;
}

// The row that the scan makes when it finds the placeholder transcript of a save that failed.
function scannedRow(audioPath, extra = {}) {
  return {
    id: 'scanned-1',
    audioPath,
    transcriptionStatus: 'completed',
    transcriptionResult: { schemaVersion: 1, engine: 'unknown' },
    ...extra,
  };
}

async function scanFinished(harness) {
  harness.service.notifyScanImportSucceeded();
  for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

test('a recording whose save failed keeps its engine and language for the next save', async () => {
  const harness = createRecorderHarness();
  const audioPath = await recordAndStop(harness, 'recording_failed_save.wav');
  const first = harness.service.consumeCapturedTranscriptionRequest(audioPath);
  assert.equal(first.language, 'fr');
  assert.deepEqual(harness.service.consumeCapturedTranscriptionRequest(audioPath), first);
});

test('the scan after a failed save stores the chosen engine and language with the recording', async () => {
  const rows = [];
  const staged = [];
  let stageFails = true;
  const harness = createRecorderHarness({
    listMeetings: async () => rows,
    stageTranscriptionRequest: async (meetingId, request) => {
      if (stageFails) throw new Error('disk full');
      staged.push({ meetingId, request });
      return { id: meetingId, transcriptionRequest: request };
    },
  });
  const audioPath = await recordAndStop(harness, 'recording_scanned.wav');
  const chosen = harness.service.consumeCapturedTranscriptionRequest(audioPath);

  await scanFinished(harness);
  rows.push(scannedRow(audioPath));
  await scanFinished(harness);
  assert.equal(staged.length, 0, 'the choice is kept while it cannot be stored');

  stageFails = false;
  await scanFinished(harness);
  assert.deepEqual(staged, [{ meetingId: 'scanned-1', request: chosen }]);

  await scanFinished(harness);
  assert.equal(staged.length, 1, 'a stored choice is not stored again');
});

test('the scan leaves a saved, a transcribed and an audio-only recording as they are', async () => {
  const cases = [
    [{ transcriptionStatus: 'pending', transcriptionRequest: { attemptId: 'other', engine: 'parakeet' } }],
    [{ transcriptionResult: { schemaVersion: 1, engine: 'parakeet' } }],
    [{ transcriptionStatus: 'failed', transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' }, { audioOnly: true }],
  ];
  for (const [row, startOptions] of cases) {
    const rows = [];
    const harness = createRecorderHarness({ listMeetings: async () => rows });
    const audioPath = await recordAndStop(harness, 'recording_kept.wav', startOptions);
    rows.push(scannedRow(audioPath, row));
    await scanFinished(harness);
    assert.equal(harness.staged.length, 0, JSON.stringify(row));
  }
});
