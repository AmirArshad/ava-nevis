'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const realFs = require('node:fs');
const { EventEmitter } = require('node:events');

const { createTranscriptionService } = require('../../src/main/transcription-service');
const { createAudioImportService } = require('../../src/main/audio-import-service');
const { describeImportFailure } = require('../../src/renderer/audio-import-helpers');
const { createAsyncActionQueue } = require('../../src/main/ai-compute-queue');
const { runDiarizationOnlyProcess } = require('../../src/main-process/transcription-runtime-helpers');
const { createMeetingManagerClient } = require('../../src/main/meeting-manager-client');
const {
  QUEUE_JOB_STATUSES,
} = require('../../src/main-process/transcription-queue-helpers');
const {
  runWallClockComputeAction,
  getActiveWallClockComputeJobs,
} = require('../../src/main-process/compute-timeout-helpers');

function createParkableComputeQueue() {
  const pending = [];
  return {
    enqueue(action) {
      return new Promise((resolve, reject) => {
        pending.push({ action, resolve, reject });
      });
    },
    async runNext() {
      const item = pending.shift();
      if (!item) {
        return null;
      }
      try {
        const result = await item.action();
        item.resolve(result);
        return result;
      } catch (error) {
        item.reject(error);
        throw error;
      }
    },
    rejectAll(error = new Error('test queue rejected')) {
      while (pending.length > 0) {
        const item = pending.shift();
        item.reject(error);
      }
    },
    async flush() {
      while (pending.length > 0) {
        try {
          await this.runNext();
        } catch (_error) {
          // Expected when cancelled/deleted.
        }
      }
    },
    get pendingCount() {
      return pending.length;
    },
  };
}

function createMinimalFs() {
  return {
    promises: {
      readFile: async () => '',
      writeFile: async () => {},
      rename: async () => {},
      rm: async () => {},
      mkdtemp: async (prefix) => `${prefix}test`,
    },
    existsSync: () => true,
  };
}

// A stored Whisper-era request (Whisper was removed in H-3). Tests use it to
// prove old records stay readable and are never run again.
function legacyWhisperRequest({ language = 'en', modelSize = 'small' } = {}) {
  return {
    schemaVersion: 1,
    attemptId: require('node:crypto').randomUUID(),
    engine: 'whisper',
    language,
    modelSize,
    artifactRevision: null,
  };
}

// A Parakeet v3 request resolved for this host (Whisper left in H-3, so every
// queued job carries one).
function hostParakeetRequest() {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const resolved = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en' }, {
    platform: process.platform, arch: process.arch, osRelease: os.release(),
  });
  assert.equal(resolved.ok, true, resolved.message);
  return resolved.request;
}

// Parakeet v3 job seams that write the candidate transcript the way the
// child does, so the real commit/caption path runs.
function parakeetChildSeams(request, { writeCandidate, result = {} } = {}) {
  const device = request.adapterId.includes('metal') ? 'metal' : 'cpu';
  return {
    getGuidedDiarizationStatusForJob: async () => null,
    getParakeetStatusForJob: () => ({ status: 'ready', artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId }),
    probeParakeetRuntime: async () => ({ deviceAvailable: true, device }),
    runParakeetProcessForJob: async ({ candidatePath }) => {
      await writeCandidate(candidatePath);
      return {
        text: 'new transcript', segments: [{ start: 0, end: 1, text: 'new transcript' }],
        duration: 1, engine: 'parakeet', device, computeType: device === 'cpu' ? 'int8' : 'float32',
        language: 'en', modelId: request.modelId, boundaryPolicy: request.boundaryPolicy,
        adapterId: request.adapterId, artifactRevision: request.artifactRevision,
        runtimeLockId: request.runtimeLockId, output_file: candidatePath,
        ...result,
      };
    },
  };
}

function createServiceHarness(overrides = {}) {
  const computeQueue = createParkableComputeQueue();
  let terminateCalls = 0;
  const terminatedMeetingIds = [];
  const activeWallClockJobs = [];
  const service = createTranscriptionService({
    app: { getPath: () => '/tmp/avanevis-test', isPackaged: false },
    path,
    fs: createMinimalFs(),
    os,
    pythonConfig: { backendPath: '/tmp/backend', pythonPath: 'python' },
    spawnTrackedPython: () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      // Auto-settle so teardown rejects do not hang on meeting_manager children.
      queueMicrotask(() => {
        proc.stdout.emit('data', Buffer.from('{"id":"meeting","success":true}'));
        proc.emit('close', 0);
      });
      return proc;
    },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    enqueueAiComputeAction: (action) => computeQueue.enqueue(action),
    getCachedCudaStatus: () => ({ available: false }),
    buildCudaRuntimeEnv: (env) => env || {},
    getAiAddonRuntimeOptions: () => ({}),
    collectPythonProcessOutput: (python) => {
      let stdout = '';
      if (python && python.stdout && typeof python.stdout.on === 'function') {
        python.stdout.on('data', (data) => { stdout += String(data); });
      }
      return {
        getStdout: () => stdout,
        getStderr: () => '',
        assertStdoutWithinLimit() {},
      };
    },
    sendToRenderer() {},
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    appendSpawnJsonStdout: (buffer) => buffer,
    assertTrustedRendererSender() {},
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingSegmentsPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    terminateProcessBestEffort: async () => {},
    summarizeDiarizationError: (value) => value,
    sanitizeTranscriptionError: (value) => value,
    buildTranscriptionPlaceholderMarkdown: () => '# pending\n',
    listMeetings: async () => [],
    isQuitCommitted: () => false,
    getActiveWallClockComputeJobs: () => activeWallClockJobs,
    waitForGpuRuntimeIdle: async () => {},
    hasInFlightGpuRuntimeAction: () => false,
    ...overrides,
  });

  function addActiveWallClockJob(label = 'Transcription', meetingId = null) {
    activeWallClockJobs.push({
      label,
      meetingId,
      terminate: async () => {
        terminateCalls += 1;
        terminatedMeetingIds.push(meetingId);
      },
    });
  }

  return {
    service,
    computeQueue,
    addActiveWallClockJob,
    getTerminateCalls: () => terminateCalls,
    getTerminatedMeetingIds: () => terminatedMeetingIds.slice(),
    getQueueState: () => service.getTranscriptionQueueStatePayload(),
  };
}

test('Parakeet import checks readiness using the current service target', async () => {
  let status = 'ready';
  let target;
  const harness = createServiceHarness({
    getParakeetStatusForImport: async (options) => {
      target = options;
      return { status };
    },
  });
  const options = { transcriptionSelection: { engine: 'parakeet', language: 'en' } };
  const request = await harness.service.validateImportSelection(options);
  assert.equal(request.engine, 'parakeet');
  assert.equal(target.userDataDir, '/tmp/avanevis-test');
  assert.equal(target.platform, process.platform);
  assert.equal(target.arch, process.arch);
  status = 'repair-required';
  await assert.rejects(harness.service.validateImportSelection(options), { code: 'IMPORT_SETUP_REQUIRED' });
});

test('an import that is refused after the dialog says why in the words of the engine check', async () => {
  for (const [device, sentence] of [
    ['cuda', 'Parakeet v3 is not ready on the NVIDIA graphics card. Check it in Settings > Transcription, or choose CPU (int8) there.'],
    ['cpu', 'Set up Parakeet v3 in Settings > Transcription first.'],
  ]) {
    const harness = createServiceHarness({ getParakeetStatusForImport: async () => ({ status: 'repair-required', device }) });
    const imports = createAudioImportService({
      dialog: { showOpenDialog: async () => ({ filePaths: ['/tmp/clip.wav'] }) }, getMainWindow: () => null,
      validateImportSelection: harness.service.validateImportSelection, sendToRenderer: () => {}, isQuitCommitted: () => false,
    });
    await imports.select();
    const reply = await imports.start({ transcriptionSelection: { engine: 'parakeet', language: 'en' } });
    assert.deepEqual(reply, { success: false, code: 'IMPORT_SETUP_REQUIRED', error: sentence });
    assert.equal(describeImportFailure(reply, 'audio').sentence, sentence);
  }
});

test('diarization process errors settle on close before the caller can start fallback', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  let settled = false;
  const action = runDiarizationOnlyProcess({
    spawnProcess: () => child,
    args: [],
  }).then(
    () => { settled = true; },
    () => { settled = true; },
  );

  child.emit('error', new Error('spawn failed'));
  await Promise.resolve();
  assert.equal(settled, false);
  child.emit('close', -1);
  await action;
  assert.equal(settled, true);
});

test('resumePendingTranscriptions skips discovery and admission after quit commits', async () => {
  let listCalls = 0;
  const harness = createServiceHarness({
    isQuitCommitted: () => true,
    listMeetings: async () => {
      listCalls += 1;
      return [{ id: 'pending', transcriptionStatus: 'pending' }];
    },
  });

  const result = await harness.service.resumePendingTranscriptions({ reason: 'post-scan' });
  assert.equal(result.quitSkipped, true);
  assert.equal(result.enqueuedCount, 0);
  assert.equal(listCalls, 0);
  assert.equal(harness.computeQueue.pendingCount, 0);
});

test('deleting queued B does not hang behind parked FIFO work and does not terminate A', async () => {
  const harness = createServiceHarness();
  harness.addActiveWallClockJob('Transcription', 'meeting_a');

  const jobA = harness.service.admitMeetingTranscriptionJob({
    meetingId: 'meeting_a',
    request: hostParakeetRequest(),
  });
  const jobB = harness.service.admitMeetingTranscriptionJob({
    meetingId: 'meeting_b',
    request: hostParakeetRequest(),
  });
  assert.equal(harness.computeQueue.pendingCount, 2);

  const started = Date.now();
  const result = await harness.service.cancelJobForDelete('meeting_b');
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `queued delete must not await FIFO head (elapsed=${elapsed}ms)`);
  assert.equal(result.tombstoned, true);
  assert.equal(result.deferredSettlement, true);
  assert.equal(harness.getTerminateCalls(), 0);

  assert.throws(
    () => harness.service.admitMeetingTranscriptionJob({
      meetingId: 'meeting_b',
      request: hostParakeetRequest(),
    }),
    (error) => error && error.code === 'TRANSCRIPTION_DELETED',
  );

  harness.computeQueue.rejectAll(new Error('test teardown'));
  await Promise.allSettled([jobA, jobB]);
  // Keep tombstone for process lifetime of this harness; next tests use fresh services.
});

test('cancelJobForDelete tombstones unconditionally and blocks admission until cleared', async () => {
  const harness = createServiceHarness();
  const { service, computeQueue } = harness;

  const result = await service.cancelJobForDelete('meeting_missing');
  assert.equal(result.tombstoned, true);
  assert.equal(typeof result.generation, 'number');

  assert.throws(
    () => service.admitMeetingTranscriptionJob({
      meetingId: 'meeting_missing',
      request: hostParakeetRequest(),
    }),
    (error) => error && error.code === 'TRANSCRIPTION_DELETED',
  );

  await service.clearMeetingDeleteGuard('meeting_missing', result.generation);
  const promise = service.admitMeetingTranscriptionJob({
    meetingId: 'meeting_missing',
    request: hostParakeetRequest(),
  });
  const secondDelete = await service.cancelJobForDelete('meeting_missing');
  computeQueue.rejectAll(new Error('test teardown'));
  await promise.catch(() => {});
  await service.clearMeetingDeleteGuard('meeting_missing', secondDelete.generation);
});

test('admitMeetingTranscriptionJob rejects duplicate in-flight without overwriting the queue row', async () => {
  const harness = createServiceHarness();
  const { service, getQueueState, computeQueue } = harness;

  const first = service.admitMeetingTranscriptionJob({
    meetingId: 'meeting_dup',
    request: hostParakeetRequest(),
    title: 'First',
  });
  assert.equal(getQueueState().jobs[0].title, 'First');

  assert.throws(
    () => service.admitMeetingTranscriptionJob({
      meetingId: 'meeting_dup',
      request: hostParakeetRequest(),
      title: 'Second',
    }),
    (error) => error && error.code === 'TRANSCRIPTION_ALREADY_IN_FLIGHT',
  );
  assert.equal(getQueueState().jobs[0].title, 'First');

  const deleted = await service.cancelJobForDelete('meeting_dup');
  computeQueue.rejectAll(new Error('test teardown'));
  await first.catch(() => {});
  await service.clearMeetingDeleteGuard('meeting_dup', deleted.generation);
});

test('cancel queued B persists durable failed and quit/head neither spawns nor overwrites it', async () => {
  const statusUpdates = [];
  const spawnCommands = [];
  let quitCommitted = false;
  let transcriptionWallClocks = 0;

  const harness = createServiceHarness({
    isQuitCommitted: () => quitCommitted,
    spawnTrackedPython: (args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      const argList = Array.isArray(args) ? args.map(String) : [];
      spawnCommands.push(argList);
      if (argList.includes('update-transcription')) {
        const statusIdx = argList.indexOf('--status');
        statusUpdates.push({
          meetingId: argList[argList.indexOf('--') + 1],
          status: statusIdx >= 0 ? argList[statusIdx + 1] : null,
        });
      }
      queueMicrotask(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          id: 'meeting_b',
          transcriptionStatus: statusUpdates.length
            ? statusUpdates[statusUpdates.length - 1].status
            : 'failed',
          transcriptionError: 'Cancelled by user',
        })));
        proc.emit('close', 0);
      });
      return proc;
    },
    collectPythonProcessOutput: (python) => {
      let stdout = '';
      if (python && python.stdout && typeof python.stdout.on === 'function') {
        python.stdout.on('data', (data) => { stdout += String(data); });
      }
      return {
        getStdout: () => stdout,
        getStderr: () => '',
        assertStdoutWithinLimit() {},
      };
    },
    runWallClockComputeAction: async ({ label, action }) => {
      const labelText = String(label || '');
      if (/^Transcription(\b|$)/i.test(labelText)
        || /^Transcription retry(\b|$)/i.test(labelText)
        || /^Speaker-guided transcription(\b|$)/i.test(labelText)) {
        transcriptionWallClocks += 1;
      }
      return action((proc) => proc);
    },
  });

  const handlers = {};
  harness.service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });

  const jobB = harness.service.admitMeetingTranscriptionJob({
    meetingId: 'meeting_b',
    request: hostParakeetRequest(),
  });
  assert.equal(harness.getQueueState().jobs[0].status, QUEUE_JOB_STATUSES.queued);

  const result = await handlers['cancel-pending-transcription']({}, { meetingId: 'meeting_b' });
  assert.equal(result.success, true);
  assert.equal(result.cancelled, true);
  assert.equal(
    result.deferredSettlement,
    false,
    'queued cancel must clear inFlight so Retry can re-admit immediately',
  );
  assert.ok(
    statusUpdates.some((entry) => entry.meetingId === 'meeting_b' && entry.status === 'failed'),
    'queued cancel must persist durable failed before quit can leave pending',
  );
  assert.equal(
    harness.getQueueState().jobs.find((job) => job.meetingId === 'meeting_b').status,
    QUEUE_JOB_STATUSES.failed,
  );

  const statusesAfterCancel = statusUpdates.map((entry) => entry.status);
  const spawnsAfterCancel = spawnCommands.length;
  const wallClocksAfterCancel = transcriptionWallClocks;

  // Simulate quit immediately after cancel, then let B's parked FIFO closure run.
  quitCommitted = true;
  await harness.computeQueue.flush();
  await jobB.catch((error) => {
    assert.ok(
      error && (error.code === 'TRANSCRIPTION_QUIT_SKIPPED' || error.code === 'TRANSCRIPTION_CANCELLED'),
      `expected quit/cancel skip, got ${(error && error.code) || error}`,
    );
  });

  assert.equal(
    transcriptionWallClocks,
    wallClocksAfterCancel,
    'quit/head must not start a transcription wall-clock job for canceled B',
  );
  assert.equal(
    spawnCommands.filter((args) => args.some((arg) => /whisper|transcrib/i.test(String(arg)))).length,
    0,
    'quit/head must not spawn a transcription process for canceled B',
  );
  assert.deepEqual(
    statusUpdates.map((entry) => entry.status).slice(statusesAfterCancel.length),
    [],
    'quit/head must not overwrite durable failed with pending/completed',
  );
  assert.equal(
    statusUpdates.every((entry) => entry.status === 'failed'),
    true,
  );
  assert.equal(
    harness.getQueueState().jobs.some(
      (job) => job.meetingId === 'meeting_b' && job.status === QUEUE_JOB_STATUSES.ready,
    ),
    false,
  );
  assert.equal(spawnsAfterCancel, spawnCommands.length);
});

test('stale delete clear after recycle cannot drop a newer tombstone', async () => {
  const harness = createServiceHarness();
  const first = await harness.service.cancelJobForDelete('meeting_recycle');
  await harness.service.clearMeetingDeleteGuard('meeting_recycle', first.generation);

  const second = await harness.service.cancelJobForDelete('meeting_recycle');
  assert.ok(second.generation > first.generation);

  const stale = await harness.service.clearMeetingDeleteGuard('meeting_recycle', first.generation);
  assert.equal(stale.cleared, false);
  assert.equal(stale.stale, true);

  assert.throws(
    () => harness.service.admitMeetingTranscriptionJob({
      meetingId: 'meeting_recycle',
      request: hostParakeetRequest(),
    }),
    (error) => error && error.code === 'TRANSCRIPTION_DELETED',
  );

  const cleared = await harness.service.clearMeetingDeleteGuard('meeting_recycle', second.generation);
  assert.equal(cleared.cleared, true);
});

test('delete during final AI metadata persistence does not mark Ready', async () => {
  let releaseMetadata;
  const metadataGate = new Promise((resolve) => {
    releaseMetadata = resolve;
  });
  let metadataStarted = false;
  const request = hostParakeetRequest();
  const device = request.adapterId.includes('metal') ? 'metal' : 'cpu';
  const meeting = {
    id: 'meeting_sidecar',
    audioPath: '/tmp/avanevis-test/recordings/meeting_sidecar.opus',
    transcriptPath: '/tmp/avanevis-test/recordings/meeting_sidecar.md',
    duration: 12,
    title: 'Sidecar',
    transcriptionRequest: { ...request },
  };

  const harness = createServiceHarness({
    enqueueAiComputeAction: (action) => action(),
    // A speaker-ID admission failure makes the job persist diarization
    // metadata after the transcript commit; pause that write.
    getGuidedDiarizationStatusForJob: async () => ({ engine: 'speakrs', error: 'Speakrs pack missing.' }),
    updateMeetingAiMetadata: async () => {
      metadataStarted = true;
      await metadataGate;
      return { ...meeting, ai: { diarization: null } };
    },
    getParakeetStatusForJob: () => ({ status: 'ready', artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId }),
    probeParakeetRuntime: async () => ({ deviceAvailable: true, device }),
    runParakeetProcessForJob: async ({ candidatePath }) => ({
      text: 'hello', segments: [], duration: 12, engine: 'parakeet', device, computeType: 'int8',
      language: 'en', modelId: request.modelId, boundaryPolicy: request.boundaryPolicy,
      adapterId: request.adapterId, artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId, output_file: candidatePath,
    }),
    commitTranscriptionAttempt: async () => ({ ...meeting, transcriptionStatus: 'completed' }),
    fs: {
      ...createMinimalFs(),
      promises: {
        ...createMinimalFs().promises,
        readFile: async () => '# Meeting Transcription\n\n## Transcript\n\nhello',
      },
    },
    runWallClockComputeAction: async ({ label, action }) => {
      if (String(label).startsWith('Meeting lookup')) {
        return meeting;
      }
      return action((proc) => proc, { signal: undefined });
    },
  });

  const jobPromise = harness.service.admitMeetingTranscriptionJob({
    meetingId: meeting.id,
    request,
  });

  // Wait until sidecar metadata persistence is paused.
  for (let i = 0; i < 50 && !metadataStarted; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(metadataStarted, true, 'expected updateMeetingAiMetadata to start');

  const deletePromise = harness.service.cancelJobForDelete(meeting.id);
  // Active delete awaits settlement — release the paused metadata write so it can observe the tombstone.
  releaseMetadata();
  const deleted = await deletePromise;

  await assert.rejects(jobPromise, (error) => error && error.code === 'TRANSCRIPTION_DELETED');
  const readyRows = harness.getQueueState().jobs.filter(
    (job) => job.meetingId === meeting.id && job.status === QUEUE_JOB_STATUSES.ready,
  );
  assert.equal(readyRows.length, 0);
  await harness.service.clearMeetingDeleteGuard(meeting.id, deleted.generation);
});

test('terminateActiveTranscriptionComputeJobs only kills wall-clock jobs for the target meeting', async () => {
  const terminateLog = [];
  const jobs = [
    {
      label: 'Transcription',
      meetingId: 'meeting_a',
      terminate: async () => { terminateLog.push('meeting_a'); },
    },
    {
      label: 'Meeting lookup',
      meetingId: 'meeting_b',
      terminate: async () => { terminateLog.push('meeting_b'); },
    },
  ];

  let releaseLookup;
  const lookupGate = new Promise((resolve) => { releaseLookup = resolve; });

  const harness = createServiceHarness({
    enqueueAiComputeAction: async (action) => action(),
    getActiveWallClockComputeJobs: () => jobs,
    runWallClockComputeAction: async ({ label, meetingId }) => {
      if (String(label).startsWith('Meeting lookup') && meetingId === 'meeting_a') {
        // Become active, then wait so delete can observe activeMeetingId.
        await lookupGate;
        return {
          id: 'meeting_a',
          audioPath: '/tmp/avanevis-test/recordings/a.opus',
          transcriptPath: '/tmp/avanevis-test/recordings/a.md',
        };
      }
      return {
        duration: 1,
        segments: [],
        output_file: '/tmp/avanevis-test/recordings/a.md',
        device: 'cpu',
      };
    },
  });

  const jobPromise = harness.service.admitMeetingTranscriptionJob({
    meetingId: 'meeting_a',
    request: hostParakeetRequest(),
  });

  for (let i = 0; i < 40; i += 1) {
    if (harness.getQueueState().activeMeetingId === 'meeting_a') {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(harness.getQueueState().activeMeetingId, 'meeting_a');

  const deletePromise = harness.service.cancelJobForDelete('meeting_a');
  // Allow terminate to run; settlement still waits on the paused lookup.
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(terminateLog, ['meeting_a']);
  releaseLookup();
  const deleted = await deletePromise;
  await jobPromise.catch(() => {});
  await harness.service.clearMeetingDeleteGuard('meeting_a', deleted.generation);
});

test('stale clearMeetingDeleteGuard cannot drop a newer delete reservation', async () => {
  const harness = createServiceHarness();
  const first = await harness.service.cancelJobForDelete('meeting_race');
  const second = await harness.service.cancelJobForDelete('meeting_race');
  assert.notEqual(first.generation, second.generation);

  const stale = await harness.service.clearMeetingDeleteGuard('meeting_race', first.generation);
  assert.equal(stale.cleared, false);
  assert.equal(stale.stale, true);

  // Still blocked for admission.
  assert.throws(
    () => harness.service.admitMeetingTranscriptionJob({
      meetingId: 'meeting_race',
      request: hostParakeetRequest(),
    }),
    (error) => error && error.code === 'TRANSCRIPTION_DELETED',
  );

  const cleared = await harness.service.clearMeetingDeleteGuard('meeting_race', second.generation);
  assert.equal(cleared.cleared, true);
});

test('runWallClockComputeAction records meetingId for scoped terminate', async () => {
  const actionPromise = runWallClockComputeAction({
    timeoutMs: 1000,
    label: 'Meeting lookup',
    meetingId: 'meeting_attr',
    terminateProcess: async () => {},
    action: async () => {
      const active = getActiveWallClockComputeJobs();
      assert.equal(active.length, 1);
      assert.equal(active[0].meetingId, 'meeting_attr');
      return { ok: true };
    },
  });
  assert.deepEqual(await actionPromise, { ok: true });
});

test('delete-meeting clears tombstone in finally after beforeDeleteMeeting', async () => {
  let beforeCalls = 0;
  let afterCalls = 0;
  let afterPrep = null;
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();

  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython: () => proc,
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput: () => ({
      getStdout: () => '',
      getStderr: () => '',
      assertStdoutWithinLimit() {},
    }),
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
    beforeDeleteMeeting: async () => {
      beforeCalls += 1;
      return { tombstoned: true, generation: 7 };
    },
    afterDeleteMeeting: async (_id, prep) => {
      afterCalls += 1;
      afterPrep = prep;
    },
  });
  const handlers = {};
  client.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });

  const deletePromise = handlers['delete-meeting']({}, 'meeting_z');
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(beforeCalls, 1);
  assert.equal(afterCalls, 0);
  proc.emit('close', 0);
  await deletePromise;
  assert.equal(afterCalls, 1);
  assert.equal(afterPrep && afterPrep.generation, 7);
});

test('delete-meeting still clears tombstone when meeting_manager delete fails', async () => {
  let afterCalls = 0;
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();

  const client = createMeetingManagerClient({
    app: { getPath: () => '/tmp/avanevis-test' },
    path,
    spawnTrackedPython: () => proc,
    pythonConfig: { backendPath: '/tmp/backend' },
    getBackendModuleArgs: (moduleName, args) => [moduleName, ...args],
    collectPythonProcessOutput: () => ({
      getStdout: () => '',
      getStderr: () => '',
      assertStdoutWithinLimit() {},
    }),
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    sanitizeTranscriptionError: (value) => value,
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    validateAiMetadataPaths: (value) => value,
    beforeDeleteMeeting: async () => ({ generation: 1 }),
    afterDeleteMeeting: async () => {
      afterCalls += 1;
    },
  });
  const handlers = {};
  client.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });

  const deletePromise = handlers['delete-meeting']({}, 'meeting_fail');
  await new Promise((resolve) => { setImmediate(resolve); });
  proc.stderr.emit('data', Buffer.from('boom'));
  proc.emit('close', 1);
  await assert.rejects(deletePromise, /Failed to delete meeting/);
  assert.equal(afterCalls, 1);
});

function createCountingFs(counts) {
  return {
    promises: {
      readFile: async () => '',
      writeFile: async () => { counts.writes += 1; },
      rename: async () => {},
      rm: async () => {},
      mkdtemp: async (prefix) => `${prefix}test`,
    },
    existsSync: () => true,
  };
}

function registerHandlers(harness) {
  const handlers = {};
  harness.service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
  return handlers;
}

test('standalone Parakeet validation waits for the transcription resource slot', async () => {
  const resourceQueue = createAsyncActionQueue();
  let transcriptionActive = false;
  let releaseTranscription;
  let markTranscriptionStarted;
  const transcriptionStarted = new Promise((resolve) => { markTranscriptionStarted = resolve; });
  const transcriptionHold = new Promise((resolve) => { releaseTranscription = resolve; });
  const activeTranscription = resourceQueue.enqueue(async () => {
    transcriptionActive = true;
    markTranscriptionStarted();
    await transcriptionHold;
    transcriptionActive = false;
  });
  await transcriptionStarted;

  let validationCalls = 0;
  const harness = createServiceHarness({
    enqueueGpuResourceAction: resourceQueue.enqueue,
    validateParakeetImplementation: async () => {
      assert.equal(transcriptionActive, false, 'the Parakeet probe must wait for transcription');
      validationCalls += 1;
      return { ok: true, engine: 'parakeet', status: 'ready' };
    },
  });
  const handlers = registerHandlers(harness);
  const validation = handlers['validate-transcription-engine']({}, { engine: 'parakeet' });
  let validationSettledWhileTranscribing = false;
  validation.then(() => { validationSettledWhileTranscribing = true; });
  await new Promise((resolve) => setTimeout(resolve, 15));
  const callsWhileTranscribing = validationCalls;
  const settledWhileTranscribing = validationSettledWhileTranscribing;

  releaseTranscription();
  await activeTranscription;
  const result = await validation;

  assert.equal(callsWhileTranscribing, 0);
  assert.equal(settledWhileTranscribing, false);
  assert.equal(validationCalls, 1);
  assert.equal(result.status, 'ready');
});

test('Parakeet repair admission holds promotion until an active transcription releases the resource slot', async () => {
  const resourceQueue = createAsyncActionQueue();
  let transcriptionActive = false;
  let releaseTranscription;
  let markTranscriptionStarted;
  const transcriptionStarted = new Promise((resolve) => { markTranscriptionStarted = resolve; });
  const transcriptionHold = new Promise((resolve) => { releaseTranscription = resolve; });
  const activeTranscription = resourceQueue.enqueue(async () => {
    transcriptionActive = true;
    markTranscriptionStarted();
    await transcriptionHold;
    transcriptionActive = false;
  });
  await transcriptionStarted;

  let staged = false;
  let promoted = false;
  const harness = createServiceHarness({
    enqueueGpuResourceAction: resourceQueue.enqueue,
    setupParakeetImplementation: async ({ runValidationAndPromotion }) => {
      staged = true;
      return runValidationAndPromotion({
        action: async () => {
          assert.equal(transcriptionActive, false, 'staged GPU validation must wait for transcription');
          promoted = true;
          return { ok: true, engine: 'parakeet', status: 'ready' };
        },
      });
    },
  });
  const handlers = registerHandlers(harness);
  const setup = handlers['setup-transcription-engine']({}, {
    engine: 'parakeet', operation: 'repair',
  });
  let setupSettledWhileTranscribing = false;
  setup.then(() => { setupSettledWhileTranscribing = true; });
  await new Promise((resolve) => setTimeout(resolve, 15));
  const promotedWhileTranscribing = promoted;
  const settledWhileTranscribing = setupSettledWhileTranscribing;

  releaseTranscription();
  await activeTranscription;
  const result = await setup;

  assert.equal(staged, true);
  assert.equal(promotedWhileTranscribing, false);
  assert.equal(settledWhileTranscribing, false);
  assert.equal(promoted, true);
  assert.equal(result.status, 'ready');
});

test('a second Parakeet setup or check is refused as busy and leaves the running setup alone', async () => {
  const events = [];
  const setupCalls = [];
  let releaseSetup;
  let validationCalls = 0;
  const harness = createServiceHarness({
    enqueueGpuResourceAction: (action) => action(),
    sendToRenderer: (channel, payload) => events.push({ channel, payload }),
    setupParakeetImplementation: async (options) => {
      setupCalls.push(options);
      options.emitProgress({ phase: 'downloading', downloadedBytes: 1, totalBytes: 2 });
      await new Promise((resolve) => { releaseSetup = resolve; });
      return { ok: true, engine: 'parakeet', status: 'ready' };
    },
    validateParakeetImplementation: async () => {
      validationCalls += 1;
      return { ok: true, engine: 'parakeet', status: 'ready' };
    },
  });
  const handlers = registerHandlers(harness);
  const first = handlers['setup-transcription-engine']({}, { engine: 'parakeet', operation: 'repair', adapterId: 'cuda' });
  await new Promise(setImmediate);
  assert.equal(setupCalls.length, 1);
  const runningSnapshot = harness.service.getActiveDownloadsSnapshot();
  const eventsWhileRunning = events.length;

  for (const [channel, options] of [
    ['setup-transcription-engine', { engine: 'parakeet', operation: 'install', adapterId: 'cpu' }],
    ['validate-transcription-engine', { engine: 'parakeet' }],
  ]) {
    const refused = await handlers[channel]({}, options);
    assert.equal(refused.ok, false, channel);
    assert.equal(refused.code, 'PARAKEET_SETUP_BUSY', channel);
    assert.match(refused.message, /setup or check is already in progress/);
  }

  // Nothing about the running setup changed: no second run, no event on its channel, not aborted.
  assert.equal(setupCalls.length, 1);
  assert.equal(validationCalls, 0);
  assert.equal(events.length, eventsWhileRunning);
  assert.deepEqual(harness.service.getActiveDownloadsSnapshot(), runningSnapshot);
  assert.equal(setupCalls[0].cancelSignal.aborted, false);

  releaseSetup();
  assert.equal((await first).status, 'ready');

  // Once it has settled, both work again.
  assert.equal((await handlers['validate-transcription-engine']({}, { engine: 'parakeet' })).status, 'ready');
  assert.equal(validationCalls, 1);
});

const H1_PARAKEET_LANGUAGE_REJECTIONS = [
  { language: 'fa', modelSize: 'small' },
  { language: ' JA ', modelSize: 'medium' },
  { language: 'zh' },
  { language: 'xx', modelSize: 'small' },
];

test('H-1: finalize without an engine refuses languages Parakeet v3 cannot transcribe before persistence', async () => {
  for (const input of H1_PARAKEET_LANGUAGE_REJECTIONS) {
    const counts = { writes: 0, persists: 0 };
    const harness = createServiceHarness({
      fs: createCountingFs(counts),
      addMeetingToHistory: async (meeting) => {
        counts.persists += 1;
        return { id: 'm1', audioPath: '/tmp/avanevis-test/recordings/a.opus', ...meeting };
      },
    });
    await assert.rejects(
      harness.service.finalizeRecordingTranscription({
        audioPath: '/tmp/avanevis-test/recordings/a.opus',
        ...input,
      }),
      (error) => error && error.code === 'PARAKEET_UNSUPPORTED_LANGUAGE',
      `finalize must refuse ${JSON.stringify(input)}`,
    );
    assert.equal(counts.writes, 0, 'refusal must precede placeholder write');
    assert.equal(counts.persists, 0, 'refusal must precede meeting persist');
    assert.equal(harness.getQueueState().jobs.length, 0, 'refusal must not queue');
  }
});

test('H-1: an explicit Whisper selection is refused for new work', async () => {
  const counts = { writes: 0, persists: 0 };
  const harness = createServiceHarness({
    fs: createCountingFs(counts),
    addMeetingToHistory: async (meeting) => {
      counts.persists += 1;
      return { id: 'm1', audioPath: '/tmp/avanevis-test/recordings/a.opus', ...meeting };
    },
  });
  await assert.rejects(
    harness.service.finalizeRecordingTranscription({
      audioPath: '/tmp/avanevis-test/recordings/a.opus',
      transcriptionSelection: { engine: 'whisper', language: 'en', modelSize: 'small' },
    }),
    (error) => error && error.code === 'WHISPER_RETIRED',
  );
  assert.equal(counts.writes, 0);
  assert.equal(counts.persists, 0);
  assert.equal(harness.getQueueState().jobs.length, 0);
});

test('Whisper requests and request-less jobs fail closed (H-3)', async () => {
  const harness = createServiceHarness();
  assert.throws(
    () => harness.service.admitMeetingTranscriptionJob({ meetingId: 'm1', request: legacyWhisperRequest() }),
    (error) => error && error.code === 'WHISPER_RETIRED',
  );
  assert.throws(
    () => harness.service.admitMeetingTranscriptionJob({ meetingId: 'm1', language: 'en', modelSize: 'small' }),
    (error) => error && error.code === 'WHISPER_RETIRED',
  );
  assert.equal(harness.computeQueue.pendingCount, 0);
  assert.equal(harness.getQueueState().jobs.length, 0);
});

test('a quit can wait for the save of a recording from the call of the page until it is in History', async () => {
  const tracked = [];
  let save;
  const harness = createServiceHarness({
    fs: createCountingFs({ writes: 0, persists: 0 }),
    addMeetingToHistory: (meeting) => new Promise((resolve) => {
      save = () => resolve({ id: 'm1', title: 'T', ...meeting });
    }),
    trackLibraryChange: (change) => { tracked.push(change); return change; },
  });
  const handlers = {};
  harness.service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
  const answer = handlers['finalize-recording-transcription']({}, { audioPath: '/tmp/avanevis-test/recordings/a.opus', language: 'en' });
  assert.equal(tracked.length, 1, 'before anything is written');
  let ended = false;
  void tracked[0].then(() => { ended = true; });
  while (!save) await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(ended, false);
  save();
  assert.equal((await answer).success, true);
  assert.equal(ended, true);
});

test('H-1: finalize without an engine persists and enqueues a Parakeet v3 request', async () => {
  const counts = { writes: 0, persists: 0 };
  let persisted = null;
  const harness = createServiceHarness({
    fs: createCountingFs(counts),
    addMeetingToHistory: async (meeting) => {
      counts.persists += 1;
      persisted = meeting;
      return { id: 'm1', audioPath: '/tmp/avanevis-test/recordings/a.opus', title: 'T', ...meeting };
    },
  });
  const result = await harness.service.finalizeRecordingTranscription({
    audioPath: '/tmp/avanevis-test/recordings/a.opus',
    language: 'en',
    modelSize: 'medium',
  });
  assert.equal(result.success, true);
  assert.equal(counts.writes, 1);
  assert.equal(counts.persists, 1);
  // H-1 / T2: no engine named means Parakeet v3 on the base adapter (no GPU runtime
  // is set up in this harness); the chosen language is preserved as a label while
  // the Whisper model field is ignored.
  const { PARAKEET_MODEL_ID, getBaseAdapterId } = require('../../src/main/transcription-engine-catalog');
  assert.equal(persisted.language, 'en');
  assert.equal(persisted.transcriptionRequest.language, 'en');
  assert.equal(persisted.model, PARAKEET_MODEL_ID);
  assert.equal(persisted.transcriptionRequest.engine, 'parakeet');
  const baseAdapterId = getBaseAdapterId({ platform: process.platform, arch: process.arch });
  if (baseAdapterId) {
    assert.equal(persisted.transcriptionRequest.adapterId, baseAdapterId);
  }
  assert.equal(harness.getQueueState().jobs.length, 1);
  harness.computeQueue.rejectAll(new Error('test teardown'));
  await new Promise((resolve) => setTimeout(resolve, 20));
});

const SLICE_A_LEGACY_MEETING = {
  id: 'legacy_retry',
  audioPath: '/tmp/avanevis-test/recordings/r.opus',
  transcriptPath: '/tmp/avanevis-test/recordings/r.md',
  language: 'fa',
  model: 'tiny',
  title: 'Legacy',
};

function createRetryHarness(meeting = SLICE_A_LEGACY_MEETING, overrides = {}) {
  const stagedRequests = [];
  return {
    ...createServiceHarness({
      runWallClockComputeAction: async ({ label, action }) => {
        if (String(label).startsWith('Meeting lookup')) {
          return { ...meeting };
        }
        return action((proc) => proc, { signal: undefined });
      },
      stageTranscriptionRequest: async (_meetingId, request) => {
        stagedRequests.push({ ...request });
        return { ...meeting, transcriptionRequest: { ...request } };
      },
      ...overrides,
    }),
    stagedRequests,
  };
}

async function settleAdmitted(harness, promise) {
  // The retry handler awaits meeting lookup before admission, so the queue
  // row appears a tick after the call. Settle the parked job afterwards.
  let outcome = null;
  promise.then(
    () => { outcome = 'resolved'; },
    () => { outcome = 'rejected'; },
  );
  const deadline = Date.now() + 2000;
  while (harness.getQueueState().jobs.length < 1 && outcome === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(outcome, null, 'admission must not reject before queueing');
  assert.equal(harness.getQueueState().jobs.length, 1);
  harness.computeQueue.rejectAll(new Error('test teardown'));
  await assert.rejects(promise);
}

test('ordinary retry ignores caller settings; saved Parakeet is reused and saved Whisper becomes Parakeet v3', async () => {
  const savedWhisperRequest = {
    schemaVersion: 1,
    attemptId: '00000000-0000-4000-8000-000000000001',
    engine: 'whisper', language: 'fa', modelSize: 'tiny', artifactRevision: null,
  };
  // H-1: a recording last transcribed by Whisper in a language Parakeet v3
  // cannot transcribe is refused with a plain explanation and nothing staged.
  const whisperMeeting = { ...SLICE_A_LEGACY_MEETING, transcriptionRequest: savedWhisperRequest };
  const whisperHarness = createRetryHarness(whisperMeeting);
  const whisperHandlers = registerHandlers(whisperHarness);
  await assert.rejects(
    whisperHandlers['retry-transcription'](
      {}, { meetingId: whisperMeeting.id, language: 'fr', modelSize: 'small', engine: 'whisper' },
    ),
    (error) => error && error.code === 'PARAKEET_UNSUPPORTED_LANGUAGE',
  );
  assert.equal(whisperHarness.stagedRequests.length, 0);
  assert.equal(whisperHarness.getQueueState().jobs.length, 0);
  assert.equal(whisperMeeting.transcriptionRequest, savedWhisperRequest);

  // A supported-language Whisper recording is re-transcribed with Parakeet v3
  // on the base adapter. Caller settings are still ignored.
  const germanWhisperRequest = { ...savedWhisperRequest, language: 'de', modelSize: 'small' };
  const germanMeeting = {
    ...SLICE_A_LEGACY_MEETING, language: 'de', model: 'small', transcriptionRequest: germanWhisperRequest,
  };
  const germanHarness = createRetryHarness(germanMeeting);
  const germanHandlers = registerHandlers(germanHarness);
  const germanRetry = germanHandlers['retry-transcription'](
    {}, { meetingId: germanMeeting.id, language: 'fr', modelSize: 'small', engine: 'whisper' },
  );
  await settleAdmitted(germanHarness, germanRetry);
  assert.equal(germanHarness.stagedRequests.length, 1);
  assert.equal(germanHarness.stagedRequests[0].engine, 'parakeet');
  assert.equal(germanHarness.stagedRequests[0].language, 'de');
  const { getBaseAdapterId } = require('../../src/main/transcription-engine-catalog');
  const baseAdapterId = getBaseAdapterId({ platform: process.platform, arch: process.arch });
  if (baseAdapterId) {
    assert.equal(germanHarness.stagedRequests[0].adapterId, baseAdapterId);
  }
  assert.notEqual(germanHarness.stagedRequests[0].attemptId, savedWhisperRequest.attemptId);
  assert.equal(germanMeeting.transcriptionRequest, germanWhisperRequest, 'stored Whisper metadata is not rewritten');

  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const resolvedParakeet = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  });
  assert.equal(resolvedParakeet.ok, true);
  const savedParakeetRequest = {
    ...resolvedParakeet.request,
    attemptId: '00000000-0000-4000-8000-000000000002',
  };
  const parakeetMeeting = { ...SLICE_A_LEGACY_MEETING, transcriptionRequest: savedParakeetRequest };
  const parakeetHarness = createRetryHarness(parakeetMeeting);
  const parakeetHandlers = registerHandlers(parakeetHarness);
  const parakeetRetry = parakeetHandlers['retry-transcription'](
    {}, { meetingId: parakeetMeeting.id, language: 'fr', modelSize: 'small', engine: 'whisper' },
  );
  await settleAdmitted(parakeetHarness, parakeetRetry);
  assert.equal(parakeetHarness.stagedRequests[0].engine, 'parakeet');
  assert.equal(parakeetHarness.stagedRequests[0].adapterId, savedParakeetRequest.adapterId);
  assert.equal(parakeetHarness.stagedRequests[0].artifactRevision, savedParakeetRequest.artifactRevision);
  assert.notEqual(parakeetHarness.stagedRequests[0].attemptId, savedParakeetRequest.attemptId);
});

test('a cancel that arrives after the job ended finds no job and does not block Retry', async () => {
  const harness = createRetryHarness({ ...SLICE_A_LEGACY_MEETING, transcriptionStatus: 'failed' });
  const handlers = registerHandlers(harness);
  const meetingId = SLICE_A_LEGACY_MEETING.id;
  const ended = harness.service.admitMeetingTranscriptionJob({ meetingId, request: hostParakeetRequest() });
  harness.computeQueue.rejectAll(new Error('engine failed'));
  await assert.rejects(ended, /engine failed/);
  assert.equal(harness.getQueueState().jobs[0].status, QUEUE_JOB_STATUSES.failed);

  const late = await handlers['cancel-pending-transcription']({}, { meetingId });
  assert.equal(late.success, false);
  assert.equal(late.code, 'NO_SUCH_JOB');
  assert.equal(harness.getQueueState().jobs[0].phase, 'failed', 'the ended row stays as it was');

  const retry = harness.service.admitMeetingTranscriptionJob({ meetingId, request: hostParakeetRequest() });
  harness.computeQueue.rejectAll(new Error('test teardown'));
  await assert.rejects(retry, /test teardown/);
});

test('a Retry that is refused because a file is missing leaves the library alone', async () => {
  for (const check of ['assertSafeExistingRecordingAudioPath', 'assertSafeExistingTranscriptPath']) {
    const harness = createRetryHarness({ ...SLICE_A_LEGACY_MEETING, language: 'en' }, {
      [check]: () => { throw new Error('file is missing'); },
    });
    await assert.rejects(
      registerHandlers(harness)['retry-transcription']({}, { meetingId: SLICE_A_LEGACY_MEETING.id }),
      /file is missing/,
    );
    assert.equal(harness.stagedRequests.length, 0, `${check} must run before the request is saved`);
    assert.equal(harness.getQueueState().jobs.length, 0);
  }
});

test('H-1: explicit Whisper retry is refused and the saved request is left unchanged', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const resolvedParakeet = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  });
  assert.equal(resolvedParakeet.ok, true);
  const savedParakeetRequest = {
    ...resolvedParakeet.request,
    attemptId: '00000000-0000-4000-8000-000000000003',
  };
  const meeting = { ...SLICE_A_LEGACY_MEETING, transcriptionRequest: savedParakeetRequest };
  const harness = createRetryHarness(meeting);
  const handlers = registerHandlers(harness);

  await assert.rejects(
    handlers['retry-transcription']({}, {
      meetingId: meeting.id,
      transcriptionSelection: { engine: 'whisper', language: 'fr', modelSize: 'medium' },
    }),
    (error) => error && error.code === 'WHISPER_RETIRED',
  );
  assert.equal(harness.stagedRequests.length, 0);
  assert.equal(harness.getQueueState().jobs.length, 0);
  assert.equal(meeting.transcriptionRequest.engine, 'parakeet');
  assert.equal(meeting.transcriptionRequest.attemptId, savedParakeetRequest.attemptId);
});

test('queued Parakeet request is snapshotted before waiting for the compute queue', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const resolved = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  });
  assert.equal(resolved.ok, true);
  const request = { ...resolved.request };
  const storedRequest = { ...request };
  const meeting = {
    id: 'queued-parakeet', audioPath: '/tmp/avanevis-test/recordings/a.opus',
    transcriptPath: '/tmp/avanevis-test/recordings/a.md', transcriptionRequest: storedRequest,
  };
  const device = request.adapterId.includes('metal') ? 'metal' : 'cuda';
  let receivedRequest = null;
  const harness = createServiceHarness({
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup')
        ? meeting
        : action((proc) => proc, { signal: undefined })
    ),
    getGuidedDiarizationStatusForJob: async () => null,
    getParakeetStatusForJob: () => ({ status: 'ready', artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId }),
    probeParakeetRuntime: async () => ({ deviceAvailable: true, device }),
    runParakeetProcessForJob: async ({ candidatePath, request: queuedRequest }) => {
      receivedRequest = queuedRequest;
      return {
        text: 'hello', segments: [{ start: 0, end: 1, text: 'hello' }], duration: 1,
        engine: 'parakeet', device, computeType: 'float32', language: 'en',
        modelId: request.modelId, boundaryPolicy: request.boundaryPolicy,
        adapterId: request.adapterId, artifactRevision: request.artifactRevision,
        runtimeLockId: request.runtimeLockId, output_file: candidatePath,
      };
    },
    commitTranscriptionAttempt: async () => ({ id: meeting.id, transcriptionStatus: 'completed' }),
    fs: { ...createMinimalFs(), promises: { ...createMinimalFs().promises,
      readFile: async () => '# Meeting Transcription\n\n## Transcript\n\nhello',
    } },
  });
  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  const jobOutcome = job.then(() => null, (error) => error);
  request.modelId = 'changed-after-enqueue';
  request.adapterId = 'changed-after-enqueue';

  const queueOutcome = await harness.computeQueue.runNext().then(() => null, (error) => error);
  const jobError = await jobOutcome;
  assert.equal(queueOutcome, null);
  assert.equal(jobError, null);
  assert.ok(receivedRequest);
  assert.equal(receivedRequest.modelId, storedRequest.modelId);
  assert.equal(receivedRequest.adapterId, storedRequest.adapterId);
  assert.equal(Object.isFrozen(receivedRequest), true);
});

test('user cancel of an active Parakeet job records Cancelled by user and clears the cancel flag', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const resolved = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  });
  assert.equal(resolved.ok, true);
  const request = { ...resolved.request };
  const meeting = {
    id: 'cancel-parakeet', audioPath: '/tmp/avanevis-test/recordings/a.opus',
    transcriptPath: '/tmp/avanevis-test/recordings/a.md', transcriptionRequest: { ...request },
  };
  const device = request.adapterId.includes('metal') ? 'metal' : 'cuda';
  const failures = [];
  const handlers = {};
  let cancelResult = null;
  const harness = createServiceHarness({
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup')
        ? meeting
        : action((proc) => proc, { signal: undefined })
    ),
    getGuidedDiarizationStatusForJob: async () => null,
    getParakeetStatusForJob: () => ({ status: 'ready', artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId }),
    probeParakeetRuntime: async () => ({ deviceAvailable: true, device }),
    runParakeetProcessForJob: async () => {
      // The user cancels while the transcriber runs; the shared wall-clock job
      // then rejects with its quit-oriented termination text.
      cancelResult = handlers['cancel-pending-transcription']({}, { meetingId: meeting.id });
      await new Promise((resolve) => setImmediate(resolve));
      throw new Error('Transcription was terminated because the app is quitting.');
    },
    failTranscriptionAttempt: async (meetingId, attemptId, message) => {
      failures.push({ meetingId, attemptId, message });
      return { id: meetingId, transcriptionStatus: 'failed' };
    },
  });
  harness.service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  const jobOutcome = job.then(() => null, (error) => error);
  await harness.computeQueue.runNext().catch(() => {});
  const jobError = await jobOutcome;

  assert.equal(jobError?.code, 'TRANSCRIPTION_CANCELLED');
  assert.equal((await cancelResult).success, true);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].message, 'Cancelled by user');
  const row = harness.getQueueState().jobs.find((entry) => entry.meetingId === meeting.id);
  assert.equal(row.status, QUEUE_JOB_STATUSES.failed);
  assert.equal(row.phase, 'cancelled');
  // The cleared flag lets an ordinary retry in the same session re-admit the job.
  const retry = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  retry.catch(() => {});
  assert.equal(
    harness.getQueueState().jobs.find((entry) => entry.meetingId === meeting.id).status,
    QUEUE_JOB_STATUSES.queued,
  );
  harness.computeQueue.rejectAll(Object.assign(new Error('teardown'), { code: 'TRANSCRIPTION_CANCELLED' }));
  await Promise.allSettled([retry]);
});

test('active Parakeet delete removes queue row without resurrecting a failed row and cleans candidate file', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const resolved = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  });
  const request = { ...resolved.request };
  // The host resolves the adapter (MLX on Apple Silicon), so the probe must
  // report that adapter's device or the job fails before the child runs.
  const device = request.adapterId.includes('metal') ? 'metal' : 'cpu';
  const meeting = {
    id: 'delete-active-parakeet', audioPath: '/tmp/avanevis-test/recordings/a.opus',
    transcriptPath: '/tmp/avanevis-test/recordings/a.md', transcriptionRequest: { ...request },
  };
  const removedPaths = [];
  const harness = createServiceHarness({
    fs: {
      existsSync: () => true,
      promises: {
        writeFile: async () => {},
        rm: async (p) => { removedPaths.push(String(p)); },
      },
    },
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup')
        ? meeting
        : action((proc) => proc, { signal: undefined })
    ),
    getGuidedDiarizationStatusForJob: async () => null,
    getParakeetStatusForJob: () => ({ status: 'ready', artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId }),
    probeParakeetRuntime: async () => ({ deviceAvailable: true, device }),
    runParakeetProcessForJob: async () => {
      // Simulate delete arriving while active child is running, rejecting with wall-clock text.
      void harness.service.cancelJobForDelete(meeting.id);
      await new Promise((resolve) => setImmediate(resolve));
      throw new Error('Transcription was terminated because the app is quitting.');
    },
  });
  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  const outcome = job.then(() => null, (err) => err);
  await harness.computeQueue.runNext().catch(() => {});
  await outcome;
  assert.equal(
    harness.getQueueState().jobs.find((entry) => entry.meetingId === meeting.id),
    undefined,
    'deleted active Parakeet meeting must not resurrect as a failed row',
  );
  assert.equal(
    removedPaths.some((p) => p.includes(`.transcript-${request.attemptId}.md`)),
    true,
    'candidate transcript file must be cleaned up on non-completed exit',
  );
});

test('queued Parakeet cancel followed by immediate Retry is not clobbered by the stale queued closure', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const resolved = resolveTranscriptionRequest({ engine: 'parakeet', language: 'fr' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  });
  const request1 = { ...resolved.request, attemptId: '00000000-0000-4000-8000-000000000011' };
  const request2 = { ...resolved.request, attemptId: '00000000-0000-4000-8000-000000000022' };
  const handlers = {};
  const harness = createServiceHarness();
  harness.service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });

  const job1 = harness.service.admitMeetingTranscriptionJob({ meetingId: 'm-queued', request: request1 });
  const job1Outcome = job1.then(() => null, (err) => err);
  const cancelResp = await handlers['cancel-pending-transcription']({}, { meetingId: 'm-queued' });
  assert.equal(cancelResp.success, true);

  // Immediately re-admit Retry while job1's FIFO closure is still sitting in computeQueue.
  const job2 = harness.service.admitMeetingTranscriptionJob({ meetingId: 'm-queued', request: request2 });
  job2.catch(() => {});
  assert.equal(
    harness.getQueueState().jobs.find((entry) => entry.meetingId === 'm-queued').status,
    QUEUE_JOB_STATUSES.queued,
  );

  // Run the stale job1 closure from computeQueue.
  await harness.computeQueue.runNext().catch(() => {});
  const err1 = await job1Outcome;
  assert.equal(err1?.code, 'TRANSCRIPTION_CANCELLED');

  // The live Retry row must still be queued (not overwritten with failed/cancelled).
  const liveRow = harness.getQueueState().jobs.find((entry) => entry.meetingId === 'm-queued');
  assert.equal(liveRow.status, QUEUE_JOB_STATUSES.queued);
  assert.equal(liveRow.phase, 'queued');

  harness.computeQueue.rejectAll(Object.assign(new Error('teardown'), { code: 'TRANSCRIPTION_CANCELLED' }));
  await Promise.allSettled([job2]);
});

test('remove-transcription-engine rejects during quit and validateImportSelection skips storage walk', async () => {
  let quitCommitted = true;
  const importStatusCalls = [];
  const harness = createServiceHarness({
    isQuitCommitted: () => quitCommitted,
    getParakeetStatusForImport: async (opts) => {
      importStatusCalls.push(opts);
      return { status: 'ready' };
    },
  });
  const handlers = registerHandlers(harness);
  const removed = await handlers['remove-transcription-engine']({}, { engine: 'parakeet' });
  assert.equal(removed.ok, false);
  assert.equal(removed.code, 'QUIT_IN_PROGRESS');

  quitCommitted = false;
  await harness.service.validateImportSelection({ language: 'de', transcriptionSelection: { device: 'cuda' } });
  assert.equal(importStatusCalls.length, 1);
  assert.equal(importStatusCalls[0].includeStorage, false);
  if (process.platform === 'linux' || process.platform === 'win32') {
    assert.match(importStatusCalls[0].adapterId, /cuda/);
  }
});

test('direct bundled Parakeet child env places NUMBA_CACHE_DIR under userData, never resourcesPath', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const resolved = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  });
  const request = { ...resolved.request };
  const meeting = {
    id: 'numba-direct-cache', audioPath: '/tmp/avanevis-test/recordings/a.opus',
    transcriptPath: '/tmp/avanevis-test/recordings/a.md', transcriptionRequest: { ...request },
  };
  let seenNumbaCacheDir = null;
  const harness = createServiceHarness({
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup')
        ? meeting
        : action((proc) => proc, { signal: undefined })
    ),
    getGuidedDiarizationStatusForJob: async () => null,
    getParakeetStatusForJob: () => ({ status: 'ready', artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId, bundledRuntime: true, runtimeDir: '/opt/AvaNevis/resources/runtimes/parakeet-base/a/b' }),
    spawnParakeetPython: (_args, opts) => {
      seenNumbaCacheDir = opts && opts.numbaCacheDir;
      throw Object.assign(new Error('stop-probe'), { code: 'PARAKEET_RUNTIME_INVALID' });
    },
  });
  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  const outcome = job.then(() => null, (err) => err);
  await harness.computeQueue.runNext().catch(() => {});
  await outcome;
  assert.equal(typeof seenNumbaCacheDir, 'string');
  assert.equal(seenNumbaCacheDir.includes('parakeet-numba'), true);
  assert.equal(seenNumbaCacheDir.includes('/opt/AvaNevis'), false);
});

test('H-1: resume replaces legacy Whisper rows with Parakeet v3, and leaves a language Parakeet has not to the user', async () => {
  const meetings = [
    { id: 'legacy-fa-tiny', transcriptionStatus: 'pending', language: 'fa', model: 'tiny', title: 'A' },
    { id: 'legacy-padded', transcriptionStatus: 'pending', language: ' FA ', model: ' TINY ', title: 'B' },
    { id: 'legacy-large', transcriptionStatus: 'pending', language: 'en', model: 'large', title: 'C' },
    { id: 'legacy-large-v3', transcriptionStatus: 'pending', language: 'en', model: 'large-v3', title: 'D' },
    { id: 'unknown-row', transcriptionStatus: 'pending', language: 'xx', model: 'xx', title: 'E' },
    { id: 'done', transcriptionStatus: 'completed', language: 'en', model: 'small', title: 'F' },
  ];
  const harness = createServiceHarness({
    listMeetings: async () => meetings,
    getParakeetStatusForImport: async () => ({ status: 'ready' }),
    stageTranscriptionRequest: async (meetingId, request) => ({
      id: meetingId,
      transcriptionRequest: { ...request },
    }),
  });
  const result = await harness.service.resumePendingTranscriptions();
  // H-1: pending rows without a Parakeet request resume as Parakeet v3. Which model takes another
  // language is a choice that only the page knows, and a code that no engine has is refused.
  assert.deepEqual([...result.meetingIds].sort(), [
    'legacy-large',
    'legacy-large-v3',
  ]);
  assert.equal(result.enqueuedCount, 2);
  assert.deepEqual(result.skipped.map((entry) => entry.meetingId).sort(), [
    'legacy-fa-tiny',
    'legacy-padded',
    'unknown-row',
  ]);
  for (const entry of result.skipped) {
    assert.equal(entry.code, entry.meetingId === 'unknown-row' ? 'PARAKEET_UNSUPPORTED_LANGUAGE' : 'TRANSCRIPTION_WAITS_FOR_USER');
  }
  for (const job of harness.getQueueState().jobs) {
    assert.ok(job.meetingId.startsWith('legacy-large'));
  }
  harness.computeQueue.rejectAll(new Error('test teardown'));
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test('resume leaves a recording alone that was transcribed after the list was read', async () => {
  for (const transcriptionRequest of [undefined, { engine: 'parakeet', attemptId: '11111111-1111-4111-8111-111111111111' }]) {
    const row = { id: 'saved-meanwhile', audioPath: '/tmp/a.opus', transcriptPath: '/tmp/a.md', transcriptionStatus: 'pending', transcriptionRequest };
    let reads = 0;
    const harness = createServiceHarness({
      listMeetings: async () => { reads += 1; return [{ ...row, transcriptionStatus: reads === 1 ? 'pending' : 'completed' }]; },
      stageTranscriptionRequest: async () => { throw new Error('the saved recording must not be staged again'); },
    });
    const resumed = await harness.service.resumePendingTranscriptions();
    assert.deepEqual([resumed.enqueuedCount, resumed.meetingIds, resumed.skipped], [0, [], []]);
    assert.deepEqual(harness.getQueueState().jobs, []);
  }
});

test('resume queues the exact saved Parakeet identity in an immutable request', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const { getAdapterSpec } = require('../../src/main/transcription-engine-catalog');
  const resolved = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  });
  assert.equal(resolved.ok, true);
  const savedRequest = { ...resolved.request };
  const resumeRow = {
    id: 'resume-parakeet',
    audioPath: '/tmp/avanevis-test/recordings/resume.opus',
    transcriptPath: '/tmp/avanevis-test/recordings/resume.md',
    transcriptionStatus: 'pending',
    transcriptionRequest: { ...savedRequest },
  };
  const persistedMeeting = {
    ...resumeRow,
    transcriptionRequest: { ...savedRequest },
  };
  let receivedRequest = null;
  let committedAttempt = null;
  const spec = getAdapterSpec(savedRequest.adapterId);
  const harness = createServiceHarness({
    listMeetings: async () => [resumeRow],
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup') ? persistedMeeting : action((proc) => proc, { signal: undefined })
    ),
    stageTranscriptionRequest: async () => {
      throw new Error('an exact saved request does not need restaging');
    },
    getGuidedDiarizationStatusForJob: async () => null,
    getParakeetStatusForJob: () => ({ status: 'ready',
      artifactRevision: savedRequest.artifactRevision, runtimeLockId: savedRequest.runtimeLockId }),
    probeParakeetRuntime: async () => ({ deviceAvailable: true, device: spec.device }),
    runParakeetProcessForJob: async ({ request, candidatePath }) => {
      receivedRequest = request;
      return {
        text: 'resumed', segments: [{ start: 0, end: 1, text: 'resumed' }], duration: 1,
        engine: 'parakeet', device: spec.device, computeType: 'float32', language: 'en',
        modelId: savedRequest.modelId, boundaryPolicy: savedRequest.boundaryPolicy,
        adapterId: savedRequest.adapterId, artifactRevision: savedRequest.artifactRevision,
        runtimeLockId: savedRequest.runtimeLockId, output_file: candidatePath,
      };
    },
    commitTranscriptionAttempt: async (_meetingId, payload) => {
      committedAttempt = payload.attemptId;
      return { ...persistedMeeting, transcriptionStatus: 'completed' };
    },
    fs: { ...createMinimalFs(), promises: {
      ...createMinimalFs().promises,
      readFile: async () => '# Meeting Transcription\n\n## Transcript\n\nresumed',
    } },
  });

  const resumed = await harness.service.resumePendingTranscriptions();
  assert.deepEqual(resumed.meetingIds, [resumeRow.id]);
  resumeRow.transcriptionRequest.adapterId = 'changed-after-resume';
  await harness.computeQueue.flush();

  assert.ok(receivedRequest);
  assert.equal(Object.isFrozen(receivedRequest), true);
  assert.equal(receivedRequest.attemptId, savedRequest.attemptId);
  assert.equal(receivedRequest.adapterId, savedRequest.adapterId);
  assert.equal(receivedRequest.artifactRevision, savedRequest.artifactRevision);
  assert.equal(committedAttempt, savedRequest.attemptId);
  assert.equal(harness.getQueueState().jobs[0].status, 'ready');
});

test('Parakeet finalization queues its saved request and commits a candidate through the compute queue', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const { getAdapterSpec } = require('../../src/main/transcription-engine-catalog');
  const requested = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: process.platform, arch: process.arch, osRelease: os.release(),
  });
  assert.equal(requested.ok, true);
  const request = requested.request;
  const adapter = getAdapterSpec(request.adapterId);
  const audioPath = '/tmp/avanevis-test/recordings/a.opus';
  let committed = null;
  let pending = null;
  const harness = createServiceHarness({
    fs: { ...createMinimalFs(), promises: {
      ...createMinimalFs().promises,
      readFile: async () => '# Meeting Transcription\n\n## Transcript\n\nhello',
    } },
    spawnTrackedPython: () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      queueMicrotask(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          id: 'm1', audioPath, transcriptPath: '/tmp/avanevis-test/recordings/a.md',
          transcriptionRequest: pending.transcriptionRequest,
        })));
        proc.emit('close', 0);
      });
      return proc;
    },
    addMeetingToHistory: async (record) => {
      pending = record;
      return { ...record, id: 'm1', audioPath };
    },
    getParakeetStatusForJob: () => ({ status: 'ready',
      artifactRevision: pending.transcriptionRequest.artifactRevision, runtimeLockId: pending.transcriptionRequest.runtimeLockId }),
    probeParakeetRuntime: async () => ({ deviceAvailable: true, device: adapter.device }),
    runParakeetProcessForJob: async ({ candidatePath }) => ({
      text: 'hello', segments: [{ start: 0, end: 1, text: 'hello' }], duration: 1,
      engine: 'parakeet', device: adapter.device, computeType: 'float32',
      language: 'en', modelId: pending.transcriptionRequest.modelId,
      boundaryPolicy: pending.transcriptionRequest.boundaryPolicy,
      adapterId: pending.transcriptionRequest.adapterId, artifactRevision: pending.transcriptionRequest.artifactRevision,
      runtimeLockId: pending.transcriptionRequest.runtimeLockId, output_file: candidatePath,
    }),
    commitTranscriptionAttempt: async (id, payload) => {
      committed = { id, ...payload };
      return { id, transcriptionStatus: 'completed' };
    },
  });
  const result = await harness.service.finalizeRecordingTranscription({
    audioPath, transcriptionSelection: { engine: 'parakeet', language: 'en', adapterId: request.adapterId },
  });
  assert.equal(result.enqueued, true);
  assert.equal(pending.transcriptionRequest.engine, 'parakeet');
  await harness.computeQueue.flush();
  assert.equal(committed.result.engine, 'parakeet');
  assert.equal(committed.result.device, adapter.device === 'metal' ? 'mps' : adapter.device);
  assert.equal(harness.getQueueState().jobs[0].status, 'ready');
});

test('missing Parakeet runtime fails the saved attempt before any CPU or Whisper child', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const request = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: process.platform, arch: process.arch, osRelease: os.release(),
  }).request;
  const spawns = [];
  const failures = [];
  const harness = createServiceHarness({
    spawnTrackedPython: (args) => {
      spawns.push(args);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      queueMicrotask(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          id: 'm1', audioPath: '/tmp/avanevis-test/recordings/a.opus',
          transcriptionRequest: request,
        })));
        proc.emit('close', 0);
      });
      return proc;
    },
    getParakeetStatusForJob: () => ({ status: 'repair-required', code: 'PARAKEET_ARTIFACT_INVALID' }),
    probeParakeetRuntime: () => { throw new Error('unexpected GPU probe'); },
    runParakeetProcessForJob: () => { throw new Error('unexpected ASR child'); },
    commitTranscriptionAttempt: () => { throw new Error('unexpected commit'); },
    failTranscriptionAttempt: async (id, attemptId, code) => failures.push({ id, attemptId, code }),
  });
  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: 'm1', request });
  await assert.rejects(harness.computeQueue.runNext(), (error) => error.code === 'PARAKEET_ARTIFACT_INVALID');
  await assert.rejects(job, (error) => error.code === 'PARAKEET_ARTIFACT_INVALID');
  assert.deepEqual(failures, [{ id: 'm1', attemptId: request.attemptId, code: 'PARAKEET_ARTIFACT_INVALID' }]);
  assert.equal(spawns.length, 1);
  assert.equal(harness.getQueueState().jobs[0].status, 'failed');
});

test('Parakeet re-admission fails closed when its live GPU disappears', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const request = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  }).request;
  const meeting = {
    id: 'parakeet-gpu-removed',
    audioPath: '/tmp/avanevis-test/recordings/gpu-removed.opus',
    transcriptPath: '/tmp/avanevis-test/recordings/gpu-removed.md',
    transcriptionRequest: { ...request },
  };
  let probes = 0;
  let transcriptionChildren = 0;
  const harness = createServiceHarness({
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup') ? meeting : action((proc) => proc, { signal: undefined })
    ),
    getGuidedDiarizationStatusForJob: async () => null,
    getParakeetStatusForJob: () => ({ status: 'ready', artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId }),
    probeParakeetRuntime: async () => {
      probes += 1;
      return { deviceAvailable: false, device: 'cpu' };
    },
    runParakeetProcessForJob: async () => {
      transcriptionChildren += 1;
      throw new Error('Parakeet transcription must not start without its GPU');
    },
  });

  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  const queueOutcome = await harness.computeQueue.runNext().then(() => null, (error) => error);
  await assert.rejects(job, (error) => error && error.code === 'PARAKEET_GPU_UNAVAILABLE');

  assert.equal(queueOutcome.code, 'PARAKEET_GPU_UNAVAILABLE');
  assert.equal(probes, 1);
  assert.equal(transcriptionChildren, 0);
  assert.equal(harness.getQueueState().jobs[0].status, 'failed');
});

test('delete during Parakeet result commit cannot publish a Ready queue row', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const { getAdapterSpec } = require('../../src/main/transcription-engine-catalog');
  const request = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  }).request;
  const spec = getAdapterSpec(request.adapterId);
  const meeting = {
    id: 'delete-at-parakeet-commit',
    audioPath: '/tmp/avanevis-test/recordings/commit.opus',
    transcriptPath: '/tmp/avanevis-test/recordings/commit.md',
    transcriptionRequest: { ...request },
  };
  let releaseCommit;
  const commitGate = new Promise((resolve) => { releaseCommit = resolve; });
  let commitStarted = false;
  const harness = createServiceHarness({
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup') ? meeting : action((proc) => proc, { signal: undefined })
    ),
    getGuidedDiarizationStatusForJob: async () => null,
    getParakeetStatusForJob: () => ({ status: 'ready', artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId }),
    probeParakeetRuntime: async () => ({ deviceAvailable: true, device: spec.device }),
    runParakeetProcessForJob: async ({ candidatePath }) => ({
      text: 'complete', segments: [{ start: 0, end: 1, text: 'complete' }], duration: 1,
      engine: 'parakeet', device: spec.device, computeType: 'float32', language: 'en',
      modelId: request.modelId, boundaryPolicy: request.boundaryPolicy,
      adapterId: request.adapterId, artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId, output_file: candidatePath,
    }),
    commitTranscriptionAttempt: async () => {
      commitStarted = true;
      await commitGate;
      return { ...meeting, transcriptionStatus: 'completed' };
    },
    fs: { ...createMinimalFs(), promises: {
      ...createMinimalFs().promises,
      readFile: async () => '# Meeting Transcription\n\n## Transcript\n\ncomplete',
    } },
  });

  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  const jobOutcome = job.then(() => null, (error) => error);
  const running = harness.computeQueue.runNext().then(() => null, (error) => error);
  for (let index = 0; index < 50 && !commitStarted; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(commitStarted, true, 'expected atomic commit to be in progress');

  const deletion = harness.service.cancelJobForDelete(meeting.id);
  await new Promise((resolve) => setTimeout(resolve, 5));
  releaseCommit();
  const [jobError, queueError, deleted] = await Promise.all([jobOutcome, running, deletion]);

  assert.equal(jobError.code, 'TRANSCRIPTION_DELETED');
  assert.equal(queueError.code, 'TRANSCRIPTION_DELETED');
  assert.equal(deleted.tombstoned, true);
  assert.equal(harness.getQueueState().jobs.some((item) => item.meetingId === meeting.id), false);
});

test('Parakeet jobs commit a candidate and retain the prior transcript on invalid output', async () => {
  async function runAttempt(candidateMarkdown, distributionMode) {
    const request = hostParakeetRequest();
    const files = new Map([
      ['/tmp/avanevis-test/recordings/parakeet-retry.md', '# Old committed transcript\n'],
    ]);
    const meeting = {
      id: 'parakeet-retry',
      audioPath: '/tmp/avanevis-test/recordings/parakeet-retry.opus',
      transcriptPath: '/tmp/avanevis-test/recordings/parakeet-retry.md',
      transcriptionStatus: 'pending',
      transcriptionRequest: { ...request },
    };
    const commits = [];
    const failedAttempts = [];
    const harness = createServiceHarness({
      distributionMode,
      fs: {
        existsSync: () => true,
        promises: {
          readFile: async (filePath) => {
            if (!files.has(filePath)) throw new Error(`missing test file: ${filePath}`);
            return files.get(filePath);
          },
          writeFile: async (filePath, content) => { files.set(filePath, String(content)); },
          rm: async (filePath) => { files.delete(filePath); },
          mkdtemp: async (prefix) => `${prefix}test`,
        },
      },
      runWallClockComputeAction: async ({ label, action }) => (
        String(label).startsWith('Meeting lookup') ? meeting : action((proc) => proc, { signal: undefined })
      ),
      ...parakeetChildSeams(request, {
        writeCandidate: async (candidatePath) => { files.set(candidatePath, candidateMarkdown); },
      }),
      commitTranscriptionAttempt: async (meetingId, payload) => {
        commits.push({ meetingId, payload });
        return { ...meeting, transcriptPath: payload.candidatePath, transcriptionStatus: 'completed' };
      },
      failTranscriptionAttempt: async (meetingId, attemptId, code) => {
        failedAttempts.push({ meetingId, attemptId, code });
        return { ...meeting, transcriptionStatus: 'failed' };
      },
    });

    const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
    await harness.computeQueue.runNext().catch(() => {});
    const outcome = await job.then((value) => ({ value }), (error) => ({ error }));
    return { files, meeting, request, commits, failedAttempts, outcome };
  }

  const failed = await runAttempt('# Invalid child output\n');
  assert.ok(failed.outcome.error, JSON.stringify(failed.outcome));
  assert.equal(failed.outcome.error.code, 'PARAKEET_INVALID_OUTPUT', failed.outcome.error.message);
  assert.equal(failed.commits.length, 0);
  assert.equal(failed.failedAttempts[0].attemptId, failed.request.attemptId);
  assert.equal(failed.files.get(failed.meeting.transcriptPath), '# Old committed transcript\n');

  const store = await runAttempt('# Meeting Transcription\n\n## Transcript\n\nstore transcript', {
    distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false,
  });
  assert.equal(store.outcome.error, undefined);
  assert.equal(store.commits[0].payload.result.engine, 'parakeet');

  const passed = await runAttempt('# Meeting Transcription\n\n## Transcript\n\nnew transcript');
  assert.equal(passed.outcome.error, undefined);
  assert.equal(passed.commits.length, 1);
  assert.equal(passed.commits[0].payload.attemptId, passed.request.attemptId);
  assert.match(passed.commits[0].payload.candidatePath, /parakeet-retry\.transcript-.+\.md$/);
  assert.equal(passed.commits[0].payload.result.engine, 'parakeet');
});

test('a failed Parakeet allocation attempt persists actionable retry guidance without committing output', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const { buildParakeetProcessError } = require('../../src/main/parakeet-runtime');
  const request = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  }).request;
  const meeting = { id: 'allocation-failure', audioPath: '/tmp/avanevis-test/recordings/source.opus',
    transcriptPath: '/tmp/avanevis-test/recordings/prior.md', transcriptionRequest: request };
  const failures = [];
  let commits = 0;
  const harness = createServiceHarness({
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup') ? meeting : action((proc) => proc, { signal: undefined })
    ),
    getGuidedDiarizationStatusForJob: async () => null,
    getParakeetStatusForJob: () => ({ status: 'ready', artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId }),
    probeParakeetRuntime: async () => ({ deviceAvailable: true, device: request.adapterId.includes('metal') ? 'metal' : 'cuda' }),
    runParakeetProcessForJob: async () => {
      throw buildParakeetProcessError('BFCArena Failed to allocate memory for requested buffer of size 16777216', String);
    },
    failTranscriptionAttempt: async (id, attemptId, message) => { failures.push({ id, attemptId, message }); },
    commitTranscriptionAttempt: async () => { commits += 1; },
  });
  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  await assert.rejects(harness.computeQueue.runNext(), { code: 'PARAKEET_OUT_OF_MEMORY' });
  await assert.rejects(job, { code: 'PARAKEET_OUT_OF_MEMORY' });
  assert.equal(commits, 0);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].attemptId, request.attemptId);
  assert.match(failures[0].message, /Close other applications and retry/);
  assert.equal(harness.getQueueState().jobs[0].status, 'failed');
});

for (const guided of [false, true]) {
  for (const component of ['runtime', 'model', 'vad']) {
    test(`same-size ${component} corruption rejects ${guided ? 'guided' : 'ordinary'} Parakeet before execution`, async () => {
      const fs = require('node:fs');
      const crypto = require('node:crypto');
      const setup = require('../../src/main/parakeet-setup');
      const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
      const request = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
        platform: process.platform, arch: process.arch, osRelease: '24.0.0',
      }).request;
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-integrity-'));
      const recordings = path.join(root, 'recordings');
      fs.mkdirSync(recordings);
      const meeting = { id: 'integrity', audioPath: path.join(recordings, 'a.opus'),
        transcriptPath: path.join(recordings, 'old.md'), transcriptionRequest: request };
      fs.writeFileSync(meeting.audioPath, 'previous audio');
      fs.writeFileSync(meeting.transcriptPath, 'previous transcript');
      const bytes = Buffer.from('pass');
      const record = { path: 'fixture.bin', sizeBytes: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
      const lock = { lockDigest: request.runtimeLockId, model: { revision: request.artifactRevision, files: [record] },
        vad: { revision: 'vad', files: [record] }, wheels: [{ extractedFiles: [record] }] };
      const dirs = { runtime: setup.runtimeDir(root, request.adapterId, lock.lockDigest),
        model: setup.modelDir(root, lock.model.revision), vad: setup.vadDir(root, 'vad') };
      for (const dir of Object.values(dirs)) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, record.path), bytes);
      }
      const device = request.adapterId.includes('metal') ? 'metal' : 'cuda';
      fs.writeFileSync(path.join(dirs.runtime, 'device.json'), JSON.stringify({ device, deviceAvailable: true }));
      const options = { userDataDir: root, adapterId: request.adapterId, device, lock };
      assert.equal((await setup.getComputeStatus(options)).status, 'ready');
      fs.writeFileSync(path.join(dirs[component], record.path), 'exit');
      const calls = [];
      const harness = createServiceHarness({
        fs, app: { getPath: () => root }, getRecordingsDir: () => recordings,
        runWallClockComputeAction: async ({ label, action }) => String(label).startsWith('Meeting lookup')
          ? meeting : action((proc) => proc, {}),
        getGuidedDiarizationStatusForJob: async () => guided ? { engine: 'speakrs' } : null,
        getParakeetStatusForJob: () => setup.getComputeStatus(options),
        spawnTrackedPython: () => { calls.push('python'); throw new Error('unexpected Python fallback'); },
        probeParakeetRuntime: () => { calls.push('probe'); throw new Error('unexpected probe'); },
        runParakeetProcessForJob: () => { calls.push('ASR'); throw new Error('unexpected ASR'); },
        runParakeetDiarizationProcessForJob: () => { calls.push('speaker'); throw new Error('unexpected speaker child'); },
        commitTranscriptionAttempt: () => { calls.push('commit'); },
        failTranscriptionAttempt: async () => {},
      });
      try {
        const code = component === 'runtime' ? 'PARAKEET_RUNTIME_INVALID' : 'PARAKEET_ARTIFACT_INVALID';
        const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
        await assert.rejects(harness.computeQueue.runNext(), { code });
        await assert.rejects(job, { code });
        assert.deepEqual(calls, []);
        assert.equal(fs.readFileSync(meeting.audioPath, 'utf8'), 'previous audio');
        assert.equal(fs.readFileSync(meeting.transcriptPath, 'utf8'), 'previous transcript');
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
  }
}

test('successful guided Parakeet retry binds its replacement speaker text to committed Markdown', async () => {
  const crypto = require('node:crypto');
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const request = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  }).request;
  const meeting = { id: 'guided-binding', audioPath: '/tmp/avanevis-test/recordings/a.opus',
    transcriptPath: '/tmp/avanevis-test/recordings/old.md', transcriptionRequest: request };
  const markdown = '# Meeting Transcription\r\n\r\n## Transcript\r\n\r\nnew facts';
  const device = request.adapterId.includes('metal') ? 'metal' : 'cuda';
  const writes = new Map();
  let committed;
  const harness = createServiceHarness({
    runWallClockComputeAction: async ({ label, action }) => String(label).startsWith('Meeting lookup')
      ? meeting : action((proc) => proc, {}),
    getGuidedDiarizationStatusForJob: async () => ({ engine: 'speakrs', modelId: 'speakrs-community1-vbx' }),
    getParakeetStatusForJob: () => ({ status: 'ready', artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId }),
    probeParakeetRuntime: async () => ({ deviceAvailable: true, device }),
    runParakeetDiarizationProcessForJob: async () => ({ hasUsableWindows: true,
      speakerSegments: [{ start: 0, end: 1, speaker: 'Speaker 1' }] }),
    runParakeetProcessForJob: async ({ candidatePath }) => ({
      text: 'new facts', segments: [{ start: 0, end: 1, text: 'new facts' }], duration: 1,
      engine: 'parakeet', device, computeType: 'float32', language: 'en',
      modelId: request.modelId, adapterId: request.adapterId, boundaryPolicy: request.boundaryPolicy,
      artifactRevision: request.artifactRevision, runtimeLockId: request.runtimeLockId, output_file: candidatePath,
      diarization: { status: 'completed', segments: [{ start: 0, end: 1, speaker: 'Speaker 1', text: 'new facts' }] },
    }),
    commitTranscriptionAttempt: async (_id, payload) => {
      committed = { ...meeting, transcriptPath: payload.candidatePath, transcriptionStatus: 'completed' };
      return committed;
    },
    updateMeetingAiMetadata: async (_id, ai) => ({ ...committed, ai }),
    fs: { ...createMinimalFs(), promises: { ...createMinimalFs().promises,
      readFile: async () => markdown, writeFile: async (file, text) => writes.set(file, text),
      rename: async (from, to) => { writes.set(to, writes.get(from)); writes.delete(from); },
    } },
  });
  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  await harness.computeQueue.runNext();
  const result = await job;
  assert.equal(result.diarizationError, null);
  const speakerSidecarPath = path.resolve('/tmp/avanevis-test/recordings/a.speakers.json');
  assert.ok(writes.has(speakerSidecarPath), 'guided retry must write the replacement speaker sidecar');
  const payload = JSON.parse(writes.get(speakerSidecarPath));
  assert.equal(payload.sourceTranscriptHash, `sha256:${crypto.createHash('sha256')
    .update(markdown.replace(/\r\n/g, '\n')).digest('hex')}`);
  assert.equal(payload.segments[0].text, 'new facts');
  assert.equal(result.meeting.ai.diarization.status, 'completed');
});

test('Parakeet job writes captionsCandidatePath and passes it to commitTranscriptionAttempt', async (t) => {
  const fs = require('node:fs');
  const crypto = require('node:crypto');
  const request = hostParakeetRequest();

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-captions-commit-'));
  const recordingsDir = path.join(rootDir, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const audioPath = path.join(recordingsDir, 'meeting.wav');
  const transcriptPath = path.join(recordingsDir, 'meeting.md');
  fs.writeFileSync(audioPath, 'RIFFfake', 'utf8');
  fs.writeFileSync(transcriptPath, '# Old transcript\n', 'utf8');

  const candidateMarkdown = '# Meeting Transcription\r\n\r\n## Transcript\r\n\r\nHello captions\r\n';
  const meeting = {
    id: 'captions-commit-meeting',
    audioPath,
    transcriptPath,
    transcriptionStatus: 'pending',
    transcriptionRequest: { ...request },
  };

  const commits = [];
  const harness = createServiceHarness({
    app: { getPath: () => rootDir, isPackaged: false },
    getRecordingsDir: () => recordingsDir,
    fs,
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup') ? meeting : action((proc) => proc, { signal: undefined })
    ),
    ...parakeetChildSeams(request, {
      writeCandidate: async (candidatePath) => fs.writeFileSync(candidatePath, candidateMarkdown, 'utf8'),
      result: {
        text: 'Hello captions',
        captionCues: [{ startMs: 0, endMs: 1500, text: 'Hello captions' }],
        captionTimingPrecision: 'word',
      },
    }),
    commitTranscriptionAttempt: async (meetingId, payload) => {
      commits.push({ meetingId, payload });
      return { ...meeting, transcriptPath: payload.candidatePath, transcriptionStatus: 'completed' };
    },
  });

  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  await harness.computeQueue.runNext();
  await job;

  assert.equal(commits.length, 1);
  const expectedCaptionsPath = path.join(recordingsDir, `meeting.captions-${request.attemptId}.json`);
  assert.equal(commits[0].payload.captionsCandidatePath, expectedCaptionsPath);
  assert.equal(fs.existsSync(expectedCaptionsPath), true);

  const sidecar = JSON.parse(fs.readFileSync(expectedCaptionsPath, 'utf8'));
  const expectedHash = `sha256:${crypto.createHash('sha256')
    .update(candidateMarkdown.replace(/\r\n/g, '\n'), 'utf8')
    .digest('hex')}`;
  assert.equal(sidecar.schemaVersion, 1);
  assert.equal(sidecar.engine, 'parakeet');
  assert.equal(sidecar.sourceTranscriptHash, expectedHash);
  assert.equal(sidecar.timingPrecision, 'word');
  assert.deepEqual(sidecar.cues, [{ startMs: 0, endMs: 1500, text: 'Hello captions' }]);
});

test('Parakeet job cleans up attempt captions candidate when commit fails', async (t) => {
  const fs = require('node:fs');
  const request = hostParakeetRequest();

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-captions-cleanup-'));
  const recordingsDir = path.join(rootDir, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const audioPath = path.join(recordingsDir, 'meeting.wav');
  const transcriptPath = path.join(recordingsDir, 'meeting.md');
  fs.writeFileSync(audioPath, 'RIFFfake', 'utf8');
  fs.writeFileSync(transcriptPath, '# Old transcript\n', 'utf8');

  const meeting = {
    id: 'captions-cleanup-meeting',
    audioPath,
    transcriptPath,
    transcriptionStatus: 'pending',
    transcriptionRequest: { ...request },
  };

  let observedCandidateBeforeFailure = null;
  let existedDuringCommit = false;
  const harness = createServiceHarness({
    app: { getPath: () => rootDir, isPackaged: false },
    getRecordingsDir: () => recordingsDir,
    fs,
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup') ? meeting : action((proc) => proc, { signal: undefined })
    ),
    ...parakeetChildSeams(request, {
      writeCandidate: async (candidatePath) => fs.writeFileSync(
        candidatePath, '# Meeting Transcription\n\n## Transcript\n\nCandidate text\n', 'utf8'),
      result: { captionCues: [{ startMs: 0, endMs: 1000, text: 'Candidate text' }] },
    }),
    commitTranscriptionAttempt: async (_meetingId, payload) => {
      observedCandidateBeforeFailure = payload.captionsCandidatePath;
      existedDuringCommit = Boolean(
        observedCandidateBeforeFailure && fs.existsSync(observedCandidateBeforeFailure),
      );
      throw new Error('simulated commit failure');
    },
    // Only a recorded failure proves that nothing was saved.
    failTranscriptionAttempt: async () => ({ ...meeting, transcriptionStatus: 'failed' }),
  });

  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  await harness.computeQueue.runNext().catch(() => {});
  await assert.rejects(job, /simulated commit failure/);

  assert.ok(observedCandidateBeforeFailure);
  assert.equal(existedDuringCommit, true);
  assert.equal(fs.existsSync(observedCandidateBeforeFailure), false);
});

test('H-5: a GPU request bound to the CUDA 12 runtime fails closed without a probe, CPU child or fallback', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const resolved = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  });
  if (!resolved.ok || !/cuda/.test(resolved.request.adapterId)) {
    return; // No CUDA Parakeet adapter on this host target (macOS).
  }
  const currentRequest = resolved.request;
  const staleRequest = {
    ...currentRequest,
    runtimeLockId: process.platform === 'win32'
      ? '3d25ba6c733d8d76bbef7b5556d80f19afba49b7be4afc808c6cd470ffee57e8'
      : 'aba035b1e6ac0e6af1c6230cbdef787bc20cb787799e06e96235f3a1fc8efddf',
  };
  for (const [request, status, code] of [
    // A request saved before H-5 against a now-current CUDA 13 runtime.
    [staleRequest, { status: 'ready', artifactRevision: currentRequest.artifactRevision,
      runtimeLockId: currentRequest.runtimeLockId }, 'PARAKEET_SELECTION_UNAVAILABLE'],
    // A current request while only the CUDA 12 generation is installed.
    [currentRequest, { status: 'repair-required', code: 'PARAKEET_ARTIFACT_INVALID', runtimeOutdated: true,
      installed: true, runtimeLockId: currentRequest.runtimeLockId }, 'PARAKEET_REPAIR_NEEDED'],
    // A current request while only the model of an earlier app version is installed.
    [currentRequest, { status: 'repair-required', code: 'PARAKEET_ARTIFACT_INVALID', modelOutdated: true,
      installed: true, runtimeLockId: currentRequest.runtimeLockId }, 'PARAKEET_REPAIR_NEEDED'],
  ]) {
    const meeting = {
      id: 'parakeet-cuda12', audioPath: '/tmp/avanevis-test/recordings/cuda12.opus',
      transcriptPath: '/tmp/avanevis-test/recordings/cuda12.md', transcriptionRequest: { ...request },
    };
    let probes = 0;
    let children = 0;
    const harness = createServiceHarness({
      runWallClockComputeAction: async ({ label, action }) => (
        String(label).startsWith('Meeting lookup') ? meeting : action((proc) => proc, { signal: undefined })
      ),
      getGuidedDiarizationStatusForJob: async () => null,
      getParakeetStatusForJob: () => status,
      probeParakeetRuntime: async () => { probes += 1; return { deviceAvailable: true, device: 'cuda' }; },
      runParakeetProcessForJob: async () => { children += 1; throw new Error('no ASR child'); },
      commitTranscriptionAttempt: () => { throw new Error('unexpected commit'); },
    });
    const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
    const outcome = await harness.computeQueue.runNext().then(() => null, (error) => error);
    await assert.rejects(job, (error) => error?.code === code);
    assert.equal(outcome?.code, code);
    assert.equal(probes, 0);
    assert.equal(children, 0);
    assert.equal(harness.getQueueState().jobs[0].status, 'failed');
  }
});

test('setup-transcription-engine fails closed before staging or downloading when Linux host has no eligible CUDA 13 GPU', {
  skip: process.platform === 'linux' && process.arch === 'x64' ? false : 'needs Linux x64',
}, async () => {
  const fs = require('node:fs');
  const cases = [
    { label: 'noDevice', gpuStatus: { statusCode: 'noDevice', deviceAvailable: false, error: 'No NVIDIA GPU was found.' } },
    { label: 'unsupportedGpu', gpuStatus: { statusCode: 'unsupportedGpu', deviceAvailable: true, gpuName: 'GTX 1080', computeCapability: '6.1', driverVersion: '580.65.06' } },
    { label: 'driverTooOld', gpuStatus: { statusCode: 'driverTooOld', deviceAvailable: true, gpuName: 'RTX 4090', computeCapability: '8.9', driverVersion: '550.54.14', error: 'NVIDIA driver 550.54.14 does not support CUDA 13.' } },
    { label: 'probeError', gpuStatus: { statusCode: 'probeError', deviceAvailable: false, error: 'nvidia-smi not found' } },
  ];

  for (const testCase of cases) {
    const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), `avanevis-cuda-gate-${testCase.label}-`));
    try {
      let downloadProgressEvents = 0;
      const harness = createServiceHarness({
        app: {
          getPath: () => tempUserData,
          isPackaged: false,
        },
        resolveSummaryCudaStatus: async () => testCase.gpuStatus,
        sendToRenderer: (channel, payload) => {
          if (channel === 'transcription-engine-setup-progress' && payload && payload.phase === 'downloading') {
            downloadProgressEvents += 1;
          }
        },
      });
      const handlers = registerHandlers(harness);
      const result = await handlers['setup-transcription-engine']({}, {
        engine: 'parakeet',
        device: 'cuda',
      });
      assert.equal(result.ok, false, `${testCase.label}: should reject`);
      assert.equal(result.code, 'PARAKEET_GPU_UNAVAILABLE', `${testCase.label}: should return PARAKEET_GPU_UNAVAILABLE`);
      assert.equal(downloadProgressEvents, 0, `${testCase.label}: must not emit download progress`);
      assert.equal(fs.existsSync(path.join(tempUserData, 'ai-addons', 'staging')), false, `${testCase.label}: must not create staging dir`);
    } finally {
      fs.rmSync(tempUserData, { recursive: true, force: true });
    }
  }
});

test('setup-transcription-engine passes pre-download CUDA eligibility check on eligible Linux CUDA 13 host (install and repair)', {
  skip: process.platform === 'linux' && process.arch === 'x64' ? false : 'needs Linux x64',
}, async () => {
  for (const operation of ['install', 'repair']) {
    let eligibilityPassed = false;
    const harness = createServiceHarness({
      resolveSummaryCudaStatus: async () => ({
        statusCode: 'ready',
        deviceAvailable: true,
        gpuName: 'RTX 4070',
        computeCapability: '8.9',
        driverVersion: '580.65.06',
      }),
      setupParakeetImplementation: async (opts) => {
        assert.equal(typeof opts.checkDeviceEligibility, 'function');
        await opts.checkDeviceEligibility({
          adapterId: 'parakeet-onnx-linux-cuda-v1',
          device: 'cuda',
          platform: 'linux',
          arch: 'x64',
          cancelSignal: opts.cancelSignal,
        });
        eligibilityPassed = true;
        return { ok: true, engine: 'parakeet', status: 'ready' };
      },
    });
    const handlers = registerHandlers(harness);
    const result = await handlers['setup-transcription-engine']({}, {
      engine: 'parakeet',
      device: 'cuda',
      operation,
    });
    assert.equal(eligibilityPassed, true);
    assert.equal(result.status, 'ready');
  }
});

test('setup-transcription-engine checks Windows Direct and Store CUDA eligibility with live refresh and verified compute capability', async () => {
  // 1. Windows Direct: no GPU -> fail closed and forceRefresh: true is requested.
  let capturedCheck = null;
  const refreshFlags = [];
  const directNoGpuHarness = createServiceHarness({
    getSystemCudaStatus: async (opts) => {
      refreshFlags.push(Boolean(opts && opts.forceRefresh));
      return { driver: { available: false }, backends: {} };
    },
    setupParakeetImplementation: async (opts) => {
      capturedCheck = opts.checkDeviceEligibility;
      return { ok: true, engine: 'parakeet', status: 'ready' };
    },
  });
  await registerHandlers(directNoGpuHarness)['setup-transcription-engine']({}, { engine: 'parakeet', device: 'cuda' });
  await assert.rejects(
    () => capturedCheck({ device: 'cuda', platform: 'win32', arch: 'x64' }),
    (error) => error && error.code === 'PARAKEET_GPU_UNAVAILABLE',
  );
  assert.deepEqual(refreshFlags, [true]);

  // 2. Windows Direct: eligible CUDA 13 driver + Turing+ compute capability -> allowed.
  let directEligibleCheck = null;
  const directEligibleHarness = createServiceHarness({
    getSystemCudaStatus: async () => ({
      driver: { available: true, driverVersion: '580.65', maxCudaMajor: 13, computeCapability: '8.9', gpuName: 'RTX 4070' },
      cuda13: null,
      cudnn9: { found: false },
      backends: {},
    }),
    setupParakeetImplementation: async (opts) => {
      directEligibleCheck = opts.checkDeviceEligibility;
      return { ok: true, engine: 'parakeet', status: 'ready' };
    },
  });
  await registerHandlers(directEligibleHarness)['setup-transcription-engine']({}, { engine: 'parakeet', device: 'cuda' });
  await directEligibleCheck({ device: 'cuda', platform: 'win32', arch: 'x64' });

  // 3. Windows Direct & Store: unknown/malformed/pre-Turing computeCapability -> fail closed.
  for (const mode of [
    null,
    { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false },
  ]) {
    for (const badCap of [null, '', 'invalid', '6.1']) {
      let badCapCheck = null;
      const harness = createServiceHarness({
        ...(mode ? { distributionMode: mode } : {}),
        getSystemCudaStatus: async () => ({
          driver: { available: true, driverVersion: '580.65', maxCudaMajor: 13, computeCapability: badCap, gpuName: 'NVIDIA GPU' },
          cuda13: { version: '13.5', binDir: 'C:\\CUDA\\v13.5\\bin' },
          cudnn9: { found: true, cudaMajor: 13, binDir: 'C:\\CUDNN\\v9\\bin\\13.5' },
          backends: { parakeetGpu: { ready: true, binDirs: ['C:\\CUDA\\v13.5\\bin', 'C:\\CUDNN\\v9\\bin\\13.5'] } },
        }),
        setupParakeetImplementation: async (opts) => {
          badCapCheck = opts.checkDeviceEligibility;
          return { ok: true, engine: 'parakeet', status: 'ready' };
        },
      });
      await registerHandlers(harness)['setup-transcription-engine']({}, { engine: 'parakeet', device: 'cuda' });
      await assert.rejects(
        () => badCapCheck({ device: 'cuda', platform: 'win32', arch: 'x64' }),
        (error) => error && error.code === 'PARAKEET_GPU_UNAVAILABLE',
      );
    }
  }

  // 4. Windows Store mode: driver supports CUDA 13, but CUDA 13 Toolkit + cuDNN 9 are missing -> fail closed.
  let storeCheck = null;
  const storeMissingHarness = createServiceHarness({
    distributionMode: { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false },
    getSystemCudaStatus: async () => ({
      driver: { available: true, driverVersion: '580.65', maxCudaMajor: 13, computeCapability: '8.9', gpuName: 'RTX 4070' },
      cuda13: null,
      cudnn9: { found: false },
      backends: { parakeetGpu: { ready: false, status: 'missing_cuda_toolkit' } },
    }),
    setupParakeetImplementation: async (opts) => {
      storeCheck = opts.checkDeviceEligibility;
      return { ok: true, engine: 'parakeet', status: 'ready' };
    },
  });
  await registerHandlers(storeMissingHarness)['setup-transcription-engine']({}, { engine: 'parakeet', device: 'cuda' });
  await assert.rejects(
    () => storeCheck({ device: 'cuda', platform: 'win32', arch: 'x64' }),
    (error) => error && error.code === 'PARAKEET_GPU_UNAVAILABLE',
  );

  // 5. Windows Store mode: CUDA 13 Toolkit + cuDNN 9 + verified Turing+ GPU ready -> allowed.
  let storeReadyCheck = null;
  const storeReadyHarness = createServiceHarness({
    distributionMode: { distributionMode: 'store', isStoreBuild: true, allowsRuntimeCodeDownload: false },
    getSystemCudaStatus: async () => ({
      driver: { available: true, driverVersion: '580.65', maxCudaMajor: 13, computeCapability: '8.9', gpuName: 'RTX 4070' },
      cuda13: { version: '13.5', binDir: 'C:\\CUDA\\v13.5\\bin' },
      cudnn9: { found: true, cudaMajor: 13, binDir: 'C:\\CUDNN\\v9\\bin\\13.5' },
      backends: { parakeetGpu: { ready: true, binDirs: ['C:\\CUDA\\v13.5\\bin', 'C:\\CUDNN\\v9\\bin\\13.5'] } },
    }),
    setupParakeetImplementation: async (opts) => {
      storeReadyCheck = opts.checkDeviceEligibility;
      return { ok: true, engine: 'parakeet', status: 'ready' };
    },
  });
  await registerHandlers(storeReadyHarness)['setup-transcription-engine']({}, { engine: 'parakeet', device: 'cuda' });
  await storeReadyCheck({ device: 'cuda', platform: 'win32', arch: 'x64' });
});

test('Parakeet admission forwards cancelSignal and aborts before probing when cancelled mid-verification', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const request = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: process.platform, arch: process.arch, osRelease: '24.0.0',
  }).request;
  const meeting = {
    id: 'parakeet-cancel-during-hash',
    audioPath: '/tmp/avanevis-test/recordings/cancel-hash.opus',
    transcriptPath: '/tmp/avanevis-test/recordings/cancel-hash.md',
    transcriptionRequest: { ...request },
  };
  let seenSignal = null;
  let probes = 0;
  const controller = new AbortController();
  const harness = createServiceHarness({
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup')
        ? meeting
        : action((proc) => proc, { signal: controller.signal })
    ),
    getGuidedDiarizationStatusForJob: async () => null,
    getParakeetStatusForJob: async (opts) => {
      seenSignal = opts.cancelSignal;
      controller.abort(new Error('cancelled-mid-admission'));
      return {
        status: 'ready',
        artifactRevision: request.artifactRevision,
        runtimeLockId: request.runtimeLockId,
      };
    },
    probeParakeetRuntime: async () => {
      probes += 1;
      return { deviceAvailable: true, device: 'cuda' };
    },
    runParakeetProcessForJob: async () => {
      throw new Error('must not spawn transcriber after admission abort');
    },
  });

  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  await assert.rejects(harness.computeQueue.runNext(), /cancelled-mid-admission/);
  await assert.rejects(job, /cancelled-mid-admission/);
  assert.equal(seenSignal, controller.signal);
  assert.equal(probes, 0);
});

test('ordinary Parakeet production path skips redundant standalone probe and re-probes after failure or invalidation', async (t) => {
  const fs = require('node:fs');
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-probe-opt-'));
  const recordingsDir = path.join(rootDir, 'recordings');
  const runtimeDir = path.join(rootDir, 'runtime');
  fs.mkdirSync(recordingsDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const request = hostParakeetRequest();
  const device = request.adapterId.includes('metal') ? 'metal' : 'cpu';
  const computeType = device === 'cpu' ? 'int8' : (device === 'metal' ? 'bfloat16' : 'float32');
  const audioPath = path.join(recordingsDir, 'm.wav');
  const transcriptPath = path.join(recordingsDir, 'm.md');
  fs.writeFileSync(audioPath, 'RIFF', 'utf8');
  fs.writeFileSync(transcriptPath, '# pending\n', 'utf8');

  const meeting = {
    id: 'probe-opt-meeting',
    audioPath,
    transcriptPath,
    transcriptionStatus: 'pending',
    transcriptionRequest: { ...request },
  };

  const spawnedBootstrapCalls = [];
  const harness = createServiceHarness({
    app: { getPath: () => rootDir, isPackaged: false },
    getRecordingsDir: () => recordingsDir,
    fs,
    pythonConfig: { backendPath: rootDir, pythonExe: process.execPath, ffmpegPath: 'ffmpeg' },
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup') ? meeting : action((proc) => proc, { signal: undefined })
    ),
    getGuidedDiarizationStatusForJob: async () => null,
    getParakeetStatusForJob: async () => ({
      status: 'ready',
      artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId,
      runtimeDir,
    }),
    spawnParakeetPython: (args) => {
      spawnedBootstrapCalls.push(args);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      queueMicrotask(() => {
        const outputIdx = args.indexOf('--output');
        const candidatePath = outputIdx >= 0 ? args[outputIdx + 1] : '';
        if (candidatePath) {
          fs.writeFileSync(candidatePath, '# Meeting Transcription\n\n## Transcript\n\nhello\n', 'utf8');
          proc.stdout.emit('data', Buffer.from(JSON.stringify({
            text: 'hello',
            segments: [{ start: 0, end: 1, text: 'hello' }],
            duration: 1,
            engine: 'parakeet',
            device,
            computeType,
            language: 'en',
            modelId: request.modelId,
            boundaryPolicy: request.boundaryPolicy,
            adapterId: request.adapterId,
            artifactRevision: request.artifactRevision,
            runtimeLockId: request.runtimeLockId,
            output_file: candidatePath,
          })));
        } else {
          proc.stdout.emit('data', Buffer.from(JSON.stringify({ device, deviceAvailable: true })));
        }
        proc.emit('close', 0);
      });
      return proc;
    },
    commitTranscriptionAttempt: async () => ({ ...meeting, transcriptionStatus: 'completed' }),
  });

  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  await harness.computeQueue.runNext();
  await job;

  // Ordinary production path launches ONLY the transcriber child (no redundant --probe-device/--probe-cpu child).
  assert.equal(spawnedBootstrapCalls.length, 1);
  assert.equal(spawnedBootstrapCalls[0].includes('--run-module'), true);
  assert.equal(spawnedBootstrapCalls[0].includes('--probe-device'), false);
  assert.equal(spawnedBootstrapCalls[0].includes('--probe-cpu'), false);
});

test('H5: main-owned Parakeet decode temp dir is removed on forced termination and jailed startup cleanup skips symlinks', async (t) => {
  const fs = require('node:fs');
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-h5-root-'));
  const fakeTmpDir = path.join(rootDir, 'tmp');
  const recordingsDir = path.join(rootDir, 'recordings');
  const runtimeDir = path.join(rootDir, 'runtime');
  fs.mkdirSync(fakeTmpDir, { recursive: true });
  fs.mkdirSync(recordingsDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const request = hostParakeetRequest();
  const audioPath = path.join(recordingsDir, 'm.wav');
  const transcriptPath = path.join(recordingsDir, 'm.md');
  fs.writeFileSync(audioPath, 'RIFF', 'utf8');
  fs.writeFileSync(transcriptPath, '# pending\n', 'utf8');

  const meeting = {
    id: 'h5-kill-meeting',
    date: '2026-07-09T23:30:05.123456',
    audioPath,
    transcriptPath,
    transcriptionStatus: 'pending',
    transcriptionRequest: { ...request },
  };

  let observedDecodeDir = null;
  const harness = createServiceHarness({
    app: { getPath: () => rootDir, isPackaged: false },
    getRecordingsDir: () => recordingsDir,
    fs,
    os: { ...os, tmpdir: () => fakeTmpDir },
    pythonConfig: { backendPath: rootDir, pythonExe: process.execPath, ffmpegPath: 'ffmpeg' },
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup') ? meeting : action((proc) => proc, { signal: undefined })
    ),
    getGuidedDiarizationStatusForJob: async () => null,
    getParakeetStatusForJob: async () => ({
      status: 'ready',
      artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId,
      runtimeDir,
    }),
    spawnParakeetPython: (args) => {
      const idx = args.indexOf('--decode-temp-dir');
      assert.ok(idx >= 0, 'expected --decode-temp-dir arg');
      assert.ok(args.includes('--recorded-at=2026-07-09T23:30:05.123456'));
      observedDecodeDir = args[idx + 1];
      // Simulate child writing a large decoded WAV and then dying abruptly (SIGKILL).
      fs.writeFileSync(path.join(observedDecodeDir, 'decoded_16k_mono.wav'), 'fake-wav-bytes', 'utf8');
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      queueMicrotask(() => {
        proc.stderr.emit('data', Buffer.from('killed\n'));
        proc.emit('close', 137);
      });
      return proc;
    },
    failTranscriptionAttempt: async () => ({ ...meeting, transcriptionStatus: 'failed' }),
  });

  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  const jobOutcome = job.then(() => ({ ok: true }), (error) => ({ ok: false, error }));
  await harness.computeQueue.runNext().catch(() => {});
  const settled = await jobOutcome;
  assert.equal(settled.ok, false);
  assert.ok(observedDecodeDir);
  assert.equal(fs.existsSync(observedDecodeDir), false, 'decode temp dir must be deleted after child close');

  // Startup cleanup: removes stale avanevis-parakeet-decode-* dirs, leaves unrelated dirs and symlinks alone.
  const staleDir = path.join(fakeTmpDir, 'avanevis-parakeet-decode-stale123');
  const keepDir = path.join(fakeTmpDir, 'unrelated-dir');
  const outsideTarget = path.join(rootDir, 'outside-target');
  const symlinkDir = path.join(fakeTmpDir, 'avanevis-parakeet-decode-symlink');
  fs.mkdirSync(staleDir, { recursive: true });
  fs.writeFileSync(path.join(staleDir, 'decoded_16k_mono.wav'), 'stale', 'utf8');
  fs.mkdirSync(keepDir, { recursive: true });
  fs.mkdirSync(outsideTarget, { recursive: true });
  fs.writeFileSync(path.join(outsideTarget, 'important.txt'), 'keep', 'utf8');
  fs.symlinkSync(outsideTarget, symlinkDir, 'dir');

  const cleanupResult = await harness.service.cleanupParakeetDecodeTempDirs();
  assert.equal(fs.existsSync(staleDir), false, 'stale decode dir must be removed');
  assert.equal(fs.existsSync(keepDir), true, 'unrelated temp dir must be untouched');
  assert.equal(fs.existsSync(symlinkDir), true, 'symlink must not be followed or deleted');
  assert.equal(fs.existsSync(path.join(outsideTarget, 'important.txt')), true, 'symlink target must remain intact');
  assert.equal(cleanupResult.removed.length, 1);
});

test('startup removes temp folders of killed Python children from earlier sessions only', async (t) => {
  const fs = require('node:fs');
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-python-temp-test-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const fakeTmpDir = path.join(rootDir, 'tmp');
  fs.mkdirSync(fakeTmpDir);
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const makeDir = (name, old) => {
    const dir = path.join(fakeTmpDir, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'chunk-1.prompt.txt'), 'transcript text', 'utf8');
    if (old) fs.utimesSync(dir, yesterday, yesterday);
    return dir;
  };
  const stale = ['summary', 'qa-cli', 'diarization', 'guided-diarization'].map((kind) => makeDir(`avanevis-${kind}-old1`, true));
  const current = makeDir('avanevis-summary-live', false);
  const unrelated = makeDir('avanevis-other-old', true);

  const harness = createServiceHarness({
    app: { getPath: () => rootDir, isPackaged: false },
    getRecordingsDir: () => rootDir,
    fs,
    os: { ...os, tmpdir: () => fakeTmpDir },
  });
  const result = await harness.service.cleanupParakeetDecodeTempDirs();
  assert.equal(result.removed.length, stale.length);
  assert.deepEqual(stale.filter((dir) => fs.existsSync(dir)), []);
  assert.equal(fs.existsSync(current), true);
  assert.equal(fs.existsSync(unrelated), true);
});

test('M12: Parakeet probe cache invalidates when CUDA status changes between guided jobs', async (t) => {
  const fs = require('node:fs');
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const origArch = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
  t.after(() => {
    if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
    if (origArch) Object.defineProperty(process, 'arch', origArch);
  });

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-m12-cuda-'));
  const recordingsDir = path.join(rootDir, 'recordings');
  const runtimeDir = path.join(rootDir, 'runtime');
  fs.mkdirSync(recordingsDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const cudaRequest = resolveTranscriptionRequest(
    { engine: 'parakeet', language: 'auto', device: 'cuda' },
    { platform: 'linux', arch: 'x64', osRelease: '6.8.0' },
  ).request;
  let driverVersion = '580.65.06';
  let probeCalls = 0;

  const audioPath = path.join(recordingsDir, 'm12.wav');
  const transcriptPath = path.join(recordingsDir, 'm12.md');
  fs.writeFileSync(audioPath, 'RIFF', 'utf8');
  fs.writeFileSync(transcriptPath, '# pending\n', 'utf8');
  const meeting = {
    id: 'm12-guided',
    audioPath,
    transcriptPath,
    transcriptionStatus: 'pending',
    transcriptionRequest: { ...cudaRequest },
  };

  const harness2 = createServiceHarness({
    app: { getPath: () => rootDir, isPackaged: false },
    getRecordingsDir: () => recordingsDir,
    fs,
    pythonConfig: { backendPath: rootDir, pythonExe: process.execPath, ffmpegPath: 'ffmpeg' },
    getCachedCudaStatus: () => ({ available: true, driverVersion, cudaMajor: 13, checkedAt: 100 }),
    getSystemCudaStatus: async () => ({
      overallStatus: 'ready',
      driver: { version: driverVersion },
      cuda13: { version: '13.5' },
      cudnn9: { found: true },
      backends: { parakeetGpu: { ready: true } },
    }),
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup') ? meeting : action((proc) => proc, { signal: undefined })
    ),
    getGuidedDiarizationStatusForJob: async () => ({
      engine: 'speakrs',
      modelRef: 'speakrs-community1-vbx',
      requiredDevice: 'cuda',
    }),
    runParakeetDiarizationProcessForJob: async () => {
      const err = new Error('stop-after-probe');
      err.parakeetStage = 'admission';
      throw err;
    },
    getParakeetStatusForJob: async () => ({
      status: 'ready',
      artifactRevision: cudaRequest.artifactRevision,
      runtimeLockId: cudaRequest.runtimeLockId,
      runtimeDir,
    }),
    spawnParakeetPython: (args) => {
      if (args.includes('--probe-device')) {
        probeCalls += 1;
      }
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      queueMicrotask(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({ device: 'cuda', deviceAvailable: true })));
        proc.emit('close', 0);
      });
      return proc;
    },
    failTranscriptionAttempt: async () => ({ ...meeting, transcriptionStatus: 'failed' }),
  });

  // 1st guided admission probes live (probeCalls -> 1).
  const j1 = harness2.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request: cudaRequest });
  const o1 = j1.then(() => true, () => false);
  await harness2.computeQueue.runNext().catch(() => {});
  await o1;
  assert.equal(probeCalls, 1);

  // 2nd guided admission with identical CUDA fingerprint hits cache (probeCalls stays 1).
  const j2 = harness2.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request: cudaRequest });
  const o2 = j2.then(() => true, () => false);
  await harness2.computeQueue.runNext().catch(() => {});
  await o2;
  assert.equal(probeCalls, 1);

  // 3rd guided admission after driver/CUDA status changes MUST miss cache and re-probe (probeCalls -> 2)!
  driverVersion = '585.00.00';
  const j3 = harness2.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request: cudaRequest });
  const o3 = j3.then(() => true, () => false);
  await harness2.computeQueue.runNext().catch(() => {});
  await o3;
  assert.equal(probeCalls, 2, 'CUDA status change must invalidate guided Parakeet probe cache');

  // 4th guided admission after explicit invalidateParakeetProbeCache() MUST also re-probe (probeCalls -> 3)!
  harness2.service.invalidateParakeetProbeCache();
  const j4 = harness2.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request: cudaRequest });
  const o4 = j4.then(() => true, () => false);
  await harness2.computeQueue.runNext().catch(() => {});
  await o4;
  assert.equal(probeCalls, 3);
});

test('M3: cleanupParakeetDecodeTempDirs cleans all three prefixes under userData/temp/parakeet and legacy tmpdir without following symlinks', async (t) => {
  const fs = require('node:fs');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-m3-userdata-'));
  const targetOutside = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-m3-outside-'));
  // Its own temp folder: the clean-up would also take the folders of an app that runs on this computer.
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-m3-temp-'));
  const parakeetRoot = path.join(userDataDir, 'temp', 'parakeet');
  fs.mkdirSync(parakeetRoot, { recursive: true });
  t.after(() => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(targetOutside, { recursive: true, force: true });
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const d1 = fs.mkdtempSync(path.join(parakeetRoot, 'avanevis-parakeet-decode-'));
  const d2 = fs.mkdtempSync(path.join(parakeetRoot, 'avanevis-parakeet-guided-audio-'));
  const d3 = fs.mkdtempSync(path.join(parakeetRoot, 'avanevis-parakeet-turns-'));
  const unrelated = fs.mkdtempSync(path.join(parakeetRoot, 'keep-other-'));
  const symlinkDir = path.join(parakeetRoot, 'avanevis-parakeet-decode-symlink');
  fs.symlinkSync(targetOutside, symlinkDir);
  const sentinelOutside = path.join(targetOutside, 'keep.txt');
  fs.writeFileSync(sentinelOutside, 'preserve', 'utf8');

  // Also seed a legacy stale dir in the temp folder of the system.
  const legacyDir = fs.mkdtempSync(path.join(tempRoot, 'avanevis-parakeet-turns-'));

  const harness = createServiceHarness({
    app: { getPath: () => userDataDir, isPackaged: false },
    fs,
    os: { ...os, tmpdir: () => tempRoot },
  });

  const result = await harness.service.cleanupParakeetDecodeTempDirs();
  assert.equal(fs.existsSync(d1), false, 'decode temp dir under userData should be removed');
  assert.equal(fs.existsSync(d2), false, 'guided-audio temp dir under userData should be removed');
  assert.equal(fs.existsSync(d3), false, 'turns temp dir under userData should be removed');
  assert.equal(fs.existsSync(legacyDir), false, 'legacy turns temp dir in os.tmpdir should be removed');
  assert.equal(fs.existsSync(unrelated), true, 'unrelated dir must be preserved');
  assert.equal(fs.existsSync(sentinelOutside), true, 'symlink target must never be deleted');
  assert.ok(result.removed.length >= 4);
});

test('L5: guided GPU job fails fast before Speakrs when probe fails and degrades cleanly when mkdtemp fails', async (t) => {
  const fs = require('node:fs');
  const { getAdapterSpec } = require('../../src/main/transcription-engine-catalog');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-l5-guided-'));
  const recordingsDir = path.join(userDataDir, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));

  const audioPath = path.join(recordingsDir, 'l5.opus');
  const transcriptPath = path.join(recordingsDir, 'l5.md');
  fs.writeFileSync(audioPath, 'OggS', 'utf8');
  fs.writeFileSync(transcriptPath, '# pending\n', 'utf8');

  const request = hostParakeetRequest();
  const spec = getAdapterSpec(request.adapterId);
  const meeting = {
    id: 'l5-meeting',
    audioPath,
    transcriptPath,
    transcriptionStatus: 'pending',
    transcriptionRequest: { ...request },
  };

  // 1. Guided job with unavailable GPU/device must fail fast BEFORE calling Speakrs.
  let speakrsCalled = 0;
  const failFastHarness = createServiceHarness({
    app: { getPath: () => userDataDir, isPackaged: false },
    getRecordingsDir: () => recordingsDir,
    fs,
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup') ? meeting : action((proc) => proc, { signal: undefined })
    ),
    getGuidedDiarizationStatusForJob: async () => ({
      engine: 'speakrs',
      modelRef: 'speakrs-community1-vbx',
      requiredDevice: spec.device === 'metal' ? 'coreml' : 'cuda',
    }),
    getParakeetStatusForJob: async () => ({
      status: 'ready',
      artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId,
    }),
    probeParakeetRuntime: async () => ({ deviceAvailable: false, device: 'none' }),
    runParakeetDiarizationProcessForJob: async () => {
      speakrsCalled += 1;
      return { hasUsableWindows: true, speakerSegments: [] };
    },
    failTranscriptionAttempt: async () => ({ ...meeting, transcriptionStatus: 'failed' }),
  });

  const ffJob = failFastHarness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  await assert.rejects(failFastHarness.computeQueue.runNext(), (err) => err && (err.code === 'PARAKEET_GPU_UNAVAILABLE' || err.code === 'PARAKEET_RUNTIME_INVALID'));
  await assert.rejects(ffJob, (err) => err && (err.code === 'PARAKEET_GPU_UNAVAILABLE' || err.code === 'PARAKEET_RUNTIME_INVALID'));
  assert.equal(speakrsCalled, 0, 'Speakrs must not run when pre-diarization admission fails');

  // 2. When turns mkdtemp fails in guided mode, job degrades cleanly to full-recording Parakeet.
  let fallbackCalls = 0;
  const flakyFs = {
    ...fs,
    existsSync: fs.existsSync.bind(fs),
    promises: {
      ...fs.promises,
      mkdtemp: async (prefix) => {
        if (String(prefix).includes('avanevis-parakeet-turns-')) {
          const err = new Error('ENOSPC: no space left on device');
          err.code = 'ENOSPC';
          throw err;
        }
        return fs.promises.mkdtemp(prefix);
      },
    },
  };
  const fallbackHarness = createServiceHarness({
    app: { getPath: () => userDataDir, isPackaged: false },
    getRecordingsDir: () => recordingsDir,
    fs: flakyFs,
    runWallClockComputeAction: async ({ label, action }) => (
      String(label).startsWith('Meeting lookup') ? meeting : action((proc) => proc, { signal: undefined })
    ),
    getGuidedDiarizationStatusForJob: async () => ({
      engine: 'speakrs',
      modelRef: 'speakrs-community1-vbx',
      requiredDevice: spec.device === 'metal' ? 'coreml' : 'cuda',
    }),
    getParakeetStatusForJob: async () => ({
      status: 'ready',
      artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId,
    }),
    probeParakeetRuntime: async () => ({ deviceAvailable: true, device: spec.device }),
    runParakeetDiarizationProcessForJob: async () => ({
      hasUsableWindows: true,
      speakerSegments: [{ start: 0, end: 1, speaker: 'SPEAKER_00' }],
    }),
    runParakeetProcessForJob: async ({ candidatePath, speakerTurnsPath }) => {
      assert.equal(speakerTurnsPath, null, 'fallback run must be unguided');
      fallbackCalls += 1;
      fs.writeFileSync(candidatePath, '# Audio Transcript\n\n## Transcript\n\nFallback ok\n', 'utf8');
      return {
        text: 'Fallback ok',
        segments: [{ start: 0, end: 1, text: 'Fallback ok' }],
        duration: 1,
        engine: 'parakeet',
        device: spec.device,
        computeType: spec.executionPrecision || 'float32',
        language: 'en',
        modelId: request.modelId,
        boundaryPolicy: request.boundaryPolicy,
        adapterId: request.adapterId,
        artifactRevision: request.artifactRevision,
        runtimeLockId: request.runtimeLockId,
        output_file: candidatePath,
      };
    },
    commitTranscriptionAttempt: async () => ({ ...meeting, transcriptionStatus: 'completed' }),
  });

  const fbJob = fallbackHarness.service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });
  await fallbackHarness.computeQueue.runNext();
  await fbJob;
  assert.equal(fallbackCalls, 1, 'guided turns mkdtemp failure must degrade cleanly to full-recording Parakeet');
});

test('finalizeRecordingTranscription with skipTranscription: true persists audio-only meeting without auto-queuing or startup auto-resume', async () => {
  const writtenFiles = new Map();
  const addedMeetings = [];
  const placeholderCalls = [];

  const harness = createServiceHarness({
    fs: {
      ...createMinimalFs(),
      promises: {
        ...createMinimalFs().promises,
        writeFile: async (filePath, content) => {
          writtenFiles.set(filePath, content);
        },
        rename: async (from, to) => {
          writtenFiles.set(to, writtenFiles.get(from));
          writtenFiles.delete(from);
        },
      },
    },
    buildTranscriptionPlaceholderMarkdown: (opts) => {
      placeholderCalls.push(opts);
      return '# Recording Awaiting Transcription\n\nThe recording was saved successfully, but a transcript is not available yet.\n';
    },
    addMeetingToHistory: async (payload) => {
      // Mirror backend/meeting_manager.py:390: attaching a transcriptionRequest
      // always forces transcriptionStatus back to 'pending', so audio-only saves
      // must omit transcriptionRequest.
      const saved = {
        id: 'meeting_audio_only_1',
        title: payload.title || 'Audio Only Recording',
        audioPath: payload.audioPath,
        transcriptPath: payload.transcriptPath,
        duration: payload.duration,
        language: payload.language,
        model: payload.model,
        transcriptionStatus: payload.transcriptionRequest ? 'pending' : payload.transcriptionStatus,
        transcriptionError: payload.transcriptionError,
        ...(payload.transcriptionRequest ? { transcriptionRequest: payload.transcriptionRequest } : {}),
      };
      addedMeetings.push(saved);
      return saved;
    },
    stageTranscriptionRequest: async () => {
      throw new Error('stageTranscriptionRequest must not be called for audio-only recordings');
    },
    listMeetings: async () => addedMeetings.slice(),
  });

  const audioPath = '/tmp/avanevis-test/recordings/meeting_audio_only_1.opus';
  const result = await harness.service.finalizeRecordingTranscription({
    audioPath,
    duration: 42,
    language: 'en',
    transcriptionSelection: { engine: 'parakeet', language: 'en' },
    skipTranscription: true,
  });

  assert.equal(result.success, true);
  assert.equal(result.enqueued, false);
  assert.equal(result.audioOnly, true);
  assert.equal(result.meeting.id, 'meeting_audio_only_1');
  assert.equal(result.meeting.transcriptionStatus, 'failed');
  assert.equal(result.meeting.transcriptionError, 'AUDIO_ONLY_NOT_TRANSCRIBED');
  assert.equal(result.meeting.transcriptionRequest, undefined);
  assert.equal(result.meeting.language, 'en');

  assert.equal(placeholderCalls.length, 1);
  assert.equal(placeholderCalls[0].audioOnly, true);
  assert.equal(writtenFiles.has('/tmp/avanevis-test/recordings/meeting_audio_only_1.md'), true);

  // Must NOT admit any transcription job to the compute queue or Activity queue.
  assert.equal(harness.computeQueue.pendingCount, 0);
  assert.equal(harness.getQueueState().jobs.length, 0);

  // Startup resumePendingTranscriptions must NEVER auto-queue audio-only recordings.
  const resumeResult = await harness.service.resumePendingTranscriptions({ reason: 'startup' });
  assert.equal(resumeResult.enqueuedCount, 0);
  assert.equal(harness.computeQueue.pendingCount, 0);
});

test('finalize keeps a capture audio only when main recorded that choice, even if the renderer forgot it', async () => {
  const saved = [];
  const audioPath = '/tmp/avanevis-test/recordings/meeting_audio_only_2.opus';
  const harness = createServiceHarness({
    isCapturedAudioOnly: (candidate) => candidate === audioPath,
    addMeetingToHistory: async (payload) => {
      saved.push(payload);
      return { id: 'm2', ...payload };
    },
  });
  const result = await harness.service.finalizeRecordingTranscription({
    audioPath, duration: 2, language: 'en', transcriptionSelection: { engine: 'parakeet', language: 'en' },
  });
  assert.equal(result.audioOnly, true);
  assert.equal(result.enqueued, false);
  assert.equal(saved[0].transcriptionStatus, 'failed');
  assert.equal(saved[0].transcriptionError, 'AUDIO_ONLY_NOT_TRANSCRIBED');
  assert.equal('transcriptionRequest' in saved[0], false);
  assert.equal(harness.computeQueue.pendingCount, 0);
});

test('finalize consumes capturedAudioOnly even when skipTranscription is already true', async () => {
  const consumed = [];
  const saved = [];
  const audioPath = '/tmp/avanevis-test/recordings/meeting_audio_only_3.opus';
  const harness = createServiceHarness({
    consumeCapturedAudioOnly: (candidate) => {
      consumed.push(candidate);
      return candidate === audioPath;
    },
    addMeetingToHistory: async (payload) => {
      saved.push(payload);
      return { id: 'm3', ...payload };
    },
  });
  const result = await harness.service.finalizeRecordingTranscription({
    audioPath,
    duration: 2,
    language: 'en',
    transcriptionSelection: { engine: 'parakeet', language: 'en' },
    skipTranscription: true,
  });
  assert.equal(result.audioOnly, true);
  assert.deepEqual(consumed, [audioPath]);
  assert.equal(saved[0].transcriptionError, 'AUDIO_ONLY_NOT_TRANSCRIBED');
});

test('Parakeet IPC handlers safely handle null and non-object options without throwing', async () => {
  const harness = createServiceHarness();
  const handlers = {};
  harness.service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });
  const trustedEvent = { sender: {} };

  for (const badOptions of [null, undefined, 'parakeet', 42]) {
    const statusRes = await handlers['get-transcription-engine-status'](trustedEvent, badOptions);
    assert.equal(statusRes.ok, false);
    assert.equal(statusRes.code, 'UNKNOWN_ENGINE');

    const setupRes = await handlers['setup-transcription-engine'](trustedEvent, badOptions);
    assert.equal(setupRes.ok, false);
    assert.equal(setupRes.code, 'UNKNOWN_ENGINE');

    const cancelRes = await handlers['cancel-transcription-engine-setup'](trustedEvent, badOptions);
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.operationId, null);

    const validateRes = await handlers['validate-transcription-engine'](trustedEvent, badOptions);
    assert.equal(validateRes.ok, false);
    assert.equal(validateRes.code, 'UNKNOWN_ENGINE');

    const removeRes = await handlers['remove-transcription-engine'](trustedEvent, badOptions);
    assert.equal(removeRes.ok, false);
    assert.equal(removeRes.code, 'UNKNOWN_ENGINE');
  }
});

test('get-transcription-engine-status forwards includeStorage: false and returns defensive cached copies', async () => {
  const harness = createServiceHarness();
  const handlers = {};
  harness.service.registerIpc({
    handle(channel, handler) {
      handlers[channel] = handler;
    },
  });
  const trustedEvent = { sender: {} };

  const first = await handlers['get-transcription-engine-status'](trustedEvent, {
    engine: 'parakeet',
    includeStorage: false,
  });
  assert.equal(first.ok, true);
  assert.equal('storageBytes' in first, false);

  first.status = 'mutated';
  const second = await handlers['get-transcription-engine-status'](trustedEvent, {
    engine: 'parakeet',
    includeStorage: false,
  });
  assert.equal(second.ok, true);
  assert.notEqual(second.status, 'mutated');
  assert.equal('storageBytes' in second, false);

  const withStorage = await handlers['get-transcription-engine-status'](trustedEvent, {
    engine: 'parakeet',
  });
  assert.equal(withStorage.ok, true);
  assert.equal(typeof withStorage.storageBytes, 'number');
});

test('a failed audio-only save keeps the choice, so finalizing again still does not transcribe', async () => {
  const audioPath = '/tmp/avanevis-test/recordings/meeting_audio_only_4.opus';
  const captured = new Set([audioPath]);
  const saved = [];
  let saves = 0;
  const harness = createServiceHarness({
    isCapturedAudioOnly: (candidate) => captured.has(candidate),
    consumeCapturedAudioOnly: (candidate) => captured.delete(candidate),
    addMeetingToHistory: async (payload) => {
      saves += 1;
      if (saves === 1) {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      saved.push(payload);
      return { id: 'm4', ...payload };
    },
  });
  const options = {
    audioPath, duration: 2, language: 'en', transcriptionSelection: { engine: 'parakeet', language: 'en' },
  };

  const failed = await harness.service.finalizeRecordingTranscription(options);
  assert.equal(failed.code, 'ENOSPC');
  assert.equal(captured.has(audioPath), true);

  const retried = await harness.service.finalizeRecordingTranscription(options);
  assert.equal(retried.audioOnly, true);
  assert.equal(saved[0].transcriptionError, 'AUDIO_ONLY_NOT_TRANSCRIBED');
  assert.equal(harness.computeQueue.pendingCount, 0);
  assert.equal(captured.size, 0);
});

test('a Settings status check reads the disk again and refreshes what passive checks see', async (t) => {
  const userDataDir = realFs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-status-cache-'));
  t.after(() => realFs.rmSync(userDataDir, { recursive: true, force: true }));
  const harness = createServiceHarness({ app: { getPath: () => userDataDir, isPackaged: false } });
  const handlers = {};
  harness.service.registerIpc({ handle: (channel, handler) => { handlers[channel] = handler; } });
  const readStatus = (extra = {}) => handlers['get-transcription-engine-status'](
    { sender: {} },
    { engine: 'parakeet', ...extra },
  );

  assert.equal((await readStatus({ includeStorage: false })).legacyV2Installed, false);
  // Changed outside the app: nothing here invalidates the cache.
  realFs.mkdirSync(path.join(userDataDir, 'ai-addons', 'models', 'transcription', 'parakeet', '8ae155301e23d820d82aa60d24817c900e69e487'), { recursive: true });

  assert.equal((await readStatus({ includeStorage: false })).legacyV2Installed, false, 'passive checks stay cached');
  assert.equal((await readStatus()).legacyV2Installed, true, 'Recheck and Settings must not return the cached answer');
  assert.equal((await readStatus({ includeStorage: false })).legacyV2Installed, true);
});

const SAVED_REPLACEMENT = { speakerNameCount: 3, textEdited: true, textReadable: true, stamp: 'stamp-1' };
const TRANSCRIBED_MEETING = { ...SLICE_A_LEGACY_MEETING, language: 'en', transcriptionStatus: 'completed' };

test('Retry of a recording with speaker names or edited text asks first and starts only for the state that was shown', async () => {
  const meeting = { ...TRANSCRIBED_MEETING, transcriptReplacement: { ...SAVED_REPLACEMENT } };
  const harness = createRetryHarness(meeting);
  const handlers = registerHandlers(harness);
  const retry = (options) => handlers['retry-transcription']({}, { meetingId: meeting.id, ...options });

  const refusal = {
    success: false, code: 'REPLACEMENT_NOT_CONFIRMED',
    replacement: { speakerNameCount: 3, textEdited: true, textMayBeEdited: false, textMissing: false, stamp: 'stamp-1' },
  };
  assert.deepEqual(await retry(), refusal);
  assert.deepEqual(await retry({ replacementStamp: 'stamp-of-another-state' }), refusal);
  assert.deepEqual(await retry({ replacementStamp: true }), refusal);
  assert.equal(harness.stagedRequests.length, 0, 'the question must come before anything is saved');
  assert.equal(harness.getQueueState().jobs.length, 0);

  meeting.transcriptReplacement = { ...SAVED_REPLACEMENT, speakerNameCount: 1, textEdited: false, stamp: 'stamp-2' };
  assert.deepEqual((await retry({ replacementStamp: 'stamp-1' })).replacement, { speakerNameCount: 1, textEdited: false, textMayBeEdited: false, textMissing: false, stamp: 'stamp-2' });

  await settleAdmitted(harness, retry({ replacementStamp: 'stamp-2' }));
  assert.equal(harness.stagedRequests.length, 1);
});

test('Retry asks too when nobody can tell whether the text was edited, and says that it is not known', async () => {
  const replacement = { speakerNameCount: 0, textEdited: false, textMayBeEdited: true, textMissing: false, stamp: 'stamp-3' };
  const harness = createRetryHarness({ ...TRANSCRIBED_MEETING, transcriptReplacement: { ...replacement, textReadable: true } });
  const retry = (options) => registerHandlers(harness)['retry-transcription']({}, { meetingId: TRANSCRIBED_MEETING.id, ...options });
  assert.deepEqual(await retry(), { success: false, code: 'REPLACEMENT_NOT_CONFIRMED', replacement });
  assert.equal(harness.stagedRequests.length, 0);
  await settleAdmitted(harness, retry({ replacementStamp: 'stamp-3' }));
});

test('a failed Retry of a finished recording asks again, a recording with nothing to lose never does', async () => {
  const failed = createRetryHarness({ ...TRANSCRIBED_MEETING, transcriptionStatus: 'failed', transcriptReplacement: { ...SAVED_REPLACEMENT, textEdited: false } });
  const reply = await registerHandlers(failed)['retry-transcription']({}, { meetingId: TRANSCRIBED_MEETING.id });
  assert.equal(reply.code, 'REPLACEMENT_NOT_CONFIRMED');

  for (const transcriptionStatus of ['failed', 'pending', 'completed']) {
    const harness = createRetryHarness({
      ...TRANSCRIBED_MEETING, transcriptionStatus,
      transcriptReplacement: { speakerNameCount: 0, textEdited: false, textReadable: true, stamp: 'nothing' },
    });
    await settleAdmitted(harness, registerHandlers(harness)['retry-transcription']({}, { meetingId: TRANSCRIBED_MEETING.id }));
  }
});

test('Retry starts nothing while the saved transcript cannot be read', async () => {
  const harness = createRetryHarness({
    ...TRANSCRIBED_MEETING, transcriptReplacement: { ...SAVED_REPLACEMENT, speakerNameCount: 0, textEdited: false, textReadable: false },
  });
  const reply = await registerHandlers(harness)['retry-transcription']({}, { meetingId: TRANSCRIBED_MEETING.id, replacementStamp: 'stamp-1' });
  assert.deepEqual([reply.success, reply.code], [false, 'TRANSCRIPT_NOT_READABLE']);
  assert.match(reply.error, /Couldn’t read the saved transcript/);
  assert.equal(harness.stagedRequests.length, 0);
});

test('Retry says that the transcript file is missing and goes on only after a yes', async () => {
  const replacement = { speakerNameCount: 0, textEdited: false, textMayBeEdited: false, textMissing: true, stamp: 'gone' };
  const meeting = { ...TRANSCRIBED_MEETING, transcriptReplacement: { ...replacement, textReadable: true } };
  const harness = createRetryHarness(meeting, {
    assertSafeExistingTranscriptPath: () => { throw new Error('Meeting transcript file was not found.'); },
  });
  const retry = (options) => registerHandlers(harness)['retry-transcription']({}, { meetingId: meeting.id, ...options });
  assert.deepEqual(await retry(), { success: false, code: 'REPLACEMENT_NOT_CONFIRMED', replacement });
  assert.deepEqual(await retry({ replacementStamp: 'another' }), { success: false, code: 'REPLACEMENT_NOT_CONFIRMED', replacement });
  assert.equal(harness.stagedRequests.length, 0);
  // A file that is not found without being certainly gone keeps the refusal, whatever the page sends.
  meeting.transcriptReplacement = { ...replacement, textMissing: false, textReadable: false };
  await assert.rejects(retry({ replacementStamp: 'gone' }), /transcript file was not found/);
  assert.equal(harness.stagedRequests.length, 0);
  meeting.transcriptReplacement = { ...replacement, textReadable: true };
  await settleAdmitted(harness, retry({ replacementStamp: 'gone' }));
  assert.equal(harness.stagedRequests.length, 1);
});

test('Retry asks Python what would be lost with the lookup it already makes', async () => {
  const spawned = [];
  const harness = createServiceHarness({
    runWallClockComputeAction: async ({ action }) => action((proc) => proc, { signal: undefined }),
    spawnTrackedPython: (args) => {
      spawned.push(args);
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      queueMicrotask(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({ ...TRANSCRIBED_MEETING, transcriptReplacement: SAVED_REPLACEMENT })));
        proc.emit('close', 0);
      });
      return proc;
    },
  });
  const reply = await registerHandlers(harness)['retry-transcription']({}, { meetingId: TRANSCRIBED_MEETING.id });
  assert.equal(reply.code, 'REPLACEMENT_NOT_CONFIRMED');
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].slice(-4), ['get', '--with-replacement', '--', TRANSCRIBED_MEETING.id]);
});

test('a waiting recording with speaker names or edited text waits for the user at every start and blocks nothing', async () => {
  const waiting = (id, extra = {}) => ({
    id, audioPath: `/tmp/avanevis-test/recordings/${id}.opus`, transcriptPath: `/tmp/avanevis-test/recordings/${id}.md`,
    transcriptionStatus: 'pending', language: 'en', model: 'small', title: id, ...extra,
  });
  const names = { ai: { diarization: { speakerNames: { 'Speaker 1': 'Mina' } } } };
  const hash = { transcriptionResult: { transcriptHash: `sha256:${'a'.repeat(64)}` } };
  const rows = [waiting('named', names), waiting('edited', hash), waiting('unreadable', hash), waiting('untouched', hash), waiting('old'), waiting('fresh'), waiting('gone', hash), waiting('no-note')];
  const replacements = {
    named: { speakerNameCount: 1, textEdited: false, textReadable: true, stamp: 'n' },
    edited: { speakerNameCount: 0, textEdited: true, textReadable: true, stamp: 'e' },
    unreadable: { speakerNameCount: 0, textEdited: false, textReadable: false, stamp: 'u' },
    untouched: { speakerNameCount: 0, textEdited: false, textReadable: true, stamp: 't' },
    // Its row looks like the one of a new recording, but there is a transcript.
    old: { speakerNameCount: 0, textEdited: false, textMayBeEdited: true, textReadable: true, stamp: 'o' },
    fresh: { speakerNameCount: 0, textEdited: false, textMayBeEdited: false, textReadable: true, stamp: 'f' },
    // Nobody is there to say yes to a transcript file that is missing. A first transcription has none to miss.
    gone: { speakerNameCount: 0, textEdited: false, textReadable: true, textMissing: true, stamp: 'g' },
    'no-note': { speakerNameCount: 0, textEdited: false, textReadable: true, textMissing: true, stamp: 'm' },
  };
  const looked = [];
  const staged = [];
  const harness = createServiceHarness({
    fs: { ...createMinimalFs(), existsSync: () => false },
    listMeetings: async () => rows,
    getParakeetStatusForImport: async () => ({ status: 'ready' }),
    runWallClockComputeAction: async ({ label, meetingId, action }) => {
      if (label !== 'Meeting lookup') return action((proc) => proc, { signal: undefined });
      looked.push(meetingId);
      return { ...rows.find((row) => row.id === meetingId), transcriptReplacement: replacements[meetingId] };
    },
    stageTranscriptionRequest: async (meetingId, request) => {
      staged.push(meetingId);
      return { id: meetingId, transcriptionRequest: { ...request } };
    },
  });

  const first = await harness.service.resumePendingTranscriptions();
  assert.deepEqual(first.meetingIds, ['untouched', 'fresh', 'no-note']);
  assert.deepEqual(first.skipped.map((entry) => [entry.meetingId, entry.code]), [
    ['named', 'TRANSCRIPTION_WAITS_FOR_USER'], ['edited', 'TRANSCRIPTION_WAITS_FOR_USER'], ['unreadable', 'TRANSCRIPTION_WAITS_FOR_USER'],
    ['old', 'TRANSCRIPTION_WAITS_FOR_USER'], ['gone', 'TRANSCRIPTION_WAITS_FOR_USER'],
  ]);
  assert.match(first.skipped.at(-1).error, /transcript file is missing/);
  assert.deepEqual(staged, ['untouched', 'fresh', 'no-note'], 'a held recording stays as it is in the library');
  assert.deepEqual(looked, rows.map((row) => row.id));
  assert.deepEqual(harness.getQueueState().waitingForUser, ['named', 'edited', 'unreadable', 'old', 'gone']);

  const second = await harness.service.resumePendingTranscriptions();
  assert.deepEqual(second.meetingIds, []);
  assert.equal(second.skipped.length, 5);
  harness.computeQueue.rejectAll(new Error('test teardown'));

  // The user answered: the recording no longer waits for them.
  const job = harness.service.admitMeetingTranscriptionJob({ meetingId: 'named', request: hostParakeetRequest() });
  assert.deepEqual(harness.getQueueState().waitingForUser, ['edited', 'unreadable', 'old', 'gone']);
  harness.computeQueue.rejectAll(new Error('test teardown'));
  await assert.rejects(job);
});

test('resumePendingTranscriptions passes the lookup replacement stamp to the resumed job', async (t) => {
  const tmpDir = realFs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-resume-stamp-'));
  t.after(() => realFs.rmSync(tmpDir, { recursive: true, force: true }));
  const recDir = path.join(tmpDir, 'recordings');
  realFs.mkdirSync(recDir, { recursive: true });
  const audioPath = path.join(recDir, 'meeting_fresh.opus');
  const transcriptPath = path.join(recDir, 'meeting_fresh.md');
  realFs.writeFileSync(audioPath, 'audio');
  realFs.writeFileSync(transcriptPath, '# Recording Awaiting Transcription\n');
  const request = hostParakeetRequest();
  const row = {
    ...TRANSCRIBED_MEETING,
    id: 'fresh-resume',
    audioPath,
    transcriptPath,
    transcriptionStatus: 'pending',
    transcriptionRequest: request,
  };
  const commitStamps = [];
  const harness = createServiceHarness({
    ...parakeetChildSeams(request, {
      writeCandidate: async (candidatePath) => {
        await realFs.promises.writeFile(candidatePath, '# Audio Transcript\n\n## Transcript\n\nnew transcript\n', 'utf8');
      },
    }),
    app: { getPath: () => tmpDir, isPackaged: false },
    getRecordingsDir: () => recDir,
    fs: realFs,
    listMeetings: async () => [row],
    getParakeetStatusForImport: async () => ({ status: 'ready' }),
    runWallClockComputeAction: async ({ label, action }) => {
      if (label === 'Meeting lookup') {
        return {
          ...row,
          transcriptReplacement: {
            speakerNameCount: 0, textEdited: false, textMayBeEdited: false, textReadable: true, stamp: 'stamp-fresh-resume',
          },
        };
      }
      return action((proc) => proc, { signal: undefined });
    },
    commitTranscriptionAttempt: async (_meetingId, payload) => {
      commitStamps.push(payload?.replacementStamp ?? null);
      return { ...row, transcriptionStatus: 'completed' };
    },
  });

  const resumed = await harness.service.resumePendingTranscriptions();
  assert.deepEqual(resumed.meetingIds, ['fresh-resume']);
  await harness.computeQueue.flush();
  assert.deepEqual(commitStamps, ['stamp-fresh-resume']);
});

test('a full disk leaves no empty note beside a recording, and the answer says that the disk is full', async (t) => {
  const folder = realFs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-full-disk-'));
  t.after(() => realFs.rmSync(folder, { recursive: true, force: true }));
  const audioPath = path.join(folder, 'recording.opus');
  realFs.writeFileSync(audioPath, 'audio');
  const saved = [];
  const harness = createServiceHarness({
    fs: {
      ...realFs,
      promises: {
        ...realFs.promises,
        writeFile: async (filePath) => {
          await realFs.promises.writeFile(filePath, '');
          throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
        },
      },
    },
    getRecordingsDir: () => folder,
    addMeetingToHistory: async (meeting) => { saved.push(meeting); return { id: 'm1', ...meeting }; },
  });
  const result = await harness.service.finalizeRecordingTranscription({ audioPath, language: 'en' });
  assert.deepEqual([result.success, result.code], [false, 'ENOSPC']);
  assert.deepEqual([realFs.readdirSync(folder), saved], [['recording.opus'], []]);
});

test('two waiting languages keep their requests and run one after the other, also after one that failed', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const build = (engine, language) => resolveTranscriptionRequest({ engine, language }, { platform: process.platform, arch: process.arch }).request;
  const rows = [['fa', 'tinyasr'], ['de', 'parakeet'], ['ja', 'tinyasr']].map(([language, engine]) => ({
    id: language, title: language, audioPath: `/rec/${language}.opus`, transcriptPath: `/rec/${language}.md`, transcriptionStatus: 'pending', language,
    transcriptionRequest: build(engine, language),
  }));
  const failures = [];
  const harness = createServiceHarness({
    listMeetings: async () => rows,
    stageTranscriptionRequest: async () => { throw new Error('a saved request must not be replaced'); },
    runWallClockComputeAction: async ({ label, meetingId, action }) => (String(label).startsWith('Meeting lookup')
      ? rows.find(({ id }) => id === meetingId) : action((child) => child, {})),
    checkAiAddonSetupStatus: async () => null,
    failTranscriptionAttempt: async (id, _attempt, failure) => { failures.push([id, failure]); return rows.find((row) => row.id === id); },
  });
  const resumed = await harness.service.resumePendingTranscriptions();
  assert.deepEqual(resumed.meetingIds, ['fa', 'de', 'ja']);
  assert.deepEqual(harness.getQueueState().jobs.map(({ meetingId, status }) => [meetingId, status]), [['fa', 'queued'], ['de', 'queued'], ['ja', 'queued']]);
  await harness.computeQueue.runNext().catch(() => {});
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  const states = Object.fromEntries(harness.getQueueState().jobs.map(({ meetingId, status }) => [meetingId, status]));
  assert.deepEqual(states, { fa: 'failed', de: 'queued', ja: 'queued' }, 'the next one starts only when the queue gives it its turn');
  assert.equal(failures[0]?.[0], 'fa');
  harness.computeQueue.rejectAll(new Error('test teardown'));
  await new Promise((resolve) => { setTimeout(resolve, 20); });
});

test('resumePendingTranscriptions uses getMeetingMeta per item instead of repeating listMeetings and skips already-completed rows', async () => {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  const build = (engine, language) => resolveTranscriptionRequest({ engine, language }, { platform: process.platform, arch: process.arch }).request;
  const rows = [
    { id: 'm1', title: 'One', audioPath: '/rec/1.opus', transcriptPath: '/rec/1.md', transcriptionStatus: 'pending', language: 'en', transcriptionRequest: build('parakeet', 'en') },
    { id: 'm2', title: 'Two', audioPath: '/rec/2.opus', transcriptPath: '/rec/2.md', transcriptionStatus: 'pending', language: 'en', transcriptionRequest: build('parakeet', 'en') },
  ];
  let listCalls = 0;
  const metaCalls = [];
  const harness = createServiceHarness({
    listMeetings: async () => { listCalls += 1; return rows; },
    getMeetingMeta: async (id) => {
      metaCalls.push(id);
      if (id === 'm2') {
        // Simulate m2 finishing before its turn in the loop.
        return { ...rows[1], transcriptionStatus: 'completed' };
      }
      return rows.find((row) => row.id === id) || null;
    },
    stageTranscriptionRequest: async () => { throw new Error('saved request must not be replaced'); },
    runWallClockComputeAction: async ({ label, meetingId, action }) => (String(label).startsWith('Meeting lookup')
      ? rows.find(({ id }) => id === meetingId) : action((child) => child, {})),
    checkAiAddonSetupStatus: async () => null,
  });
  const resumed = await harness.service.resumePendingTranscriptions();
  assert.equal(listCalls, 1, 'listMeetings is called once for the initial scan, not once per pending item');
  assert.deepEqual(metaCalls, ['m1', 'm2']);
  assert.deepEqual(resumed.meetingIds, ['m1'], 'finished m2 is skipped by fresh getMeetingMeta re-check');
  harness.computeQueue.rejectAll(new Error('test teardown'));
  await new Promise((resolve) => { setTimeout(resolve, 20); });
});

test('transcription queue progress deduplicates unchanged percents, throttles ticks, and gates non-essential pushes on window visibility', async () => {
  const { createQueueJobs } = require('../../src/main/transcription/queue-jobs');
  const { QUEUE_JOB_PHASES, QUEUE_JOB_STATUSES, upsertQueueJob } = require('../../src/main-process-helpers');
  const sent = [];
  let visible = true;
  const queueJobs = createQueueJobs({
    pythonConfig: { backendPath: '/backend' },
    spawnTrackedPython: () => { throw new Error('unexpected spawn'); },
    getBackendModuleArgs: () => [],
    collectPythonProcessOutput: () => ({}),
    sendToRenderer: (channel, payload) => sent.push({ channel, payload }),
    getRecordingsDir: () => '/rec',
    terminateProcessBestEffort: async () => {},
    sanitizeTranscriptionError: (m) => m,
    updateMeetingAiMetadata: async () => null,
    isQuitCommitted: () => false,
    getActiveWallClockJobs: () => [],
    runWallClockComputeAction: async ({ action }) => action(() => {}),
    runParakeetMeetingJob: async () => {},
    runQwen3AsrMeetingJob: async () => {},
    runTinyAsrMeetingJob: async () => {},
    createRetiredWhisperError: () => new Error('retired'),
    snapshotTranscriptionRequest: (r) => r,
    isWindowVisible: () => visible,
  });

  upsertQueueJob(queueJobs.transcriptionQueueState, {
    meetingId: 'm1',
    status: QUEUE_JOB_STATUSES.active,
    phase: QUEUE_JOB_PHASES.transcribing,
    percent: 0,
    attemptId: 'att-1',
  });

  // First numeric update sends lightweight transcription-queue-progress immediately with monotonic seq + attemptId.
  queueJobs.publishTranscriptionJobProgress({ meetingId: 'm1', attemptId: 'att-1', phase: QUEUE_JOB_PHASES.transcribing, percent: 10.2 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, 'transcription-queue-progress');
  assert.deepEqual(sent[0].payload, { meetingId: 'm1', phase: 'transcribing', percent: 10, attemptId: 'att-1', seq: 1 });

  // Duplicate rounded percent emits nothing.
  queueJobs.publishTranscriptionJobProgress({ meetingId: 'm1', attemptId: 'att-1', phase: QUEUE_JOB_PHASES.transcribing, percent: 10.4 });
  assert.equal(sent.length, 1);

  // M5: Mismatched attemptId is dropped without mutating state.
  queueJobs.publishTranscriptionJobProgress({ meetingId: 'm1', attemptId: 'att-stale', phase: QUEUE_JOB_PHASES.transcribing, percent: 99 });
  assert.equal(sent.length, 1);
  assert.equal(queueJobs.transcriptionQueueState.jobsByMeetingId.get('m1').percent, 10);

  // Rapid distinct percent within 100ms is throttled (updates in-memory state immediately, defers push).
  queueJobs.publishTranscriptionJobProgress({ meetingId: 'm1', attemptId: 'att-1', phase: QUEUE_JOB_PHASES.transcribing, percent: 25 });
  assert.equal(sent.length, 1);
  assert.equal(queueJobs.transcriptionQueueState.jobsByMeetingId.get('m1').percent, 25);

  // M6: Phase transition flushes the previous phase's pending final % before publishing the new full queue state.
  queueJobs.publishTranscriptionJobProgress({ meetingId: 'm1', attemptId: 'att-1', phase: QUEUE_JOB_PHASES.persisting, percent: 100 });
  assert.equal(sent.length, 3);
  assert.equal(sent[1].channel, 'transcription-queue-progress');
  assert.deepEqual(sent[1].payload, { meetingId: 'm1', phase: 'transcribing', percent: 25, attemptId: 'att-1', seq: 2 });
  assert.equal(sent[2].channel, 'transcription-queue-state');
  assert.equal(sent[2].payload.seq, 3);
  assert.equal(sent[2].payload.jobs[0].phase, 'persisting');
  assert.equal(sent[2].payload.jobs[0].percent, 100);

  // Hidden window suppresses non-essential progress ticks while keeping in-memory state exact.
  visible = false;
  queueJobs.publishTranscriptionJobProgress({ meetingId: 'm1', attemptId: 'att-1', phase: QUEUE_JOB_PHASES.persisting, percent: 50 });
  assert.equal(sent.length, 3);
  assert.equal(queueJobs.transcriptionQueueState.jobsByMeetingId.get('m1').percent, 50);

  // Phase transitions are NEVER dropped even when hidden.
  queueJobs.publishTranscriptionJobProgress({ meetingId: 'm1', attemptId: 'att-1', phase: QUEUE_JOB_PHASES.completed, percent: 100 });
  assert.equal(sent.length, 4);
  assert.equal(sent[3].channel, 'transcription-queue-state');
  assert.equal(sent[3].payload.seq, 4);

  // M5: Late stderr progress after delete/removal must NEVER recreate a deleted row.
  visible = true;
  await queueJobs.cancelJobForDelete('m1');
  const sentBeforeLateTick = sent.length;
  queueJobs.publishTranscriptionJobProgress({ meetingId: 'm1', attemptId: 'att-1', phase: QUEUE_JOB_PHASES.transcribing, percent: 80 });
  assert.equal(sent.length, sentBeforeLateTick);
  assert.equal(queueJobs.transcriptionQueueState.jobsByMeetingId.has('m1'), false);
});
