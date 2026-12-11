'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');

const { createTranscriptionService } = require('../../src/main/transcription-service');

function withProcess({ platform = process.platform, arch = process.arch }, fn) {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const archDescriptor = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'platform', { configurable: true, value: platform });
  Object.defineProperty(process, 'arch', { configurable: true, value: arch });
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      Object.defineProperty(process, 'platform', platformDescriptor);
      Object.defineProperty(process, 'arch', archDescriptor);
    });
}

function createFakeProcess({ stdoutText = '', stderrText = '', exitCode = 0, hang = false } = {}) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kill = () => {
    proc.killed = true;
    queueMicrotask(() => proc.emit('close', 1));
  };
  if (!hang) {
    queueMicrotask(() => {
      if (stdoutText) {
        proc.stdout.emit('data', Buffer.from(stdoutText));
      }
      if (stderrText) {
        proc.stderr.emit('data', Buffer.from(stderrText));
      }
      proc.emit('close', exitCode);
    });
  }
  return proc;
}

// H-7: Linux Speaker ID admission reads the nvidia-smi driver/GPU reading
// (resolveSummaryCudaStatus), not the managed CUDA 12 runtime.
function readyLinuxDriverStatus(overrides = {}) {
  return {
    feature: 'summary',
    profile: 'cuda13',
    statusCode: 'ready',
    installed: true,
    deviceAvailable: true,
    runtimeLoadable: true,
    missingLibraries: [],
    matchedProfile: 'cuda13',
    gpuName: 'NVIDIA GeForce RTX 4070',
    driverVersion: '620.85.02',
    computeCapability: '8.9',
    error: null,
    ...overrides,
  };
}

function transcriptionJson(overrides = {}) {
  return JSON.stringify({
    text: 'hello',
    segments: [],
    device: 'cuda',
    computeType: 'float16',
    ...overrides,
  });
}

function createLinuxTranscriptionService(overrides = {}) {
  const spawnCalls = [];
  const service = createTranscriptionService({
    app: { getPath: () => '/tmp/avanevis-test', isPackaged: false },
    path,
    fs: {
      promises: {
        readFile: async () => '',
        writeFile: async () => {},
        rm: async () => {},
        mkdtemp: async (prefix) => `${prefix}test`,
        readdir: async () => [],
      },
      existsSync: () => true,
    },
    os,
    pythonConfig: { backendPath: '/tmp/backend', pythonPath: 'python' },
    spawnTrackedPython: (args, options) => {
      spawnCalls.push({ args, env: options && options.env });
      if (typeof overrides.spawnTrackedPython === 'function') {
        return overrides.spawnTrackedPython(args, options);
      }
      return createFakeProcess({ stdoutText: transcriptionJson(), exitCode: 0 });
    },
    getBackendModuleArgs: (moduleName, extra = []) => ['-m', moduleName, ...extra],
    enqueueAiComputeAction: (action) => action(),
    getCachedCudaStatus: () => null,
    buildCudaRuntimeEnv: (env) => env || {},
    getAiAddonRuntimeOptions: () => ({}),
    getDiarizationDependencyEnv: () => ({}),
    getDiarizationCacheEnv: () => ({}),
    getDiarizationDependencySitePackagesPath: () => null,
    collectPythonProcessOutput: () => ({
      getStdout: () => '',
      getStderr: () => '',
      assertStdoutWithinLimit() {},
    }),
    sendToRenderer() {},
    appendSpawnLogBuffer: (buffer, chunk) => `${buffer}${chunk}`,
    appendSpawnJsonStdout: (buffer, data) => `${buffer}${data}`,
    assertTrustedRendererSender() {},
    getRecordingsDir: () => '/tmp/avanevis-test/recordings',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingSegmentsPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    terminateProcessBestEffort: (proc) => { if (proc && typeof proc.kill === 'function') proc.kill(); },
    summarizeDiarizationError: (value) => value,
    sanitizeTranscriptionError: (value) => value,
    buildTranscriptionPlaceholderMarkdown: () => '# pending\n',
    listMeetings: async () => [],
    isQuitCommitted: () => false,
    getActiveWallClockComputeJobs: () => [],
    waitForGpuRuntimeIdle: async () => {},
    hasInFlightGpuRuntimeAction: () => false,
    resolveSummaryCudaStatus: async () => readyLinuxDriverStatus(),
    ...overrides,
    spawnTrackedPython: (args, options) => {
      spawnCalls.push({ args, env: options && options.env });
      if (typeof overrides.spawnTrackedPython === 'function') {
        return overrides.spawnTrackedPython(args, options);
      }
      return createFakeProcess({ stdoutText: transcriptionJson(), exitCode: 0 });
    },
  });
  return { service, spawnCalls };
}

test('Linux guided admission preserves Speakrs integrity failure for fallback metadata', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service } = createLinuxTranscriptionService({
      resolveSummaryCudaStatus: async () => readyLinuxDriverStatus(),
      getAiAddonRuntimeOptions: (extra = {}) => ({ ...extra }),
      checkAiAddonSetupStatus: async () => ({
        features: {
          diarization: {
            status: 'error',
            setupComplete: false,
            engine: 'speakrs',
            modelId: 'speakrs-community1-vbx',
            speakerCount: 'auto',
            error: null,
            runtimeCache: { valid: false, reason: 'Speakrs runtime integrity validation failed.' },
            packCache: { valid: false, reason: 'Speakrs model pack is not installed.' },
          },
        },
      }),
    });

    const status = await service.resolveGuidedDiarizationStatus();

    assert.deepEqual(status, {
      engine: 'speakrs',
      modelId: 'speakrs-community1-vbx',
      modelRef: 'speakrs-community1-vbx',
      requiredDevice: 'cuda',
      error: 'Speakrs runtime integrity validation failed.',
    });
  });
});

// `packCache.reason` / `runtimeCache.reason` are NON-NULL whenever the Speakrs
// artifacts are merely absent — see `checkSpeakrsModelCache` (reason:
// 'Speakrs model pack is not installed.') and `checkSpeakrsRuntimeCache`
// (reason: 'Speakrs ONNX Runtime is not installed. Missing: ...') in
// src/ai-addon/manifest-store.js. A fresh manifest also defaults to
// `engine: 'speakrs'` (normalizeDiarizationSelection in src/ai-addon-state.js).
// Reading those reasons without checking the owning status/`valid` turns "user
// never enabled speaker identification" into a per-meeting failure.
function diarizationFeature(overrides = {}) {
  return {
    features: {
      diarization: {
        status: 'notConfigured',
        setupComplete: false,
        engine: 'speakrs',
        modelId: 'speakrs-community1-vbx',
        speakerCount: 'auto',
        error: null,
        packCache: { valid: false, installed: false, reason: 'Speakrs model pack is not installed.' },
        runtimeCache: { valid: false, installed: false, reason: 'Speakrs ONNX Runtime is not installed.' },
        ...overrides,
      },
    },
  };
}

for (const [platform, arch] of [['linux', 'x64'], ['win32', 'x64'], ['darwin', 'arm64']]) {
  for (const status of ['notConfigured', 'downloading', 'validating']) {
    test(`${platform}/${arch}: '${status}' speaker identification is not a per-meeting failure`, async () => {
      await withProcess({ platform, arch }, async () => {
        const progress = [];
        const { service } = createLinuxTranscriptionService({
          // macOS skips the extracted ORT runtime entirely (skipped/valid).
          checkAiAddonSetupStatus: async () => diarizationFeature({
            status,
            runtimeCache: platform === 'darwin'
              ? { valid: true, skipped: true, reason: null }
              : { valid: false, installed: false, reason: 'Speakrs ONNX Runtime is not installed.' },
          }),
          sendToRenderer: (channel, payload) => {
            if (channel === 'transcription-progress') progress.push(payload);
          },
        });

        assert.equal(await service.resolveGuidedDiarizationStatus(), null);
        assert.deepEqual(progress, []);
      });
    });
  }
}

test('Linux unconfigured speaker identification skips the live NVIDIA GPU probe', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    let cudaResolves = 0;
    const { service } = createLinuxTranscriptionService({
      checkAiAddonSetupStatus: async () => diarizationFeature(),
      resolveSummaryCudaStatus: async () => {
        cudaResolves += 1;
        return readyLinuxDriverStatus();
      },
    });
    assert.equal(await service.resolveGuidedDiarizationStatus(), null);
    assert.equal(cudaResolves, 0);
  });
});

test('Linux pyannote selection stays silently unavailable instead of erroring every meeting', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const progress = [];
    const { service } = createLinuxTranscriptionService({
      checkAiAddonSetupStatus: async () => diarizationFeature({
        engine: 'pyannote',
        modelId: 'pyannote-speaker-diarization-community-1',
      }),
      sendToRenderer: (channel, payload) => {
        if (channel === 'transcription-progress') progress.push(payload);
      },
    });

    // assertLinuxSpeakrsOnlyEngine throws LINUX_PYANNOTE_UNAVAILABLE; pyannote is
    // deliberately hidden on Linux, so that policy gate must not be reported as a
    // recording-level diarization failure.
    assert.equal(await service.resolveGuidedDiarizationStatus(), null);
    assert.deepEqual(progress, []);
  });
});

function linuxParakeetRequest() {
  const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
  return resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
    platform: 'linux', arch: 'x64', osRelease: '',
  }).request;
}

// Parakeet v3 job seams: a ready runtime, a CUDA probe and a successful child.
function parakeetJobOverrides(meeting, request, extra = {}) {
  return {
    getParakeetStatusForJob: () => ({
      status: 'ready', artifactRevision: request.artifactRevision, runtimeLockId: request.runtimeLockId,
    }),
    probeParakeetRuntime: async () => ({ deviceAvailable: true, device: 'cuda' }),
    runParakeetProcessForJob: async ({ candidatePath }) => ({
      text: 'hello', segments: [{ start: 0, end: 1, text: 'hello' }],
      duration: 14, engine: 'parakeet', device: 'cuda', computeType: 'float32',
      language: 'en', modelId: request.modelId, boundaryPolicy: request.boundaryPolicy,
      adapterId: request.adapterId, artifactRevision: request.artifactRevision,
      runtimeLockId: request.runtimeLockId, output_file: candidatePath,
    }),
    commitTranscriptionAttempt: async () => ({
      ...meeting, transcriptionStatus: 'completed', transcriptionDevice: 'cuda',
    }),
    fs: {
      promises: {
        readFile: async () => '# Meeting Transcription\n\n## Transcript\n\nhello',
        writeFile: async () => {}, rm: async () => {}, mkdtemp: async (prefix) => `${prefix}test`,
        readdir: async () => [],
      },
      existsSync: () => true,
    },
    ...extra,
  };
}

test('Linux Speakrs pack failure persists diarization error metadata after an ordinary Parakeet transcript', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const request = linuxParakeetRequest();
    const meeting = {
      id: '20260903_112605',
      title: 'Task 5 fixed2 fallback fixture',
      audioPath: '/tmp/avanevis-test/recordings/meeting_20260903_112605.wav',
      transcriptPath: '/tmp/avanevis-test/recordings/meeting_20260903_112605.md',
      durationSeconds: 14,
      transcriptionRequest: request,
    };
    const aiUpdates = [];
    const { service, spawnCalls } = createLinuxTranscriptionService({
      ...parakeetJobOverrides(meeting, request),
      enqueueAiComputeAction: async (action) => action(),
      updateMeetingAiMetadata: async (meetingId, updates) => {
        aiUpdates.push({ meetingId, updates });
        return {
          ...meeting,
          transcriptionStatus: 'completed',
          transcriptionDevice: 'cuda',
          transcriptionComputeType: 'float16',
          ai: { diarization: updates.diarization },
        };
      },
      checkAiAddonSetupStatus: async () => ({
        features: {
          diarization: {
            status: 'error',
            setupComplete: false,
            engine: 'speakrs',
            modelId: 'speakrs-community1-vbx',
            speakerCount: 'auto',
            error: null,
            runtimeCache: { valid: false, reason: 'Speakrs runtime integrity validation failed.' },
            packCache: { valid: false, reason: 'Speakrs model pack is not installed.' },
          },
        },
      }),
      runWallClockComputeAction: async ({ label, action }) => {
        const text = String(label || '');
        if (text.startsWith('Meeting lookup')) {
          return meeting;
        }
        if (text.startsWith('Meeting status update')) {
          return {
            ...meeting,
            transcriptionStatus: 'completed',
            transcriptionDevice: 'cuda',
            transcriptionComputeType: 'float16',
          };
        }
        return action((proc) => proc, { signal: undefined });
      },
    });

    const result = await service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });

    assert.equal(result.transcriptionDevice || result.device, 'cuda');
    assert.equal(result.diarizationError, 'Speakrs runtime integrity validation failed.');
    assert.equal(aiUpdates.length, 1);
    assert.equal(aiUpdates[0].meetingId, meeting.id);
    assert.equal(aiUpdates[0].updates.diarization.status, 'error');
    assert.equal(aiUpdates[0].updates.diarization.model, 'speakrs-community1-vbx');
    assert.equal(aiUpdates[0].updates.diarization.error, 'Speakrs runtime integrity validation failed.');
    assert.match(String(aiUpdates[0].updates.diarization.completedAt), /T/);
    assert.equal(result.meeting.ai.diarization.status, 'error');
    assert.equal(
      spawnCalls.some((call) => String((call.args || []).join(' ')).includes('guided')),
      false,
    );
  });
});

function speakrsIntegrityFailureFeature() {
  return diarizationFeature({
    status: 'error',
    runtimeCache: { valid: false, reason: 'Speakrs runtime integrity validation failed.' },
  });
}

function fallbackJobMeeting(request = null) {
  return {
    id: '20260903_112605',
    title: 'fallback fixture',
    audioPath: '/tmp/avanevis-test/recordings/meeting_20260903_112605.wav',
    transcriptPath: '/tmp/avanevis-test/recordings/meeting_20260903_112605.md',
    durationSeconds: 14,
    ...(request ? { transcriptionRequest: request } : {}),
  };
}

function fallbackJobOverrides(meeting, extra = {}) {
  const request = meeting.transcriptionRequest || linuxParakeetRequest();
  return {
    ...parakeetJobOverrides(meeting, request),
    enqueueAiComputeAction: async (action) => action(),
    runWallClockComputeAction: async ({ label, action }) => {
      const text = String(label || '');
      if (text.startsWith('Meeting lookup')) return meeting;
      if (text.startsWith('Meeting status update')) {
        return { ...meeting, transcriptionStatus: 'completed', transcriptionDevice: 'cuda' };
      }
      return action((proc) => proc, { signal: undefined });
    },
    ...extra,
  };
}

test('a terminal admission failure is not re-probed by the post-pass', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const request = linuxParakeetRequest();
    const meeting = fallbackJobMeeting(request);
    let admissionProbes = 0;
    const progress = [];
    const { service } = createLinuxTranscriptionService(fallbackJobOverrides(meeting, {
      updateMeetingAiMetadata: async (meetingId, updates) => ({
        ...meeting,
        ai: { diarization: updates.diarization },
      }),
      checkAiAddonSetupStatus: async () => {
        admissionProbes += 1;
        return speakrsIntegrityFailureFeature();
      },
      sendToRenderer: (channel, payload) => {
        if (channel === 'transcription-progress') progress.push(payload);
      },
    }));

    await service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });

    // Re-probing costs another CUDA probe child plus a full computeAdmission
    // status hash inside the held compute slot, and warns the user twice, for
    // an answer that cannot change within a single job.
    assert.equal(admissionProbes, 1);
    assert.equal(
      progress.filter((line) => line.includes('Speaker identification is unavailable')).length,
      1,
    );
  });
});

test('a concrete sidecar failure outranks the admission-level diarization error', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const request = linuxParakeetRequest();
    const meeting = fallbackJobMeeting(request);
    const aiUpdates = [];
    const { service } = createLinuxTranscriptionService(fallbackJobOverrides(meeting, {
      checkAiAddonSetupStatus: async () => speakrsIntegrityFailureFeature(),
      updateMeetingAiMetadata: async (meetingId, updates) => {
        aiUpdates.push(updates.diarization);
        if (aiUpdates.length === 1) {
          throw new Error('meetings.json is locked by another process.');
        }
        return { ...meeting, ai: { diarization: updates.diarization } };
      },
    }));

    const result = await service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });

    // The admission error is the least informative failure available; the real
    // persistence fault must not be masked by it.
    // Parakeet writes the admission failure once; when that write fails, the
    // concrete persistence fault is what the job reports.
    assert.equal(aiUpdates.length, 1);
    assert.equal(aiUpdates[0].error, 'Speakrs runtime integrity validation failed.');
    assert.equal(result.diarizationError, 'meetings.json is locked by another process.');
  });
});

test('an unconfigured Speakrs install writes no diarization metadata for a completed job', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const request = linuxParakeetRequest();
    const meeting = fallbackJobMeeting(request);
    const aiUpdates = [];
    const progress = [];
    const { service } = createLinuxTranscriptionService(fallbackJobOverrides(meeting, {
      checkAiAddonSetupStatus: async () => diarizationFeature(),
      updateMeetingAiMetadata: async (meetingId, updates) => {
        aiUpdates.push(updates);
        return meeting;
      },
      sendToRenderer: (channel, payload) => {
        if (channel === 'transcription-progress') progress.push(payload);
      },
    }));

    const result = await service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });

    assert.equal(result.transcriptionDevice || result.device, 'cuda');
    assert.equal(result.diarizationError, null);
    assert.deepEqual(aiUpdates, []);
    assert.deepEqual(progress.filter((line) => line.includes('Speaker identification')), []);
  });
});

test('Linux CUDA Parakeet transcription is skipped when quit is already committed at job start', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { service, spawnCalls } = createLinuxTranscriptionService({
      isQuitCommitted: () => true,
      enqueueAiComputeAction: async (action) => action(),
    });
    const job = service.admitMeetingTranscriptionJob({
      meetingId: 'meeting_linux_cuda_quit',
      request: linuxParakeetRequest(),
    });
    await assert.rejects(job, (error) => error && error.code === 'TRANSCRIPTION_QUIT_SKIPPED');
    assert.equal(spawnCalls.length, 0);
  });
});

test('guided Parakeet failure settles before a same-engine fallback under one deadline and fresh admission', async () => {
  await withProcess({ platform: 'linux', arch: 'x64' }, async () => {
    const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
    const request = resolveTranscriptionRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, {
      platform: 'linux', arch: 'x64', osRelease: '',
    }).request;
    const meeting = {
      ...fallbackJobMeeting(),
      transcriptionRequest: request,
      transcriptionStatus: 'pending',
    };
    const events = [];
    const admissionTimeouts = [];
    let statusChecks = 0;
    let liveProbes = 0;
    let parakeetRuns = 0;
    let committed = null;
    const { service } = createLinuxTranscriptionService({
      runWallClockComputeAction: async ({ label, timeoutMs, action }) => {
        admissionTimeouts.push({ label, timeoutMs });
        if (String(label).startsWith('Meeting lookup')) return meeting;
        return action((proc) => proc, { signal: undefined });
      },
      getGuidedDiarizationStatusForJob: async () => ({
        engine: 'speakrs', modelId: 'speakrs-community1-vbx', modelRef: 'speakrs-community1-vbx',
        speakerCount: 'auto', requiredDevice: 'cuda',
      }),
      runParakeetDiarizationProcessForJob: async ({ diarizationStatus }) => {
        events.push('diarization-start');
        assert.equal(diarizationStatus.engine, 'speakrs');
        await Promise.resolve();
        events.push('diarization-settled');
        return {
          duration: 14,
          hasUsableWindows: true,
          speakerSegments: [{ start: 0.5, end: 4, speaker: 'SPEAKER_00' }],
          annotationSource: 'exclusive_speaker_diarization',
          device: 'cuda',
        };
      },
      getParakeetStatusForJob: () => {
        statusChecks += 1;
        return { status: 'ready', artifactRevision: request.artifactRevision,
          runtimeLockId: request.runtimeLockId };
      },
      probeParakeetRuntime: async () => {
        liveProbes += 1;
        events.push(`parakeet-probe-${liveProbes}`);
        return { deviceAvailable: true, device: 'cuda' };
      },
      runParakeetProcessForJob: async ({ speakerTurnsPath, request: executionRequest, candidatePath }) => {
        parakeetRuns += 1;
        assert.equal(executionRequest.engine, 'parakeet');
        if (speakerTurnsPath) {
          events.push('guided-child-start');
          await Promise.resolve();
          events.push('guided-child-settled');
          throw new Error('guided Parakeet child failed');
        }
        events.push('ordinary-child-start');
        return {
          text: 'ordinary result', segments: [{ start: 0, end: 1, text: 'ordinary result' }],
          duration: 14, engine: 'parakeet', device: 'cuda', computeType: 'float32',
          language: 'en', modelId: request.modelId, boundaryPolicy: request.boundaryPolicy,
          adapterId: request.adapterId, artifactRevision: request.artifactRevision,
          runtimeLockId: request.runtimeLockId, output_file: candidatePath,
        };
      },
      commitTranscriptionAttempt: async (_id, payload) => {
        committed = payload;
        events.push('commit');
        return { ...meeting, transcriptionStatus: 'completed' };
      },
      fs: {
        promises: {
          readFile: async () => '# Meeting Transcription\n\n## Transcript\n\nordinary result',
          writeFile: async () => {}, rm: async () => {}, mkdtemp: async (prefix) => `${prefix}test`,
        },
        existsSync: () => true,
      },
    });

    const result = await service.admitMeetingTranscriptionJob({ meetingId: meeting.id, request });

    assert.equal(parakeetRuns, 2);
    assert.equal(statusChecks, 3);
    assert.equal(liveProbes, 3);
    assert.equal(committed.result.device, 'cuda');
    assert.deepEqual(events, [
      'parakeet-probe-1', 'diarization-start', 'diarization-settled', 'parakeet-probe-2',
      'guided-child-start', 'guided-child-settled', 'parakeet-probe-3',
      'ordinary-child-start', 'commit',
    ]);
    const guidedDeadlines = admissionTimeouts.filter((item) => item.label === 'Speaker-guided transcription');
    assert.equal(guidedDeadlines.length, 1);
    assert.equal(guidedDeadlines[0].timeoutMs, 90 * 60 * 1000);

    const diarizationArgs = service.buildManagedDiarizationGuidedTranscriptionArgs({
      audioPath: meeting.audioPath, engine: 'speakrs',
    });
    assert.ok(diarizationArgs.includes('--diarization-only'));
    assert.equal(diarizationArgs[diarizationArgs.indexOf('--engine') + 1], 'speakrs');
    assert.equal(diarizationArgs.includes('parakeet'), false);
    assert.equal(result.text, 'ordinary result');
  });
});
