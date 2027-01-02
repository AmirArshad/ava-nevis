'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createMeetingManagerClient } = require('../../src/main/meeting-manager-client');
const { until } = require('./library-client-helpers');
const { createRecordingsMaintenanceGate } = require('../../src/main/recordings-maintenance-gate');

test('add-meeting forwards resolved transcription runtime metadata', async () => {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  let spawnedArgs = null;
  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython(args) {
      spawnedArgs = args;
      return proc;
    },
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput(python) {
      let stdout = '';
      python.stdout.on('data', (data) => { stdout += data.toString(); });
      return { getStdout: () => stdout, getStderr: () => '', assertStdoutWithinLimit() {} };
    },
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
  });

  const resultPromise = client.addMeetingToHistory({
    audioPath: '/tmp/avanevis-test/recordings/meeting.opus',
    transcriptPath: '/tmp/avanevis-test/recordings/meeting.md',
    duration: 5,
    language: 'en',
    model: 'medium',
    transcriptionDevice: 'cuda',
    transcriptionComputeType: 'float16',
  });
  proc.stdout.emit('data', Buffer.from('{"id":"meeting"}'));
  proc.emit('close', 0);

  assert.deepEqual(await resultPromise, { id: 'meeting' });
  assert.deepEqual(spawnedArgs.slice(-4), [
    '--transcription-device', 'cuda',
    '--transcription-compute-type', 'float16',
  ]);
});

test('transcription provenance commands forward bounded records and drop paths', async () => {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  let spawnedArgs = null;
  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython(args) {
      spawnedArgs = args;
      return proc;
    },
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput(python) {
      let stdout = '';
      python.stdout.on('data', (data) => { stdout += data.toString(); });
      return { getStdout: () => stdout, getStderr: () => '', assertStdoutWithinLimit() {} };
    },
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
  });

  const pending = client.stageTranscriptionRequest('meeting-1', {
    schemaVersion: 1,
    attemptId: '11111111-1111-1111-1111-111111111111',
    engine: 'parakeet',
    language: 'en',
    modelPath: '/tmp/secret/model.onnx',
    sha256: 'abc',
    token: 'hf_secret',
  }, { cancelGeneration: 2, deleteGeneration: 3 });
  proc.stdout.emit('data', Buffer.from('{"id":"meeting-1"}'));
  proc.emit('close', 0);
  await pending;
  const requestJson = spawnedArgs[spawnedArgs.indexOf('--request-json') + 1];
  assert.equal(JSON.parse(requestJson).engine, 'parakeet');
  assert.equal(requestJson.includes('modelPath'), false);
  assert.equal(requestJson.includes('hf_secret'), false);
  assert.equal(requestJson.includes('/tmp/secret'), false);
  assert.ok(spawnedArgs.includes('--cancel-generation'));
  assert.ok(spawnedArgs.includes('2'));
});

test('commit forwards device, compute type, and transcript hash without paths', async () => {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  let spawnedArgs = null;
  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython(args) {
      spawnedArgs = args;
      return proc;
    },
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput(python) {
      let stdout = '';
      python.stdout.on('data', (data) => { stdout += data.toString(); });
      return { getStdout: () => stdout, getStderr: () => '', assertStdoutWithinLimit() {} };
    },
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
  });
  const hash = `sha256:${'ab'.repeat(32)}`;
  const pending = client.commitTranscriptionAttempt('meeting-1', {
    attemptId: '11111111-1111-4111-8111-111111111111',
    candidatePath: '/tmp/avanevis-test/recordings/candidate.md',
    result: {
      schemaVersion: 1,
      attemptId: '11111111-1111-4111-8111-111111111111',
      engine: 'parakeet',
      language: 'en',
      device: 'cuda',
      computeType: 'float32',
      transcriptHash: hash,
      modelPath: '/tmp/secret/model.onnx',
      token: 'hf_secret',
    },
  });
  proc.stdout.emit('data', Buffer.from('{"id":"meeting-1"}'));
  proc.emit('close', 0);
  await pending;
  const resultJson = spawnedArgs[spawnedArgs.indexOf('--result-json') + 1];
  const parsed = JSON.parse(resultJson);
  assert.equal(parsed.device, 'cuda');
  assert.equal(parsed.computeType, 'float32');
  assert.equal(parsed.transcriptHash, hash);
  assert.equal(resultJson.includes('modelPath'), false);
  assert.equal(resultJson.includes('hf_secret'), false);
});

async function checkDelayedScanHandoff(rejectHandoff) {
  const gate = createRecordingsMaintenanceGate();
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const notifications = [];
  let terminated = false;
  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython: () => proc,
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: () => [],
    collectPythonProcessOutput(python) {
      let stdout = '';
      python.stdout.on('data', (data) => { stdout += data.toString(); });
      return { getStdout: () => stdout, getStderr: () => '', assertStdoutWithinLimit() {} };
    },
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
    recordingsMaintenanceGate: gate,
    recordingsScanTimeoutMs: 5,
    unrefRecordingsScanTimeout: false,
    terminateProcessBestEffort: async () => { terminated = true; },
    onScanSucceeded() { notifications.push('resume'); },
    onMeetingsMutated({ action }) { notifications.push(action); },
  });
  let resolveHandoff;
  let failHandoff;
  const handoff = new Promise((resolve, reject) => {
    resolveHandoff = resolve;
    failHandoff = reject;
  });
  let markHandoffStarted;
  const handoffStarted = new Promise((resolve) => { markHandoffStarted = resolve; });
  const scanPromise = client.scanRecordings({
    beforeAutoResume: () => {
      markHandoffStarted();
      return handoff;
    },
  });
  const outcome = rejectHandoff ? assert.rejects(scanPromise, /request staging failed/) : scanPromise;
  // Observe rejection even if the scanner incorrectly times out before staging settles.
  void outcome.catch(() => {});
  await until(() => proc.listenerCount('close') > 0);
  proc.stdout.emit('data', Buffer.from('{"scanned":1,"added":1,"skipped":0}'));
  proc.emit('close', 0);
  await handoffStarted;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(gate.getOwner(), 'scan');
  assert.equal(gate.tryAcquire('start'), false);
  assert.equal(terminated, false);
  assert.deepEqual(notifications, []);

  if (rejectHandoff) failHandoff(new Error('request staging failed'));
  else resolveHandoff();
  const result = await outcome;
  if (!rejectHandoff) assert.equal(result.added, 1);
  assert.equal(gate.getOwner(), 'idle');
  assert.deepEqual(notifications, rejectHandoff ? [] : ['resume', 'scan']);
}

test('scan keeps admission past the scanner deadline until a successful handoff', () => checkDelayedScanHandoff(false));
test('scan keeps admission past the scanner deadline and suppresses success on handoff failure', () => checkDelayedScanHandoff(true));

test('scan-recordings rejects before spawning while recorder work is active', async () => {
  let spawned = false;
  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython() {
      spawned = true;
      throw new Error('must not spawn');
    },
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: () => [],
    collectPythonProcessOutput: () => ({}),
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
    isRecorderBusy: () => true,
  });
  const handlers = {};
  client.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });

  await assert.rejects(handlers['scan-recordings'](), (error) => {
    assert.equal(error.code, 'RECORDING_IN_PROGRESS');
    return true;
  });
  assert.equal(spawned, false);
});

test('scan-recordings exposes in-progress state until the scanner closes', async () => {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython: () => proc,
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: () => [],
    collectPythonProcessOutput(python) {
      let stdout = '';
      python.stdout.on('data', (data) => { stdout += data.toString(); });
      return { getStdout: () => stdout, getStderr: () => '', assertStdoutWithinLimit() {} };
    },
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
    isRecorderBusy: () => false,
  });
  const handlers = {};
  client.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });

  const scanPromise = handlers['scan-recordings']();
  assert.equal(client.isRecordingsScanInProgress(), true);
  await until(() => proc.listenerCount('close') > 0);
  proc.stdout.emit('data', Buffer.from('{"scanned":0,"added":0,"skipped":0}'));
  proc.emit('close', 0);
  await scanPromise;
  assert.equal(client.isRecordingsScanInProgress(), false);
});

test('scan-recordings timeout terminates the scanner and releases admission', async () => {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  let terminated = false;
  let handedOff = false;
  let notified = false;
  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython: () => proc,
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: () => [],
    collectPythonProcessOutput: () => ({ getStdout: () => '{"scanned":0,"added":0,"skipped":0}', assertStdoutWithinLimit() {} }),
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
    isRecorderBusy: () => false,
    recordingsScanTimeoutMs: 5,
    unrefRecordingsScanTimeout: false,
    terminateProcessBestEffort: async () => {
      assert.equal(client.isRecordingsScanInProgress(), true);
      proc.emit('close', 0);
      terminated = true;
    },
    onScanSucceeded() { notified = true; },
    onMeetingsMutated() { notified = true; },
  });

  await assert.rejects(client.scanRecordings({ beforeAutoResume() { handedOff = true; } }), /timed out/);
  assert.equal(terminated, true);
  assert.equal(handedOff, false);
  assert.equal(notified, false);
  assert.equal(client.isRecordingsScanInProgress(), false);
});

test('update-meeting preserves leading-dash titles and serializes concurrent renames', async () => {
  const processes = [];
  const syncedTitles = [];
  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython(args) {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.args = args;
      processes.push(proc);
      return proc;
    },
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput(python) {
      let stdout = '';
      python.stdout.on('data', (data) => { stdout += data.toString(); });
      return { getStdout: () => stdout, getStderr: () => '', assertStdoutWithinLimit() {} };
    },
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
    afterUpdateMeeting: async (meeting) => { syncedTitles.push(meeting.title); },
  });
  const handlers = {};
  client.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });

  const first = handlers['update-meeting']({}, { meetingId: 'meeting', updates: { title: '-Standup' } });
  const second = handlers['update-meeting']({}, { meetingId: 'meeting', updates: { title: 'Second' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(processes.length, 1, 'second rename must wait for the first subprocess');

  assert.deepEqual(processes[0].args.slice(-3), ['--title=-Standup', '--', 'meeting']);
  processes[0].stdout.emit('data', Buffer.from('{"id":"meeting","title":"-Standup"}'));
  processes[0].emit('close', 0);
  assert.deepEqual(await first, { id: 'meeting', title: '-Standup' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(processes.length, 2);

  processes[1].stdout.emit('data', Buffer.from('{"id":"meeting","title":"Second"}'));
  processes[1].emit('close', 0);
  assert.deepEqual(await second, { id: 'meeting', title: 'Second' });
  assert.deepEqual(syncedTitles, ['-Standup', 'Second']);
});

test('getMeeting spawns --recordings-dir ... get <id> and surfaces errors', async () => {
  const spawned = [];
  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython(args) {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      spawned.push({ args, proc });
      return proc;
    },
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput(python) {
      let stdout = '';
      let stderr = '';
      python.stdout.on('data', (data) => { stdout += data.toString(); });
      python.stderr.on('data', (data) => { stderr += data.toString(); });
      return {
        getStdout: () => stdout,
        getStderr: () => stderr,
        assertStdoutWithinLimit() {},
      };
    },
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
  });

  const okPromise = client.getMeeting('  meeting-42  ');
  assert.deepEqual(spawned[0].args, [
    'meeting_manager',
    '--recordings-dir',
    path.join('/tmp/avanevis-test', 'recordings'),
    'get',
    '--',
    'meeting-42',
  ]);
  spawned[0].proc.stdout.emit('data', Buffer.from('{"id":"meeting-42","captionsAvailable":true}'));
  spawned[0].proc.emit('close', 0);
  assert.deepEqual(await okPromise, { id: 'meeting-42', captionsAvailable: true });

  const failPromise = client.getMeeting('missing');
  spawned[1].proc.stderr.emit('data', Buffer.from('Meeting missing not found'));
  spawned[1].proc.emit('close', 1);
  await assert.rejects(failPromise, /Meeting missing not found/);
});

test('commitTranscriptionAttempt passes --captions-candidate only when provided', async () => {
  const spawnedArgs = [];
  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython(args) {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      spawnedArgs.push(args);
      queueMicrotask(() => {
        proc.stdout.emit('data', Buffer.from('{"id":"meeting-1"}'));
        proc.emit('close', 0);
      });
      return proc;
    },
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput(python) {
      let stdout = '';
      python.stdout.on('data', (data) => { stdout += data.toString(); });
      return { getStdout: () => stdout, getStderr: () => '', assertStdoutWithinLimit() {} };
    },
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
  });

  const baseResult = {
    schemaVersion: 1,
    attemptId: '11111111-1111-4111-8111-111111111111',
    engine: 'whisper',
    language: 'en',
  };

  await client.commitTranscriptionAttempt('meeting-1', {
    attemptId: baseResult.attemptId,
    candidatePath: '/tmp/avanevis-test/recordings/candidate.md',
    result: baseResult,
  });
  assert.equal(spawnedArgs[0].includes('--captions-candidate'), false);

  const captionsCandidate = '/tmp/avanevis-test/recordings/meeting.captions-11111111.json';
  await client.commitTranscriptionAttempt('meeting-1', {
    attemptId: baseResult.attemptId,
    candidatePath: '/tmp/avanevis-test/recordings/candidate.md',
    captionsCandidatePath: captionsCandidate,
    result: baseResult,
  });
  const flagIndex = spawnedArgs[1].indexOf('--captions-candidate');
  assert.notEqual(flagIndex, -1);
  assert.equal(spawnedArgs[1][flagIndex + 1], captionsCandidate);

  // Parakeet v3 detected-language provenance reaches meeting_manager; unbounded keys do not.
  await client.commitTranscriptionAttempt('meeting-1', {
    attemptId: baseResult.attemptId,
    candidatePath: '/tmp/avanevis-test/recordings/candidate.md',
    result: {
      ...baseResult,
      engine: 'parakeet',
      language: 'de',
      detectedLanguage: 'de',
      languageSource: 'parakeet-v3-auto',
      text: 'Hallo zusammen',
    },
  });
  const resultJson = JSON.parse(spawnedArgs[2][spawnedArgs[2].indexOf('--result-json') + 1]);
  assert.equal(resultJson.detectedLanguage, 'de');
  assert.equal(resultJson.languageSource, 'parakeet-v3-auto');
  assert.equal(Object.hasOwn(resultJson, 'text'), false);
});

test('addMeetingToHistory and update-meeting validate and forward --tag / --clear-tag', async () => {
  const spawnedArgs = [];
  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython(args) {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      spawnedArgs.push(args);
      queueMicrotask(() => {
        proc.stdout.emit('data', Buffer.from('{"id":"meeting-1","tag":"voice-note"}'));
        proc.emit('close', 0);
      });
      return proc;
    },
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput(python) {
      let stdout = '';
      python.stdout.on('data', (data) => { stdout += data.toString(); });
      return { getStdout: () => stdout, getStderr: () => '', assertStdoutWithinLimit() {} };
    },
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
  });
  const handlers = {};
  client.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });

  await client.addMeetingToHistory({
    audioPath: '/tmp/avanevis-test/recordings/a.opus',
    transcriptPath: '/tmp/avanevis-test/recordings/a.md',
    duration: 12,
    tag: 'Voice Memo',
  });
  const addTagIdx = spawnedArgs[0].indexOf('--tag');
  assert.notEqual(addTagIdx, -1);
  assert.equal(spawnedArgs[0][addTagIdx + 1], 'voice-note');

  await assert.rejects(
    client.addMeetingToHistory({
      audioPath: '/tmp/avanevis-test/recordings/b.opus',
      transcriptPath: '/tmp/avanevis-test/recordings/b.md',
      duration: 12,
      tag: 'invalid-tag',
    }),
    /Unsupported recording tag/,
  );
  assert.equal(spawnedArgs.length, 1);

  await handlers['update-meeting']({}, { meetingId: 'meeting-1', updates: { tag: 'Lecture / Study' } });
  const updTagIdx = spawnedArgs[1].indexOf('--tag');
  assert.notEqual(updTagIdx, -1);
  assert.equal(spawnedArgs[1][updTagIdx + 1], 'lecture');

  await handlers['update-meeting']({}, { meetingId: 'meeting-1', updates: { tag: null } });
  assert.equal(spawnedArgs[2].includes('--clear-tag'), true);

  await handlers['update-meeting']({}, { meetingId: 'meeting-1', updates: { tag: '' } });
  assert.equal(spawnedArgs[3].includes('--clear-tag'), true);

  await handlers['update-meeting']({}, { meetingId: 'meeting-1', updates: { tag: '   ' } });
  assert.deepEqual(spawnedArgs[4].slice(3), ['update', '--clear-tag', '--', 'meeting-1']);

  await handlers['update-meeting']({}, { meetingId: 'meeting-1', updates: { title: 'Renamed', tag: undefined } });
  assert.deepEqual(spawnedArgs[5].slice(3), ['update', '--title=Renamed', '--', 'meeting-1']);

  await assert.rejects(
    handlers['update-meeting']({}, { meetingId: 'meeting-1', updates: { tag: 'not-a-tag' } }),
    /Unsupported recording tag/,
  );
  assert.equal(spawnedArgs.length, 6);

  const expectedSourceTranscriptHash = `sha256:${'e'.repeat(64)}`;
  await handlers['update-meeting']({}, {
    meetingId: 'meeting-1',
    updates: {
      tag: 'interview',
      speakerNames: { 'Speaker 1': '  Ada* ', SPEAKER_03: '' },
      expectedSourceTranscriptHash,
      expectedTranscriptionAttemptId: '',
    },
  });
  assert.deepEqual(spawnedArgs[6].slice(4), [
    '--tag', 'interview',
    '--speaker-names-json', '{"Speaker 1":"Ada","SPEAKER_03":""}',
    '--expected-source-transcript-hash', expectedSourceTranscriptHash,
    '--expected-transcription-attempt-id=',
    '--', 'meeting-1',
  ]);
  await assert.rejects(
    handlers['update-meeting']({}, { meetingId: 'meeting-1', updates: { speakerNames: { Unknown: 'Ada' } } }),
    /Invalid speaker names/,
  );
  await assert.rejects(
    handlers['update-meeting']({}, { meetingId: 'meeting-1', updates: { speakerNames: { 'Speaker 1': 'Ada' } } }),
    /require the current transcript/,
  );
  assert.equal(spawnedArgs.length, 7);
});

const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const {
  ADAPTERS,
  BOUNDARY_POLICY,
  MLX_MODEL_REVISION,
  PARAKEET_MODEL_ID,
} = require('../../src/main/transcription-engine-catalog');

function makeRealDirClient(userDataDir, spawnTrackedPython) {
  return createMeetingManagerClient({
    app: { getPath: () => userDataDir },
    path,
    fs,
    spawnTrackedPython,
    pythonConfig: { backendPath: path.resolve(__dirname, '..', '..', 'backend') },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput(python) {
      let stdout = '';
      let stderr = '';
      python.stdout.on('data', (data) => { stdout += data.toString(); });
      python.stderr.on('data', (data) => { stderr += data.toString(); });
      return {
        getStdout: () => stdout,
        getStderr: () => stderr,
        assertStdoutWithinLimit() {},
      };
    },
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => path.join(userDataDir, 'recordings'),
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
  });
}

function findPythonWithFilelock() {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const candidates = [
    ...(process.env.AVANEVIS_TEST_PYTHON ? [process.env.AVANEVIS_TEST_PYTHON] : []),
    path.join(repoRoot, '.venv', 'bin', 'python'),
    path.join(repoRoot, '.venv', 'Scripts', 'python.exe'),
    'python3.14',
    'python3',
    'python',
  ];
  for (const candidate of candidates) {
    if ((candidate.includes(path.sep) || candidate.includes('/')) && !fs.existsSync(candidate)) {
      continue;
    }
    const probe = spawnSync(candidate, ['-c', 'import filelock'], { stdio: 'ignore' });
    if (probe && probe.status === 0) {
      return candidate;
    }
  }
  return null;
}

test('listMeetings and getMeeting Node fast-path match Python normalization, cache safely, and detect external edits', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-mm-fast-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const recDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recDir, { recursive: true });

  const transcript1Text = '# Audio Transcript\n\n**[00:01 - 00:05] Speaker 1:** Hello café world.\n';
  const transcript1Hash = `sha256:${crypto.createHash('sha256').update(transcript1Text, 'utf8').digest('hex')}`;
  const transcript1Path = path.join(recDir, 'meeting_1.md');
  const audio1Path = path.join(recDir, 'meeting_1.opus');
  const summary1Path = path.join(recDir, 'meeting_1_summary.md');
  const captions1Path = path.join(recDir, 'meeting_1.captions.json');
  fs.writeFileSync(audio1Path, 'OggS');
  fs.writeFileSync(transcript1Path, transcript1Text, 'utf8');
  fs.writeFileSync(summary1Path, '# Summary\n\nKey takeaway.\n', 'utf8');
  fs.writeFileSync(captions1Path, JSON.stringify({
    schemaVersion: 1,
    sourceTranscriptHash: transcript1Hash,
    engine: 'parakeet',
    timingPrecision: 'word',
    cues: [
      { id: 1, startMs: 1000, endMs: 5000, speaker: 'Speaker 1', text: 'Hello café world.' },
    ],
  }), 'utf8');

  const transcript2Path = path.join(recDir, 'meeting_2.md');
  const audio2Path = path.join(recDir, 'meeting_2.opus');
  fs.writeFileSync(audio2Path, 'OggS');
  fs.writeFileSync(transcript2Path, '# Audio Transcript\n\nOlder recording.\n', 'utf8');

  const attemptId = '11111111-1111-4111-8111-111111111111';
  const runtimeLockId = 'a'.repeat(64);
  const meetings = [
    {
      id: 'm_older',
      title: 'Older Sync',
      date: '2026-01-01T10:00:00Z',
      duration: '1:00',
      durationSeconds: 60,
      audioPath: audio2Path,
      transcriptPath: transcript2Path,
      language: 'en',
      model: 'base',
      tag: 'invalid-legacy-tag',
      transcriptionRequest: { engine: 'unknown-bogus' },
      transcriptionResult: { schemaVersion: 1, engine: 'unknown' },
      transcript: 'should be stripped in listMeetings',
    },
    {
      id: 'm_newer',
      title: 'Newer Sync',
      date: '2026-02-01T10:00:00Z',
      duration: '2:00',
      durationSeconds: 120,
      audioPath: audio1Path,
      transcriptPath: transcript1Path,
      captionsPath: captions1Path,
      language: 'de',
      model: PARAKEET_MODEL_ID,
      tag: 'Voice Memo',
      transcriptionResult: {
        schemaVersion: 1,
        attemptId,
        engine: 'parakeet',
        language: 'auto',
        device: 'metal',
        computeType: 'float32',
        modelId: PARAKEET_MODEL_ID,
        artifactRevision: MLX_MODEL_REVISION,
        adapterId: ADAPTERS.MACOS_METAL,
        runtimeLockId,
        boundaryPolicy: BOUNDARY_POLICY,
        detectedLanguage: 'de',
        languageSource: 'parakeet-v3-auto',
        transcriptHash: transcript1Hash,
      },
      ai: {
        diarization: {
          status: 'completed',
          speakerNames: { 'Speaker 1': '  Élodie* --> ', SPEAKER_02: 'Bob', BadKey: 'Ignored' },
        },
        summary: {
          status: 'completed',
          markdownPath: summary1Path,
          sourceTranscriptHash: transcript1Hash,
        },
      },
    },
  ];
  const metadataPath = path.join(recDir, 'meetings.json');
  fs.writeFileSync(metadataPath, JSON.stringify(meetings, null, 2), 'utf8');
  // Backdate mtime past the racy-mtime window so the cache hit path is exercised deterministically.
  const past = new Date(Date.now() - 5000);
  fs.utimesSync(metadataPath, past, past);

  let spawnCount = 0;
  const client = makeRealDirClient(tmpDir, () => {
    spawnCount += 1;
    throw new Error('Fast path must not spawn Python for clean meetings.json');
  });

  const listed1 = await client.listMeetings();
  assert.equal(spawnCount, 0);
  assert.deepEqual(listed1.map((m) => m.id), ['m_newer', 'm_older']);
  assert.equal(listed1[0].tag, 'voice-note');
  assert.equal(listed1[0].transcriptionResult.device, 'mps');
  assert.equal(listed1[0].transcriptionResult.detectedLanguage, 'de');
  assert.match(listed1[0].speakerNamesHash, /^sha256:[a-f0-9]{64}$/);
  assert.equal(listed1[1].tag, null);
  assert.equal(Object.hasOwn(listed1[1], 'transcript'), false);
  assert.equal(Object.hasOwn(listed1[1], 'transcriptionRequest'), false);
  assert.deepEqual(listed1[1].transcriptionResult, {
    schemaVersion: 1,
    engine: 'unknown',
    artifactRevision: null,
  });

  // Mutating returned object/array (including nested ai/transcriptionResult) must not corrupt the in-memory cache (L6).
  listed1[0].title = 'MUTATED_BY_CALLER';
  listed1[0].ai.diarization.speakerNames['Speaker 1'] = 'CORRUPTED';
  listed1[0].ai.summary.status = 'corrupted';
  listed1[0].transcriptionResult.detectedLanguage = 'zz';
  listed1.push({ id: 'bogus' });
  const listed2 = await client.listMeetings();
  assert.equal(spawnCount, 0);
  assert.equal(listed2.length, 2);
  assert.equal(listed2[0].title, 'Newer Sync');
  assert.equal(listed2[0].ai.diarization.speakerNames['Speaker 1'], '  Élodie* --> ');
  assert.equal(listed2[0].ai.summary.status, 'completed');
  assert.equal(listed2[0].transcriptionResult.detectedLanguage, 'de');

  const gotNewer = await client.getMeeting('m_newer');
  assert.equal(spawnCount, 0);
  assert.equal(gotNewer.transcript, transcript1Text);
  assert.equal(gotNewer.summary, '# Summary\n\nKey takeaway.\n');
  assert.equal(gotNewer.summaryStale, false);
  assert.equal(gotNewer.captionsAvailable, true);
  assert.equal(gotNewer.captionsStatus, 'ready');
  assert.equal(gotNewer.captionsCueCount, 1);
  assert.equal(gotNewer.captionsTimingPrecision, 'word');

  // Mutating nested fields on getMeeting() result must not corrupt cache either.
  gotNewer.ai.diarization.speakerNames['Speaker 1'] = 'MUTATED_GET';
  const gotNewerAgain = await client.getMeeting('m_newer');
  assert.equal(gotNewerAgain.ai.diarization.speakerNames['Speaker 1'], '  Élodie* --> ');

  // Verify exact parity with Python meeting_manager when Python+filelock is available.
  const pythonExe = findPythonWithFilelock();
  if (pythonExe) {
    const backendDir = path.resolve(__dirname, '..', '..', 'backend');
    const pyList = spawnSync(pythonExe, ['-m', 'meeting_manager', '--recordings-dir', recDir, 'list'], {
      cwd: backendDir,
      encoding: 'utf8',
    });
    assert.equal(pyList.status, 0, pyList.stderr);
    assert.deepEqual(listed2, JSON.parse(pyList.stdout));

    const pyGet = spawnSync(pythonExe, ['-m', 'meeting_manager', '--recordings-dir', recDir, 'get', 'm_newer'], {
      cwd: backendDir,
      encoding: 'utf8',
    });
    assert.equal(pyGet.status, 0, pyGet.stderr);
    // Only the Python read finds the language of the words. This transcript has too few to tell.
    const { textLanguage, ...pythonMeeting } = JSON.parse(pyGet.stdout);
    assert.deepEqual(gotNewerAgain, pythonMeeting);
    assert.equal(textLanguage, null);
  }

  // Asking for the language of the words skips the fast path, which cannot find it.
  await assert.rejects(client.getMeeting('m_newer', { textLanguage: true }), /Fast path must not spawn Python/);
  assert.equal(spawnCount, 1);
  spawnCount = 0;
  assert.equal(Object.hasOwn(await client.getMeeting('m_newer', { textLanguage: false }), 'textLanguage'), false);
  assert.equal(spawnCount, 0);

  // External edit to meetings.json is detected immediately on next listMeetings.
  meetings[1].title = 'Externally Renamed Sync';
  fs.writeFileSync(metadataPath, JSON.stringify(meetings, null, 2), 'utf8');
  const listedAfterEdit = await client.listMeetings();
  assert.equal(spawnCount, 0);
  assert.equal(listedAfterEdit[0].title, 'Externally Renamed Sync');
});

test('an ID that begins with a dash reaches the real Python as an ID, never as an option', async (t) => {
  const pythonExe = findPythonWithFilelock();
  if (!pythonExe) {
    t.skip('no Python with the packages of the app');
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-mm-dash-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 }));
  const recDir = path.join(tmpDir, 'recordings');
  const library = path.join(recDir, 'meetings.json');
  fs.mkdirSync(recDir);
  const client = makeRealDirClient(tmpDir, (args, options) => spawn(pythonExe, ['-m', ...args], options));
  const handlers = {};
  client.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
  const attemptId = '11111111-1111-4111-8111-111111111111';
  const request = { schemaVersion: 1, attemptId, engine: 'whisper', language: 'en', modelSize: 'small' };
  const candidatePath = path.join(recDir, 'candidate.md');
  const update = (id, updates) => handlers['update-meeting']({}, { meetingId: id, updates });
  const commands = {
    get: (id) => client.getMeeting(id, { textLanguage: true }),
    update: (id) => update(id, { title: '-Standup', tag: 'call' }),
    'update-ai': (id) => client.updateMeetingAiMetadata(id, { summary: null }),
    stage: (id) => client.stageTranscriptionRequest(id, request),
    fail: (id) => client.failTranscriptionAttempt(id, attemptId, '--broken'),
    commit: (id) => client.commitTranscriptionAttempt(id, { attemptId, candidatePath, result: request, replacementStamp: '-stamp' }),
    exclude: (id) => client.excludeIncompleteTranscription(id),
    doubt: (id) => client.saveLanguageDoubt(id, attemptId),
  };
  const outcomeOf = (run) => run.then(() => 'done', (error) => error.message);

  // Nothing is there: each command says so, for an odd ID in the same words as for a usual one.
  fs.writeFileSync(library, '[]');
  for (const [name, run] of Object.entries(commands)) {
    const usual = (await outcomeOf(run('missing'))).replace('missing', 'ID');
    for (const id of ['--clear-tag', '-1', '-x']) {
      assert.equal((await outcomeOf(run(id))).replace(id, 'ID'), usual, `${name} ${id}`);
    }
    if (name !== 'commit') assert.equal(usual, 'Meeting not found: ID', name);
  }

  // Such a recording is there: the command changes this one, and its tag is not cleared by its own name.
  const row = (id) => {
    const file = path.join(recDir, `file${id}.md`);
    fs.writeFileSync(file, 'words');
    return { id, title: id, date: '2026-01-01T10:00:00', transcriptPath: file, tag: 'call', transcriptionStatus: 'completed' };
  };
  fs.writeFileSync(library, JSON.stringify(['--clear-tag', 'usual'].map(row)));
  for (const id of ['--clear-tag', 'usual']) {
    const updated = await update(id, { title: '-Standup' });
    assert.deepEqual([updated.id, updated.title, updated.tag], [id, '-Standup', 'call']);
    assert.equal((await commands.get(id)).title, '-Standup');
    await commands.stage(id);
    assert.equal((await commands.fail(id)).transcriptionError, '--broken');
  }
});

test('listMeetings falls back to Python on corrupt JSON, duplicates, symlinks, and coalesces concurrent spawns', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-mm-fallback-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const recDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recDir, { recursive: true });
  const metadataPath = path.join(recDir, 'meetings.json');

  const spawnedProcs = [];
  const client = makeRealDirClient(tmpDir, (args) => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.args = args;
    spawnedProcs.push(proc);
    return proc;
  });
  // The spawn follows real file reads, which take longer on a busy machine.
  const waitForSpawns = async (count) => {
    const deadline = Date.now() + 10_000;
    while (spawnedProcs.length < count && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  // 1. Corrupt JSON falls back to Python and coalesces concurrent callers into 1 spawn.
  fs.writeFileSync(metadataPath, '{not valid json', 'utf8');
  const p1 = client.listMeetings();
  const p2 = client.listMeetings();
  const p3 = client.listMeetings();
  await waitForSpawns(1);
  assert.equal(spawnedProcs.length, 1, 'concurrent listMeetings should coalesce to 1 Python spawn');
  spawnedProcs[0].stdout.emit('data', Buffer.from('[{"id":"from-py"}]'));
  spawnedProcs[0].emit('close', 0);
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.deepEqual(r1, [{ id: 'from-py' }]);
  assert.deepEqual(r2, [{ id: 'from-py' }]);
  assert.deepEqual(r3, [{ id: 'from-py' }]);
  assert.equal(spawnedProcs.length, 1, 'no coalesced caller may spawn on its own, not even late');
  assert.notEqual(r1[0], r2[0], 'coalesced callers must receive isolated record copies');

  // 2. Duplicate IDs fall back to Python so locked dedup+save runs.
  fs.writeFileSync(metadataPath, JSON.stringify([
    { id: 'dup', title: 'First', date: '2026-01-02' },
    { id: 'dup', title: 'Second', date: '2026-01-01' },
  ]), 'utf8');
  const dupPromise = client.listMeetings();
  await waitForSpawns(2);
  assert.equal(spawnedProcs.length, 2);
  spawnedProcs[1].stdout.emit('data', Buffer.from('[{"id":"dup","title":"First"}]'));
  spawnedProcs[1].emit('close', 0);
  assert.deepEqual(await dupPromise, [{ id: 'dup', title: 'First' }]);
  assert.equal(spawnedProcs.length, 2);

  // 3. In-flight mutation forces listMeetings to serialize via Python.
  fs.writeFileSync(metadataPath, JSON.stringify([{ id: 'm1', title: 'Clean', date: '2026-01-02' }]), 'utf8');
  const handlers = {};
  client.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
  const mutPromise = handlers['update-meeting']({}, { meetingId: 'm1', updates: { title: 'Updated' } });
  await new Promise((r) => setImmediate(r));
  assert.equal(spawnedProcs.length, 3);
  const duringMutList = client.listMeetings();
  assert.equal(spawnedProcs.length, 4, 'listMeetings during in-flight mutation must spawn Python');
  spawnedProcs[2].stdout.emit('data', Buffer.from('{"id":"m1","title":"Updated"}'));
  spawnedProcs[2].emit('close', 0);
  spawnedProcs[3].stdout.emit('data', Buffer.from('[{"id":"m1","title":"Updated"}]'));
  spawnedProcs[3].emit('close', 0);
  await Promise.all([mutPromise, duringMutList]);
  assert.equal(spawnedProcs.length, 4);
});

test('M9: getMeeting Node fast-path discards mixed-version hydration when meetings.json changes mid-read', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-mm-m9-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const recDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recDir, { recursive: true });
  const metadataPath = path.join(recDir, 'meetings.json');
  const transcriptPath = path.join(recDir, 'meeting_race.md');
  const audioPath = path.join(recDir, 'meeting_race.opus');
  fs.writeFileSync(audioPath, 'OggS');
  fs.writeFileSync(transcriptPath, '# Audio Transcript\n\nV1 transcript\n', 'utf8');
  fs.writeFileSync(metadataPath, JSON.stringify([{
    id: 'm_race',
    title: 'V1 Title',
    date: '2026-02-01T10:00:00Z',
    audioPath,
    transcriptPath,
  }]), 'utf8');
  const past = new Date(Date.now() - 5000);
  fs.utimesSync(metadataPath, past, past);

  // Wrap fs.promises.readFile so that while getMeetingFastPath awaits transcript
  // read, meetings.json is concurrently replaced on disk (simulating another writer).
  let raceTriggered = false;
  const racingFs = {
    ...fs,
    promises: {
      ...fs.promises,
      async readFile(target, ...rest) {
        const result = await fs.promises.readFile(target, ...rest);
        if (!raceTriggered && String(target).endsWith('meeting_race.md')) {
          raceTriggered = true;
          fs.writeFileSync(metadataPath, JSON.stringify([{
            id: 'm_race',
            title: 'V2 Title (Consistent From Python)',
            date: '2026-02-01T10:00:00Z',
            audioPath,
            transcriptPath,
          }]), 'utf8');
        }
        return result;
      },
    },
  };

  const spawnedProcs = [];
  const client = createMeetingManagerClient({
    app: { getPath: () => tmpDir },
    path,
    fs: racingFs,
    spawnTrackedPython: (args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.args = args;
      spawnedProcs.push(proc);
      setImmediate(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          id: 'm_race',
          title: 'V2 Title (Consistent From Python)',
          transcript: '# Audio Transcript\n\nV2 consistent transcript\n',
        })));
        proc.emit('close', 0);
      });
      return proc;
    },
    pythonConfig: { backendPath: path.join(tmpDir, 'backend') },
    getBackendModuleArgs: (mod, args) => ['-m', mod, ...args],
    collectPythonProcessOutput(proc) {
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (c) => { stdout += String(c); });
      proc.stderr.on('data', (c) => { stderr += String(c); });
      return { getStdout: () => stdout, getStderr: () => stderr, assertStdoutWithinLimit() {} };
    },
    appendSpawnLogBuffer: (buf, chunk) => buf + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (v) => v,
    getRecordingsDir: () => recDir,
    assertSafeExistingRecordingAudioPath: (v) => v,
    assertSafeExistingTranscriptPath: (v) => v,
    validateAiMetadataPaths: (v) => v,
  });

  const result = await client.getMeeting('m_race');
  assert.equal(raceTriggered, true);
  assert.equal(spawnedProcs.length, 1, 'must fall back to locked Python path on concurrent metadata change');
  assert.equal(result.title, 'V2 Title (Consistent From Python)');
});


test('Qwen request and result fields reach add, stage, and commit commands', async () => {
  const calls = [];
  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' }, path,
    spawnTrackedPython(args) {
      calls.push(args);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      process.nextTick(() => proc.emit('close', 0));
      return proc;
    },
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (name, args) => [name, ...args],
    collectPythonProcessOutput: () => ({ getStdout: () => '{"id":"meeting-1"}', getStderr: () => '', assertStdoutWithinLimit() {} }),
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {}, sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value, validateAiMetadataPaths: (value) => value,
  });
  const record = { engine: 'qwen3-asr', runtimeId: 'runtime', variant: '0.6b', device: 'cuda', contextTerms: 'Ava', token: 'secret' };
  await client.addMeetingToHistory({ audioPath: '/tmp/audio.opus', transcriptionRequest: record });
  await client.stageTranscriptionRequest('meeting-1', record);
  await client.commitTranscriptionAttempt('meeting-1', { attemptId: 'attempt', candidatePath: '/tmp/candidate', result: record });
  for (const args of calls) {
    const flag = args.includes('--request-json') ? '--request-json' : '--result-json';
    const actual = JSON.parse(args[args.indexOf(flag) + 1]);
    assert.deepEqual(actual, {
      engine: 'qwen3-asr', runtimeId: 'runtime', variant: '0.6b', device: 'cuda',
      ...(flag === '--request-json' ? { contextTerms: 'Ava' } : {}),
    });
  }
  assert.equal(calls.length, 3);
});

test('rows without a usable ID and invalid text leave the fast path, so Python can salvage them', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-mm-salvage-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const recDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recDir, { recursive: true });
  let spawns = 0;
  const client = makeRealDirClient(tmpDir, () => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    spawns += 1;
    setImmediate(() => {
      proc.stdout.emit('data', Buffer.from('[{"id":"from-py"}]'));
      proc.emit('close', 0);
    });
    return proc;
  });
  const damaged = [
    '[{"title":"no id"}]', '[{"id":null}]', '[{"id":7}]', '[{"id":"  "}]',
    Buffer.from('[{"id":"a","title":"\xff"}]', 'latin1'),
  ];
  for (const [index, content] of damaged.entries()) {
    fs.writeFileSync(path.join(recDir, 'meetings.json'), content);
    assert.deepEqual(await client.listMeetings(), [{ id: 'from-py' }], String(content));
    assert.equal(spawns, index + 1);
  }
});

test('a commit names the state the user accepted, and a refusal says in plain words that nothing was replaced', async () => {
  const spawned = [];
  let answer = { stdout: '{"id":"meeting-1"}', stderr: '', code: 0 };
  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython(args) {
      spawned.push(args);
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => proc.emit('close', answer.code));
      return proc;
    },
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput: () => ({ getStdout: () => answer.stdout, getStderr: () => answer.stderr, assertStdoutWithinLimit() {} }),
  });
  const attemptId = '11111111-1111-4111-8111-111111111111';
  const commit = (extra) => client.commitTranscriptionAttempt('meeting-1', {
    attemptId, candidatePath: '/tmp/candidate.md', result: { schemaVersion: 1, attemptId, engine: 'parakeet', language: 'en' }, ...extra,
  });

  await commit();
  assert.equal(spawned[0].some((arg) => arg.startsWith('--replacement-stamp')), false);
  await commit({ replacementStamp: 'sha256:accepted' });
  assert.deepEqual(spawned[1].slice(-3), ['--replacement-stamp=sha256:accepted', '--', 'meeting-1']);

  answer = { stdout: '', stderr: 'a warning\r\nTRANSCRIPT_CHANGED_DURING_ATTEMPT\r\n', code: 1 };
  await assert.rejects(commit(), (error) => {
    assert.equal(error.code, 'TRANSCRIPT_CHANGED_DURING_ATTEMPT');
    assert.match(error.message, /nothing was replaced/);
    return true;
  });
  answer = { stdout: '', stderr: 'STALE_TRANSCRIPTION_ATTEMPT', code: 1 };
  await assert.rejects(commit(), { message: 'STALE_TRANSCRIPTION_ATTEMPT' });
});

test('the fast reading of a recording gives no text of a file outside the folder, of a link or of another kind', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-mm-paths-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const recDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recDir);
  const put = (...parts) => {
    const file = path.join(tmpDir, ...parts);
    fs.writeFileSync(file, 'SECRET');
    return file;
  };
  fs.mkdirSync(path.join(tmpDir, 'recordings-other'));
  const files = [
    put('outside.md'), put('recordings-other', 'beside.md'), `${recDir}${path.sep}..${path.sep}outside.md`,
    put('recordings', 'notes.txt'), put('recordings', 'settings.json'),
  ];
  if (process.platform !== 'win32') { // A link to a file needs a special right there.
    for (const target of ['outside.md', path.join('recordings', 'inside.md')]) {
      put(target);
      const link = path.join(recDir, `link${files.length}.md`);
      fs.symlinkSync(path.join(tmpDir, target), link);
      files.push(link);
    }
  }
  const good = put('recordings', 'good.md');
  const rows = [...files, good].map((file, index) => ({
    id: `m${index}`, title: 'A', date: '2026-01-01T10:00:00', transcriptPath: file, ai: { summary: { status: 'completed', markdownPath: file } },
  }));
  fs.writeFileSync(path.join(recDir, 'meetings.json'), JSON.stringify(rows));
  const client = makeRealDirClient(tmpDir, () => { throw new Error('The fast reading must not start Python'); });
  for (const [index, file] of files.entries()) {
    const meeting = await client.getMeeting(`m${index}`);
    assert.deepEqual([meeting.transcript, meeting.summary], ['', ''], file);
  }
  const meeting = await client.getMeeting(`m${files.length}`);
  assert.deepEqual([meeting.transcript, meeting.summary], ['SECRET', 'SECRET']);
});

test('getMeeting caches captions validation by (mtime, size, transcriptHash), supports selective fields, and reuses indexed spoken_language', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-mm-perf-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5 }));
  const recDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recDir);

  const audioPath = path.join(recDir, 'call.opus');
  const transcriptPath = path.join(recDir, 'call.md');
  const summaryPath = path.join(recDir, 'call.summary.md');
  const captionsPath = path.join(recDir, 'call.captions.json');
  const transcriptText = 'Hello world from a long meeting.\n';
  const { hashTranscriptTextLF } = require('../../src/main/transcript-hashes');
  const transcriptHash = hashTranscriptTextLF(transcriptText);

  fs.writeFileSync(audioPath, 'audio');
  fs.writeFileSync(transcriptPath, transcriptText, 'utf8');
  fs.writeFileSync(summaryPath, '# Summary\nGreat call.\n', 'utf8');
  fs.writeFileSync(captionsPath, JSON.stringify({
    schemaVersion: 1,
    engine: 'parakeet',
    timingPrecision: 'word',
    sourceTranscriptHash: transcriptHash,
    cues: [{ startMs: 0, endMs: 1200, text: 'Hello world from a long meeting.' }],
  }), 'utf8');

  // Backdate mtimes outside RACY_MTIME_WINDOW_MS so caches are eligible immediately.
  const past = new Date(Date.now() - 5000);
  for (const file of [transcriptPath, summaryPath, captionsPath]) {
    fs.utimesSync(file, past, past);
  }
  const metadataPath = path.join(recDir, 'meetings.json');
  fs.writeFileSync(metadataPath, JSON.stringify([{
    id: 'm1',
    title: 'Perf Call',
    date: '2026-06-01T10:00:00',
    duration: '1:00',
    durationSeconds: 60,
    language: 'en',
    transcriptionStatus: 'completed',
    audioPath,
    transcriptPath,
    captionsPath,
    ai: {
      summary: { status: 'completed', markdownPath: summaryPath, sourceTranscriptHash: transcriptHash },
      diarization: { status: 'completed', speakerCount: 2 },
    },
  }]), 'utf8');
  fs.utimesSync(metadataPath, past, past);

  const readCounts = { transcript: 0, summary: 0, captions: 0 };
  const pushedEvents = [];
  const pythonCalls = [];
  let nextPythonTextLanguage = null;
  let transientCaptionsError = false;
  const spyFs = {
    ...fs,
    promises: {
      ...fs.promises,
      readFile: async (target, ...rest) => {
        const s = String(target);
        if (s.endsWith('.captions.json')) {
          readCounts.captions += 1;
          if (transientCaptionsError) {
            const err = new Error('EBUSY: resource busy');
            err.code = 'EBUSY';
            throw err;
          }
        } else if (s.endsWith('.summary.md')) {
          readCounts.summary += 1;
        } else if (s.endsWith('.md')) {
          readCounts.transcript += 1;
        }
        return fs.promises.readFile(target, ...rest);
      },
    },
  };

  const client = createMeetingManagerClient({
    app: { getPath: () => tmpDir },
    path,
    fs: spyFs,
    pythonConfig: { backendPath: '/backend' },
    spawnTrackedPython: (args) => {
      pythonCalls.push(args);
      const proc = new EventEmitter();
      const response = {
        id: 'm1',
        title: 'Perf Call',
        date: '2026-04-01T10:00:00',
        duration: '01:00',
        durationSeconds: 60,
        language: 'en',
        transcriptionStatus: 'completed',
        audioPath,
        transcriptPath,
        captionsPath,
        transcript: transcriptText,
        summary: '# Summary\n\nDone.\n',
        summaryStale: false,
        captionsAvailable: true,
        captionsStatus: 'ready',
        textLanguage: nextPythonTextLanguage,
      };
      setImmediate(() => {
        proc.stdoutData = JSON.stringify(response);
        proc.emit('close', 0);
      });
      return proc;
    },
    getBackendModuleArgs: (mod, args) => [mod, ...args],
    collectPythonProcessOutput: (proc) => ({
      assertStdoutWithinLimit: () => {},
      getStdout: () => proc.stdoutData || '{}',
      getStderr: () => '',
    }),
    assertTrustedRendererSender: () => {},
    sanitizeTranscriptionError: (m) => m,
    getRecordingsDir: () => recDir,
    assertSafeExistingRecordingAudioPath: (p) => p,
    assertSafeExistingTranscriptPath: (p) => p,
    validateAiMetadataPaths: (u) => u,
    sendToRenderer: (channel, payload) => pushedEvents.push({ channel, payload }),
  });

  // 1. First full getMeeting reads and validates captions once (no Python spawn).
  const first = await client.getMeeting('m1');
  assert.equal(first.captionsAvailable, true);
  assert.equal(first.captionsStatus, 'ready');
  assert.equal(readCounts.captions, 1);
  assert.equal(pythonCalls.length, 0);

  // 2. Second full getMeeting hits captions validation cache (0 extra captions reads).
  const second = await client.getMeeting('m1');
  assert.equal(second.captionsAvailable, true);
  assert.equal(second.captionsCueCount, 1);
  assert.equal(readCounts.captions, 1);

  // 3. M9: Transient readFile I/O failure is NOT cached as permanently invalid.
  fs.writeFileSync(transcriptPath, 'Edited transcript text.\n', 'utf8');
  fs.utimesSync(transcriptPath, past, past);
  transientCaptionsError = true;
  const transientResult = await client.getMeeting('m1');
  assert.equal(transientResult.captionsAvailable, false);
  assert.equal(transientResult.captionsStatus, 'invalid');
  assert.equal(readCounts.captions, 2);
  transientCaptionsError = false;
  const afterTranscriptEdit = await client.getMeeting('m1');
  assert.equal(afterTranscriptEdit.captionsAvailable, false);
  assert.equal(afterTranscriptEdit.captionsStatus, 'stale');
  assert.equal(readCounts.captions, 3);

  // Restore original transcript for selective/language checks.
  fs.writeFileSync(transcriptPath, transcriptText, 'utf8');
  fs.utimesSync(transcriptPath, past, past);

  // 4. M2 + M3: Cold textLanguage: true falls back to Python with selective --no-* flags,
  // caches the exact nullable result (including null!), and projects omitted fields.
  readCounts.summary = 0;
  readCounts.captions = 0;
  nextPythonTextLanguage = null;
  const langCold = await client.getMeeting('m1', {
    textLanguage: true,
    includeSummary: false,
    includeCaptions: false,
  });
  assert.equal(pythonCalls.length, 1);
  assert.equal(pythonCalls[0].includes('--no-summary'), true);
  assert.equal(pythonCalls[0].includes('--no-captions'), true);
  assert.equal(pythonCalls[0].includes('--no-transcript'), false);
  assert.equal(pythonCalls[0].includes('--no-text-language'), false);
  assert.equal(langCold.textLanguage, null);
  assert.equal(langCold.transcript, transcriptText);
  assert.equal(Object.hasOwn(langCold, 'summary'), false);
  assert.equal(Object.hasOwn(langCold, 'captionsStatus'), false);
  assert.equal(readCounts.summary, 0);
  assert.equal(readCounts.captions, 0);

  // 5. Second textLanguage: true for the same unchanged transcript hits the exact cache (0 Python spawns).
  const langWarm = await client.getMeeting('m1', {
    textLanguage: true,
    includeTranscript: false,
    includeSummary: false,
    includeCaptions: false,
  });
  assert.equal(pythonCalls.length, 1, 'cached nullable textLanguage avoids second Python spawn');
  assert.equal(langWarm.textLanguage, null);
  assert.equal(Object.hasOwn(langWarm, 'transcript'), false);
  assert.equal(Object.hasOwn(langWarm, 'summary'), false);
  assert.equal(Object.hasOwn(langWarm, 'captionsStatus'), false);

  // 6. Lightweight listMeetings({ fields: 'header' }) and single-record getMeetingMeta(id).
  const headers = await client.listMeetings({ fields: 'header' });
  assert.equal(headers.length, 1);
  assert.equal(headers[0].id, 'm1');
  assert.equal(headers[0].hasSummary, true);
  assert.equal(headers[0].hasSpeakers, true);
  assert.equal(Object.hasOwn(headers[0], 'ai'), false);

  readCounts.transcript = 0;
  readCounts.summary = 0;
  readCounts.captions = 0;
  const meta = await client.getMeetingMeta('m1');
  assert.equal(meta.id, 'm1');
  assert.equal(meta.title, 'Perf Call');
  assert.equal(readCounts.transcript, 0);
  assert.equal(readCounts.summary, 0);
  assert.equal(readCounts.captions, 0);
  assert.equal(await client.getMeetingMeta('does-not-exist'), null);

  // 7. Low-2: stageTranscriptionRequest emits meetings-changed delta event.
  pushedEvents.length = 0;
  await client.stageTranscriptionRequest('m1', {
    schemaVersion: 1,
    attemptId: 'att-1',
    engine: 'parakeet',
    modelId: 'parakeet-tdt-0.6b-v3',
    language: 'auto',
  });
  assert.deepEqual(pushedEvents, [
    { channel: 'meetings-changed', payload: { action: 'updated', meetingId: 'm1' } },
  ]);
});
