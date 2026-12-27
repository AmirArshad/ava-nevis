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
    // Done within the turns that a test waits, however slow the disk is.
    fs: {
      ...fs,
      promises: {
        ...fs.promises,
        writeFile: async (...args) => fs.writeFileSync(...args),
        rename: async (...args) => fs.renameSync(...args),
        link: async (...args) => fs.linkSync(...args),
        access: async (...args) => fs.accessSync(...args),
        rm: async (...args) => fs.rmSync(...args),
      },
    },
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
        rename: async () => {},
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
      promises: { writeFile: async () => {}, rename: async () => {}, readFile: async () => '' },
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
      promises: { writeFile: async () => {}, rename: async () => {}, readFile: async () => '' },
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
    startRecordingEpoch: 1,
    captureEndedEpoch: null,
    stripIpcErrorPrefix: String,
    freezePresenceClock() {},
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
    UNSAVED_RECORDING: ['The recording could not be saved.'],
    window: {
      recordingOutcomeHelpers: require('../../src/renderer/recording-outcome-helpers'),
      electronAPI: { stopRecording: () => stops.shift()() },
    },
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

function plainRow(row) {
  return JSON.parse(JSON.stringify(row));
}

async function recordAndStop(harness, name, extra, selection = FRENCH) {
  const started = await startRecording(harness, selection, extra);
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

// A Mac runs it on Metal only and refuses the CPU.
const QWEN = { engine: 'qwen3-asr', language: 'fr', device: process.platform === 'darwin' ? 'metal' : 'cpu' };
const later = (turns = 20) => new Promise((resolve) => { const turn = (left) => (left ? setImmediate(turn, left - 1) : resolve()); turn(turns); });

/**
 * A recorder and a transcription service that share one History, connected as in main.js.
 * The save of a stopped recording fails until `failSave` is false. Jobs are queued and never run.
 */
function createFailedSaveHarness({ failStage = false } = {}) {
  const rows = [];
  const control = { failSave: true, failStage, duringSave: null };
  const history = {
    listMeetings: async () => rows.map((row) => ({ ...row })),
    addMeetingToHistory: async (meeting) => {
      await control.duringSave?.();
      if (control.failSave) throw new Error('History could not be written');
      const row = { id: 'saved', ...meeting, audioPath: '/r/meeting_1.opus' };
      rows.push(row);
      return { ...row };
    },
    stageTranscriptionRequest: async (meetingId, request) => {
      if (control.failStage) throw new Error('disk full');
      const row = rows.find((item) => item.id === meetingId);
      Object.assign(row, { transcriptionRequest: { ...request }, transcriptionStatus: 'pending' });
      return { ...row };
    },
  };
  const recorder = createRecorderHarness(history);
  const handlers = {};
  const service = createTranscriptionService({
    app: { getPath: () => recorder.recordingsDir, isPackaged: false },
    path, fs, os,
    pythonConfig: { backendPath: recorder.recordingsDir, pythonPath: 'python' },
    spawnTrackedPython: () => { throw new Error('transcription must not spawn'); },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...(args || [])],
    enqueueAiComputeAction: () => new Promise(() => {}),
    detectCpuAvx2SupportImplementation: () => false,
    getCachedCudaStatus: () => ({ available: false }),
    // A Retry that names an engine is refused when that engine is not set up.
    getParakeetStatusForImport: async () => ({ status: 'ready' }),
    buildCudaRuntimeEnv: (env) => env || {},
    getAiAddonRuntimeOptions: () => ({}),
    runWallClockComputeAction: async ({ label, action }) => (String(label).startsWith('Meeting lookup')
      ? { ...rows[0] }
      : action((proc) => proc, { signal: undefined })),
    collectPythonProcessOutput: () => ({ getStdout: () => '', getStderr: () => '', assertStdoutWithinLimit() {} }),
    sendToRenderer() {},
    appendSpawnLogBuffer: (buffer, chunk) => `${buffer}${chunk}`,
    appendSpawnJsonStdout: (buffer) => buffer,
    assertTrustedRendererSender() {},
    getRecordingsDir: () => recorder.recordingsDir,
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingSegmentsPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    terminateProcessBestEffort: async () => {},
    summarizeDiarizationError: (value) => value,
    sanitizeTranscriptionError: (value) => value,
    buildTranscriptionPlaceholderMarkdown: () => '# pending\n',
    formatDurationForTranscript: () => '0:00',
    consumeCapturedTranscriptionRequest: (audioPath) => recorder.service.consumeCapturedTranscriptionRequest(audioPath),
    consumeCapturedAudioOnly: (audioPath) => recorder.service.consumeCapturedAudioOnly(audioPath),
    isCapturedAudioOnly: (audioPath) => recorder.service.isCapturedAudioOnly(audioPath),
    excludeIncompleteTranscription: async (meetingId) => {
      const row = rows.find((item) => item.id === meetingId);
      Object.assign(row, { transcriptionStatus: 'failed', transcriptionResumeExcluded: true });
      return { ...row };
    },
    isQuitCommitted: () => false,
    ...history,
  });
  service.registerIpc({ handle: (channel, handler) => { handlers[channel] = handler; } });
  return {
    recorder, service, rows, control,
    jobs: () => service.getTranscriptionQueueStatePayload().jobs.map((job) => job.meetingId),
    retry: (transcriptionSelection) => {
      handlers['retry-transcription']({ sender: {} }, { meetingId: rows[0].id, ...(transcriptionSelection ? { transcriptionSelection } : {}) }).catch(() => {});
      return later();
    },
    // The scan writes the real path of the folder, which differs from the recorder's when a link leads to it.
    imported: (audioPath, extra) => rows.push({
      id: 'scanned', audioPath: path.join('/real/recordings', path.basename(audioPath)), transcriptPath: '/real/recordings/a.md',
      language: 'en', model: 'unknown', ...extra,
    }),
    // What main.js does when a scan succeeds.
    scanFinished: () => {
      recorder.service.notifyScanImportSucceeded();
      return service.resumePendingTranscriptions({ reason: 'post-scan' });
    },
  };
}

// The scan finds the transcript file that the failed save left, or finds none.
const SCANNED = [
  { transcriptionStatus: 'completed', transcriptionResult: { schemaVersion: 1, engine: 'unknown' } },
  { transcriptionStatus: 'pending' },
];

async function recordAndFailToSave(h, selection, extra) {
  const audioPath = await recordAndStop(h.recorder, 'recording_unsaved.wav', extra, selection);
  const result = await h.service.finalizeRecordingTranscription({ audioPath, language: 'en' });
  assert.equal(result.code, 'PENDING_MEETING_PERSIST_FAILED');
  return audioPath;
}

function assertChoice(h, selection, message) {
  const { engine, language } = h.rows[0].transcriptionRequest || {};
  assert.deepEqual([engine, language], [selection.engine, selection.language], message);
  assert.deepEqual(h.jobs(), [h.rows[0].id], message);
}

test('after a failed save the scan and the resume behind it queue the recording once with the chosen engine', async () => {
  for (const selection of [FRENCH, QWEN]) {
    for (const row of SCANNED) {
      const h = createFailedSaveHarness();
      h.imported(await recordAndFailToSave(h, selection), row);
      const scanned = h.scanFinished();
      await Promise.all([scanned, h.service.resumePendingTranscriptions()]);
      await later();
      assertChoice(h, selection, JSON.stringify([selection, row]));
    }
  }
});

test('Retry after a failed save uses the chosen engine, before and after the resume, unless the user picks another', async () => {
  for (const row of SCANNED) {
    const first = createFailedSaveHarness();
    first.imported(await recordAndFailToSave(first, QWEN), row);
    await first.retry();
    await first.scanFinished();
    assertChoice(first, QWEN, 'Retry first');

    const both = createFailedSaveHarness();
    both.imported(await recordAndFailToSave(both, QWEN), row);
    await Promise.all([both.retry(), both.scanFinished()]);
    assertChoice(both, QWEN, 'at the same time');

    const other = createFailedSaveHarness();
    other.imported(await recordAndFailToSave(other, QWEN), row);
    await other.retry({ engine: 'parakeet', language: 'de' });
    await other.scanFinished();
    assertChoice(other, { engine: 'parakeet', language: 'de' }, 'another choice');
  }
});

test('a choice that could not be stored after a scan is used after the next one', async () => {
  const h = createFailedSaveHarness({ failStage: true });
  h.imported(await recordAndFailToSave(h, QWEN), SCANNED[0]);
  await h.scanFinished();
  assert.deepEqual([h.jobs(), h.rows[0].transcriptionRequest], [[], undefined]);
  h.control.failStage = false;
  await h.scanFinished();
  assertChoice(h, QWEN, 'the chosen engine');
});

test('Retry uses the chosen engine when History took the recording but not the request', async () => {
  const h = createFailedSaveHarness({ failStage: true });
  h.control.failSave = false;
  const { push } = h.rows;
  h.rows.push = (row) => { delete row.transcriptionRequest; return push.call(h.rows, row); };
  await recordAndFailToSave(h, QWEN);
  h.control.failStage = false;
  assert.equal((await h.service.resumePendingTranscriptions()).enqueuedCount, 0);
  await h.retry();
  assertChoice(h, QWEN, 'the chosen engine');
});

test('the scan leaves a recording with its own request, a transcribed one and an audio-only one as they are', async () => {
  const own = { schemaVersion: 1, engine: 'parakeet', language: 'de' };
  const cases = [
    [{ transcriptionStatus: 'failed', transcriptionRequest: own }],
    [{ transcriptionStatus: 'completed', transcriptionResult: { schemaVersion: 1, engine: 'parakeet' } }],
    ...SCANNED.map((row) => [row, { audioOnly: true }]),
  ];
  for (const [row, startOptions] of cases) {
    const h = createFailedSaveHarness();
    h.imported(await recordAndFailToSave(h, QWEN, startOptions), row);
    const before = plainRow(h.rows[0]);
    await h.scanFinished();
    assert.deepEqual([plainRow(h.rows[0]), h.jobs()], [before, []], JSON.stringify(row));
  }
});

test('a scan during the save does not queue the recording a second time', async () => {
  const h = createFailedSaveHarness();
  h.control.failSave = false;
  const audioPath = await recordAndStop(h.recorder, 'recording_slow_save.wav', {}, QWEN);
  h.control.duringSave = async () => {
    h.control.duringSave = null;
    h.imported(audioPath, SCANNED[0]);
    await h.scanFinished();
  };
  assert.equal((await h.service.finalizeRecordingTranscription({ audioPath })).success, true);
  await h.scanFinished();
  assert.deepEqual(h.jobs(), ['saved']);
});

test('a recording that main itself could not save keeps the chosen engine', async () => {
  const h = createFailedSaveHarness();
  await startRecording(h.recorder, QWEN);
  const audioPath = writeRecording(h.recorder, 'recording_exit_unsaved.wav');
  emitResult(h.recorder, audioPath);
  h.recorder.proc.emit('close', 1);
  await later();
  h.imported(audioPath, SCANNED[0]);
  await h.scanFinished();
  assertChoice(h, QWEN, 'the chosen engine');
});
