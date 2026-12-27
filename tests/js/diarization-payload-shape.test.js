'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');

const { createTranscriptionService } = require('../../src/main/transcription-service');
const { createDiarizationArtifacts } = require('../../src/main/transcription/diarization-artifacts');
const { SPEAKER_STATUS, TURNS } = require('./parakeet-job-fixture');
const { createPythonRuntime } = require('../../src/main/python-runtime');
const { getDiarizationAvailability, LINUX_DIARIZATION_UNAVAILABLE_REASON } = require('../../src/ai-addon-state');
const { SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE } = require('../../src/ai-addon/manifest-store');

const DIARIZE_REQUIRED_FLAGS = Object.freeze([
  '--audio',
  '--segments-json',
  '--output-json',
  '--model-ref',
  '--ffmpeg',
]);
const GUIDED_REQUIRED_FLAGS = Object.freeze([
  '--audio',
  '--model-ref',
  '--ffmpeg',
  '--diarization-only',
]);
const ENGINE_AGNOSTIC_OPTIONAL_FLAGS = Object.freeze([
  '--require-device',
  '--output-json',
  '--engine',
]);

function flagNames(args) {
  return args.filter((value) => typeof value === 'string' && value.startsWith('--'));
}

function makeTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function mockSupportedDiarizationHost() {
  const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  const archDesc = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  Object.defineProperty(process, 'arch', { configurable: true, value: 'x64' });
  return () => {
    Object.defineProperty(process, 'platform', platformDesc);
    Object.defineProperty(process, 'arch', archDesc);
  };
}

function assertEngineAgnosticFlags(actualFlags, requiredFlags) {
  for (const flag of requiredFlags) {
    assert.ok(actualFlags.includes(flag), `missing required flag ${flag}`);
  }
  for (const flag of actualFlags) {
    assert.ok(
      requiredFlags.includes(flag) || ENGINE_AGNOSTIC_OPTIONAL_FLAGS.includes(flag),
      `unexpected engine-specific flag ${flag}`,
    );
  }
}

function createService(overrides = {}) {
  return createTranscriptionService({
    app: { getPath: () => '/tmp/avanevis-test', isPackaged: false },
    path,
    fs: {
      promises: {
        readFile: async () => '',
        writeFile: async () => {},
        rm: async () => {},
        mkdtemp: async (prefix) => `${prefix}test`,
      },
      existsSync: () => true,
    },
    os,
    pythonConfig: { backendPath: '/tmp/backend', pythonPath: 'python', ffmpegPath: '/tmp/ffmpeg' },
    spawnTrackedPython: () => {},
    getBackendModuleArgs: (_moduleName, extraArgs) => extraArgs,
    enqueueAiComputeAction: (action) => action(),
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
    formatDurationForTranscript: () => '0:00',
    listMeetings: async () => [],
    isQuitCommitted: () => false,
    ...overrides,
  });
}

test('diarize-transcript spawn flags stay Speakrs-only', () => {
  const service = createService();
  const args = service.buildManagedDiarizationArgs({
    audioPath: '/tmp/meeting.opus',
    segmentsJsonPath: '/tmp/meeting.segments.json',
    outputPath: '/tmp/meeting.speakers.json',
    modelRef: 'speakrs-community1-vbx',
    requiredDevice: 'mps',
  });

  assertEngineAgnosticFlags(flagNames(args), DIARIZE_REQUIRED_FLAGS);
  assert.ok(flagNames(args).includes('--require-device'));
  assert.equal(args[args.indexOf('--engine') + 1], 'speakrs');
});

test('guided Parakeet speaker stage spawns diarization-only Speakrs flags (H-3)', () => {
  const service = createService();
  const args = service.buildManagedDiarizationGuidedTranscriptionArgs({
    audioPath: '/tmp/meeting.opus',
    modelRef: 'speakrs-community1-vbx',
    requiredDevice: 'mps',
  });

  assertEngineAgnosticFlags(flagNames(args), GUIDED_REQUIRED_FLAGS);
  for (const retired of ['--output-transcript', '--language', '--model', '--transcriber-backend', '--output-json']) {
    assert.equal(flagNames(args).includes(retired), false, `${retired} left with Whisper`);
  }
  assert.ok(flagNames(args).includes('--require-device'));
  assert.equal(args[args.indexOf('--engine') + 1], 'speakrs');
});

test('diarize and guided spawn flags pass --engine speakrs cleanly', () => {
  const service = createService();
  const diarizeArgs = service.buildManagedDiarizationArgs({
    audioPath: '/tmp/meeting.opus',
    segmentsJsonPath: '/tmp/meeting.segments.json',
    outputPath: '/tmp/meeting.speakers.json',
    modelRef: 'speakrs-community1-vbx',
    requiredDevice: 'cuda',
    engine: 'speakrs',
  });
  const guidedArgs = service.buildManagedDiarizationGuidedTranscriptionArgs({
    audioPath: '/tmp/meeting.opus',
    modelRef: 'speakrs-community1-vbx',
    requiredDevice: 'cuda',
    engine: 'speakrs',
  });

  assertEngineAgnosticFlags(flagNames(diarizeArgs), DIARIZE_REQUIRED_FLAGS);
  assertEngineAgnosticFlags(flagNames(guidedArgs), GUIDED_REQUIRED_FLAGS);
  assert.equal(diarizeArgs[diarizeArgs.indexOf('--engine') + 1], 'speakrs');
  assert.equal(guidedArgs[guidedArgs.indexOf('--engine') + 1], 'speakrs');
});

test('speakrs child env skips HF cache vars and does not inherit exclusive=0', () => {
  const service = createService();
  const previousExclusive = process.env.SPEAKRS_EXCLUSIVE;
  try {
    process.env.SPEAKRS_EXCLUSIVE = '0';
    const speakrsEnv = service.buildDiarizationChildEnv({
      engine: 'speakrs',
      requiredDevice: 'cuda',
    });

    assert.equal(speakrsEnv.HF_HOME, undefined);
    assert.equal(speakrsEnv.PYTHONPATH, undefined);
    assert.equal(speakrsEnv.SPEAKRS_EXCLUSIVE, '1');
    assert.equal(speakrsEnv.SPEAKRS_MODE, process.platform === 'darwin' && process.arch === 'arm64' ? 'coreml' : 'cuda');
    if (process.platform === 'linux') {
      // H-7: Speakrs is driver-only on Linux; no managed CUDA loader path or
      // managed-CUDA flag reaches the child.
      assert.equal(speakrsEnv.AVANEVIS_LINUX_CUDA_REQUIRED, undefined);
      assert.ok(Object.hasOwn(speakrsEnv, 'LD_LIBRARY_PATH'));
      assert.equal(speakrsEnv.LD_LIBRARY_PATH, undefined);
    }
    assert.throws(
      () => service.buildDiarizationChildEnv({ engine: 'pyannote', requiredDevice: 'cuda' }),
      (error) => error && error.code === 'UNKNOWN_DIARIZATION_ENGINE',
    );
  } finally {
    if (previousExclusive === undefined) {
      delete process.env.SPEAKRS_EXCLUSIVE;
    } else {
      process.env.SPEAKRS_EXCLUSIVE = previousExclusive;
    }
  }
});

test('no Speakrs child retains the retired managed CUDA-required flag', () => {
  const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  const archDesc = Object.getOwnPropertyDescriptor(process, 'arch');
  const cudaEnvInputs = [];
  const service = createService({
    buildCudaRuntimeEnv: (extra = {}) => {
      cudaEnvInputs.push(extra);
      return extra;
    },
  });

  try {
    for (const platform of ['linux', 'win32', 'darwin']) {
      Object.defineProperty(process, 'platform', { configurable: true, value: platform });
      Object.defineProperty(process, 'arch', { configurable: true, value: 'x64' });
      service.buildDiarizationChildEnv({ engine: 'speakrs', requiredDevice: 'cuda' });
    }
  } finally {
    Object.defineProperty(process, 'platform', platformDesc);
    Object.defineProperty(process, 'arch', archDesc);
  }

  const retained = cudaEnvInputs.filter(
    (input) => input.AVANEVIS_LINUX_CUDA_REQUIRED === '1',
  );
  const explicitlyCleared = cudaEnvInputs.filter(
    (input) => Object.hasOwn(input, 'AVANEVIS_LINUX_CUDA_REQUIRED')
      && input.AVANEVIS_LINUX_CUDA_REQUIRED === undefined,
  );
  assert.equal(retained.length, 0, 'Linux Speakrs is driver-only since H-7');
  assert.equal(explicitlyCleared.length, 3, 'every Speakrs path scrubs ambient state');
});

test('packaged missing Speakrs CLI rejects child env before Python spawn', () => {
  const previous = process.env.AVANEVIS_PACKAGED;
  process.env.AVANEVIS_PACKAGED = '1';
  try {
    const service = createService({
      app: { getPath: () => '/tmp/avanevis-test', isPackaged: true },
      fs: {
        promises: {
          readFile: async () => '',
          writeFile: async () => {},
          rm: async () => {},
          mkdtemp: async (prefix) => `${prefix}test`,
        },
        existsSync: () => false,
      },
      spawnTrackedPython: () => {
        throw new Error('Python must not spawn when the bundled Speakrs CLI is missing');
      },
      resourcesPath: path.join(os.tmpdir(), 'avanevis-missing-speakrs-bin'),
    });
    assert.throws(
      () => service.buildDiarizationChildEnv({ engine: 'speakrs', requiredDevice: 'cuda' }),
      (error) => error
        && error.code === 'SPEAKRS_PACKAGED_CLI_MISSING'
        && error.message === SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE
        && !/FileNotFoundError|traceback|re-run speaker setup/i.test(error.message),
    );
  } finally {
    if (previous === undefined) {
      delete process.env.AVANEVIS_PACKAGED;
    } else {
      process.env.AVANEVIS_PACKAGED = previous;
    }
  }
});

test('guided diarization admits Speakrs only', () => {
  const service = createService();
  assert.equal(service.canStartGuidedDiarization({
    status: 'ready',
    setupComplete: true,
    engine: 'speakrs',
  }), true);
  assert.equal(service.canStartGuidedDiarization({
    status: 'ready',
    setupComplete: true,
    engine: 'pyannote',
  }), false);
});

test('diarize-transcript Speakrs production spawn receives engine argv and isolated env', async () => {
  const restoreHost = mockSupportedDiarizationHost();
  const availability = getDiarizationAvailability(process.platform, process.arch);
  assert.equal(availability.supported, true, 'handler coverage requires a supported diarization platform');

  const recordingsDir = makeTempDir('speakrs-diarize-rec-');
  const userDataDir = makeTempDir('speakrs-diarize-ud-');
  const addonDir = path.join(userDataDir, 'ai-addons');
  fs.mkdirSync(addonDir);
  fs.writeFileSync(path.join(addonDir, 'manifest.json'), JSON.stringify({
    features: { diarization: { engine: 'speakrs', speakrsInstallId: 'f'.repeat(32) } },
  }));
  const audioPath = path.join(recordingsDir, 'meeting.opus');
  fs.writeFileSync(audioPath, 'opus');

  const previous = {
    HF_HOME: process.env.HF_HOME,
    HF_HUB_CACHE: process.env.HF_HUB_CACHE,
    HUGGINGFACE_HUB_CACHE: process.env.HUGGINGFACE_HUB_CACHE,
    TRANSFORMERS_CACHE: process.env.TRANSFORMERS_CACHE,
    HF_TOKEN: process.env.HF_TOKEN,
  };
  process.env.HF_HOME = path.join(os.tmpdir(), 'hostile-hf-home');
  process.env.HF_HUB_CACHE = path.join(os.tmpdir(), 'hostile-hf-hub');
  process.env.HUGGINGFACE_HUB_CACHE = path.join(os.tmpdir(), 'hostile-hf-hub-alias');
  process.env.TRANSFORMERS_CACHE = path.join(os.tmpdir(), 'hostile-transformers');
  process.env.HF_TOKEN = 'hf_ambient_token';

  const captured = [];
  const cudaOptions = [];
  const statusOptions = [];
  let runQueuedAction = null;
  const runtime = createPythonRuntime({
    app: { isPackaged: false },
    spawn(_cmd, args, options) {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      captured.push({ args, options, proc });
      queueMicrotask(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({
          success: true,
          segments: [],
          annotationSource: 'exclusive_speaker_diarization',
        })));
        proc.emit('close', 0);
      });
      return proc;
    },
    path,
    fs,
    dirname: path.join(__dirname, '..', '..', 'src'),
  });

  try {
    const cliPath = path.join(userDataDir, 'dev-bin', process.platform === 'win32' ? 'speakrs-cli.exe' : 'speakrs-cli');
    const service = createTranscriptionService({
      app: { getPath: () => userDataDir, isPackaged: false },
      path,
      fs,
      os,
      pythonConfig: { backendPath: '/tmp/backend', pythonPath: 'python', ffmpegPath: '/tmp/ffmpeg' },
      spawnTrackedPython: (args, options) => runtime.spawnTrackedPython(args, options),
      getBackendModuleArgs: (moduleName, extraArgs = []) => ['-m', moduleName, ...extraArgs],
      enqueueAiComputeAction: (action) => new Promise((resolve, reject) => {
        runQueuedAction = () => action().then(resolve, reject);
      }),
      getCachedCudaStatus: () => ({ available: false }),
      buildCudaRuntimeEnv: (extra = {}, options = {}) => {
        cudaOptions.push(options);
        if (process.platform !== 'win32') {
          return extra || {};
        }
        return { ...(extra || {}), PATH: extra.PATH || process.env.PATH || 'C:\\Windows\\System32' };
      },
      getAiAddonRuntimeOptions: (extra = {}) => ({ userDataDir, ...extra }),
      collectPythonProcessOutput: () => ({
        getStdout: () => '',
        getStderr: () => '',
        assertStdoutWithinLimit() {},
      }),
      sendToRenderer() {},
      sendRedactedProgress() {},
      flushRedactedProgress() {},
      appendSpawnLogBuffer: (buffer, chunk) => `${buffer || ''}${chunk}`,
      appendSpawnJsonStdout: (buffer, data) => `${buffer || ''}${data}`,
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
      listMeetings: async () => [],
      isQuitCommitted: () => false,
      resolveSpeakrsCliPath: () => cliPath,
      checkAiAddonSetupStatus: async (options) => {
        statusOptions.push(options);
        return {
          features: {
            diarization: {
              status: 'ready',
              setupComplete: true,
              engine: 'speakrs',
              modelId: 'speakrs-community1-vbx',
              speakerCount: 'auto',
              runtimeCache: { valid: true },
            },
          },
        };
      },
    });

    const handlers = new Map();
    service.registerIpc({
      handle(channel, handler) {
        handlers.set(channel, handler);
      },
    });

    const resultPromise = handlers.get('diarize-transcript')({ sender: {} }, {
      audioPath,
      segments: [{ start: 0, end: 1, text: 'hello' }],
    });

    const started = Date.now();
    while (!runQueuedAction) {
      if (Date.now() - started > 2000) {
        throw new Error('Timed out waiting for diarize-transcript queue admission');
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(captured.length, 0, 'Python must not spawn before the queued action starts');
    assert.equal(statusOptions.length, 1);
    assert.notEqual(statusOptions[0].computeAdmission, true);
    runQueuedAction();
    while (captured.length === 0) {
      if (Date.now() - started > 2000) {
        throw new Error('Timed out waiting for diarize-transcript spawn');
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(statusOptions.length, 2);
    assert.equal(statusOptions[1].computeAdmission, true, 'integrity admission must run when the queue starts');

    const { args, options } = captured[0];
    assert.ok(args.includes('--engine'));
    assert.equal(args[args.indexOf('--engine') + 1], 'speakrs');
    assert.equal(args.includes('--token-stdin'), false);
    assert.equal(args.includes('-c'), false);
    assert.equal(args.includes('/tmp/pyannote-site'), false);

    const env = options.env;
    assert.equal(env.SPEAKRS_CLI_PATH, cliPath);
    assert.ok(String(env.SPEAKRS_MODELS_DIR || '').includes('speakrs'));
    assert.equal(env.SPEAKRS_MODE, availability.runtimeDevice === 'mps' ? 'coreml' : 'cuda');
    assert.equal(env.SPEAKRS_EXCLUSIVE, '1');
    assert.equal(Object.prototype.hasOwnProperty.call(env, 'HF_HOME'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(env, 'HF_HUB_CACHE'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(env, 'HUGGINGFACE_HUB_CACHE'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(env, 'TRANSFORMERS_CACHE'), false);
    assert.equal(env.HF_TOKEN, '');
    assert.equal(env.HUGGINGFACE_HUB_TOKEN, '');
    assert.equal(env.HUGGING_FACE_HUB_TOKEN, '');
    assert.equal(env.HF_TOKEN_PATH, os.devNull);
    assert.equal(String(env.PYTHONPATH || '').includes('pyannote-site'), false);
    assert.equal(cudaOptions.length > 0, true);
    assert.equal(Boolean(cudaOptions[0].includeManagedDiarization), false);
    assert.equal(env.ORT_DYLIB_PATH, undefined);
    if (process.platform === 'win32') {
      assert.equal(options.detached, false);
    } else {
      assert.equal(options.detached, true);
    }

    await resultPromise;
  } finally {
    restoreHost();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(recordingsDir, { recursive: true, force: true });
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
});

test('queued Speakrs compute admission failure prevents diarization spawn', async () => {
  const restoreHost = mockSupportedDiarizationHost();
  const availability = getDiarizationAvailability(process.platform, process.arch);
  assert.equal(availability.supported, true, 'handler coverage requires a supported diarization platform');
  const recordingsDir = makeTempDir('speakrs-admission-rec-');
  const audioPath = path.join(recordingsDir, 'meeting.opus');
  fs.writeFileSync(audioPath, 'opus');
  const spawned = [];
  let runQueuedAction = null;
  const statusOptions = [];
  try {
    const service = createService({
      app: { getPath: () => recordingsDir, isPackaged: false },
      fs,
      spawnTrackedPython: (...args) => {
        spawned.push(args);
        throw new Error('Python must not spawn after failed Speakrs integrity admission');
      },
      enqueueAiComputeAction: (action) => new Promise((resolve, reject) => {
        runQueuedAction = () => action().then(resolve, reject);
      }),
      getAiAddonRuntimeOptions: (extra = {}) => ({ userDataDir: recordingsDir, ...extra }),
      getRecordingsDir: () => recordingsDir,
      checkAiAddonSetupStatus: async (options) => {
        statusOptions.push(options);
        const admitted = options && options.computeAdmission === true;
        return {
          features: {
            diarization: {
              status: admitted ? 'error' : 'ready',
              setupComplete: !admitted,
              engine: 'speakrs',
              modelId: 'speakrs-community1-vbx',
              error: admitted ? 'Speakrs ONNX Runtime files failed integrity validation.' : null,
            },
          },
        };
      },
    });
    const handlers = new Map();
    service.registerIpc({ handle(channel, handler) { handlers.set(channel, handler); } });
    const resultPromise = handlers.get('diarize-transcript')({ sender: {} }, {
      audioPath,
      segments: [{ start: 0, end: 1, text: 'hello' }],
    });
    const started = Date.now();
    while (!runQueuedAction) {
      if (Date.now() - started > 2000) {
        throw new Error('Timed out waiting for diarize-transcript queue admission');
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(statusOptions.length, 1);
    runQueuedAction();
    await assert.rejects(resultPromise, /integrity validation/i);
    assert.equal(statusOptions.length, 2);
    assert.equal(statusOptions[1].computeAdmission, true);
    assert.equal(spawned.length, 0);
  } finally {
    restoreHost();
    fs.rmSync(recordingsDir, { recursive: true, force: true });
  }
});

/** A `diarize-transcript` call with real temp files; returns how it ended and what stayed behind. */
async function runSpeakerIdentification(t, { meetings = async () => [], close = 0, options = {}, overrides = {}, ...setup } = {}) {
  t.after(mockSupportedDiarizationHost());
  const recordingsDir = makeTempDir('speaker-limit-rec-');
  const tempRoot = makeTempDir('speaker-limit-tmp-');
  t.after(() => [recordingsDir, tempRoot].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
  const audioPath = path.join(recordingsDir, 'meeting.opus');
  fs.writeFileSync(audioPath, 'opus');
  const limits = [];
  let sentText = null;
  const service = createService({
    app: { getPath: () => recordingsDir, isPackaged: false },
    fs: { ...fs, promises: { ...fs.promises, ...setup.promises } },
    os: { ...os, tmpdir: () => tempRoot },
    getRecordingsDir: () => recordingsDir,
    listMeetings: () => meetings(audioPath),
    checkAiAddonSetupStatus: async () => ({
      features: { diarization: { status: 'ready', setupComplete: true, engine: 'speakrs', modelId: 'speakrs-community1-vbx', runtimeCache: { valid: true } } },
    }),
    runWallClockComputeAction: ({ timeoutMs, action }) => { limits.push(timeoutMs); return action((proc) => proc, {}); },
    appendSpawnJsonStdout: (buffer, data) => buffer + String(data),
    spawnTrackedPython: (args) => {
      sentText = fs.readFileSync(args[args.indexOf('--segments-json') + 1], 'utf8');
      const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      setImmediate(() => { proc.stdout.emit('data', '{"success":true}'); proc.emit('close', close); });
      return proc;
    },
    ...overrides,
  });
  const handlers = new Map();
  service.registerIpc({ handle(channel, handler) { handlers.set(channel, handler); } });
  const outcome = await handlers.get('diarize-transcript')({ sender: {} }, {
    audioPath, segments: [{ start: 0, end: 1, text: 'private words' }], ...options,
  }).then((result) => ({ result }), (error) => ({ error }));
  return { ...outcome, limits, sentText, left: fs.readdirSync(tempRoot) };
}

test('the Speaker Identification limit grows with the recording and is never missing', async (t) => {
  const minutes = (count) => count * 60 * 1000;
  for (const [name, meetings, expected] of [
    ['3 hours', async (audioPath) => [{ audioPath: 'other.opus', durationSeconds: 60 }, { audioPath, durationSeconds: 3 * 3600 }], minutes(180)],
    ['short', async (audioPath) => [{ audioPath, durationSeconds: 60 }], minutes(30)],
    ['damaged', async (audioPath) => [{ audioPath, durationSeconds: 1e12 }], minutes(24 * 60)],
    ['no number', async (audioPath) => [{ audioPath, durationSeconds: 'x', duration: '1:35' }], minutes(30)],
    ['not in the library', async () => [], minutes(30)],
    ['library cannot be read', async () => { throw new Error('locked'); }, minutes(30)],
  ]) {
    const { error, limits } = await runSpeakerIdentification(t, { meetings });
    assert.equal(error, undefined, name);
    assert.deepEqual(limits, [expected], name);
  }
});

test('Speaker Identification leaves no transcript text in the temp folder', async (t) => {
  const written = [];
  const promises = { writeFile: (...args) => { written.push(args[0]); return fs.promises.writeFile(...args); } };
  const run = (setup) => runSpeakerIdentification(t, { promises, ...setup });
  const success = await run({});
  assert.match(success.sentText, /private words/);
  assert.deepEqual([success.result, success.left], [{ success: true }, []]);
  assert.deepEqual((await run({ close: 1 })).left, []);
  // Quit refuses the queue slot, so the job never starts.
  const quit = await run({ overrides: { enqueueAiComputeAction: async () => { throw new Error('quitting'); } } });
  assert.deepEqual([quit.error.message, quit.left], ['quitting', []]);
  const full = await runSpeakerIdentification(t, {
    promises: { writeFile: async (file) => { fs.writeFileSync(file, '{"seg'); throw new Error('disk full'); } },
  });
  assert.deepEqual([full.error.message, full.left], ['disk full', []]);
  written.length = 0;
  const refused = await run({ overrides: { getRecordingsDir: () => path.join(os.tmpdir(), 'elsewhere') } });
  assert.match(refused.error.message, /recordings directory/);
  assert.deepEqual([written, refused.left], [[], []]);
});

test('packaged missing Speakrs CLI diarize-transcript handler returns reinstall copy without spawning', async () => {
  const restoreHost = mockSupportedDiarizationHost();
  const availability = getDiarizationAvailability(process.platform, process.arch);
  assert.equal(availability.supported, true, 'handler coverage requires a supported diarization platform');

  const recordingsDir = makeTempDir('speakrs-missing-cli-rec-');
  const audioPath = path.join(recordingsDir, 'meeting.opus');
  fs.writeFileSync(audioPath, 'opus');
  const previousPackaged = process.env.AVANEVIS_PACKAGED;
  process.env.AVANEVIS_PACKAGED = '1';
  const spawned = [];

  try {
    const service = createTranscriptionService({
      app: { getPath: () => recordingsDir, isPackaged: true },
      path,
      fs,
      os,
      pythonConfig: { backendPath: '/tmp/backend', pythonPath: 'python', ffmpegPath: '/tmp/ffmpeg' },
      spawnTrackedPython: (...args) => {
        spawned.push(args);
        throw new Error('Python must not spawn when the bundled Speakrs CLI is missing');
      },
      getBackendModuleArgs: (moduleName, extraArgs = []) => ['-m', moduleName, ...extraArgs],
      enqueueAiComputeAction: (action) => action(),
      getCachedCudaStatus: () => ({ available: false }),
      buildCudaRuntimeEnv: (extra = {}) => extra || {},
      getAiAddonRuntimeOptions: () => ({ userDataDir: recordingsDir }),
      collectPythonProcessOutput: () => ({
        getStdout: () => '',
        getStderr: () => '',
        assertStdoutWithinLimit() {},
      }),
      sendToRenderer() {},
      sendRedactedProgress() {},
      flushRedactedProgress() {},
      appendSpawnLogBuffer: (buffer, chunk) => `${buffer || ''}${chunk}`,
      appendSpawnJsonStdout: (buffer, data) => `${buffer || ''}${data}`,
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
      listMeetings: async () => [],
      isQuitCommitted: () => false,
      resourcesPath: path.join(os.tmpdir(), 'avanevis-missing-speakrs-bin'),
      checkAiAddonSetupStatus: async () => ({
        features: {
          diarization: {
            status: 'ready',
            setupComplete: true,
            engine: 'speakrs',
            modelId: 'speakrs-community1-vbx',
            speakerCount: 'auto',
            cliPresent: false,
            cliMissingMessage: SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
          },
        },
      }),
    });

    const handlers = new Map();
    service.registerIpc({
      handle(channel, handler) {
        handlers.set(channel, handler);
      },
    });

    await assert.rejects(
      handlers.get('diarize-transcript')({ sender: {} }, {
        audioPath,
        segments: [{ start: 0, end: 1, text: 'hello' }],
      }),
      (error) => error
        && error.code === 'SPEAKRS_PACKAGED_CLI_MISSING'
        && error.message === SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE
        && !/FileNotFoundError|traceback|re-run speaker setup/i.test(error.message),
    );
    assert.equal(spawned.length, 0);
  } finally {
    restoreHost();
    if (previousPackaged === undefined) {
      delete process.env.AVANEVIS_PACKAGED;
    } else {
      process.env.AVANEVIS_PACKAGED = previousPackaged;
    }
    fs.rmSync(recordingsDir, { recursive: true, force: true });
  }
});

test('Linux Speakrs stays unavailable without a ready NVIDIA driver reading and does not spawn', async () => {
  const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  const archDesc = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' });
  Object.defineProperty(process, 'arch', { configurable: true, value: 'x64' });
  const recordingsDir = makeTempDir('linux-speakrs-nocuda-');
  const audioPath = path.join(recordingsDir, 'meeting.opus');
  fs.writeFileSync(audioPath, 'opus');
  const spawned = [];
  try {
    const service = createService({
      app: { getPath: () => recordingsDir, isPackaged: false },
      fs,
      spawnTrackedPython: (...args) => {
        spawned.push(args);
        throw new Error('Linux Speakrs must not spawn without CUDA preflight');
      },
      // A ready managed CUDA 12 status must not admit Speaker ID any more.
      resolveCudaStatusForTranscription: async () => ({
        statusCode: 'ready',
        installed: true,
        deviceAvailable: true,
        runtimeLoadable: true,
        missingLibraries: [],
        matchedProfile: 'cuda12',
      }),
      resolveSummaryCudaStatus: async () => ({
        feature: 'summary',
        statusCode: 'noDevice',
        installed: true,
        deviceAvailable: false,
        runtimeLoadable: false,
        missingLibraries: [],
        matchedProfile: null,
        error: 'No NVIDIA GPU was found.',
      }),
      getRecordingsDir: () => recordingsDir,
    });
    const handlers = new Map();
    service.registerIpc({ handle(channel, handler) { handlers.set(channel, handler); } });
    await assert.rejects(
      handlers.get('diarize-transcript')({ sender: {} }, {
        audioPath,
        segments: [{ start: 0, end: 1, text: 'hello' }],
      }),
      (error) => error
        && /NVIDIA GPU and driver/.test(error.message)
        && error.message.includes('No NVIDIA GPU was found')
        && !/CUDA 12/.test(error.message),
    );
    assert.equal(spawned.length, 0);
    assert.equal(getDiarizationAvailability('linux', 'x64').supported, false);
    assert.equal(getDiarizationAvailability('linux', 'x64').reason, LINUX_DIARIZATION_UNAVAILABLE_REASON);
  } finally {
    Object.defineProperty(process, 'platform', platformDesc);
    Object.defineProperty(process, 'arch', archDesc);
    fs.rmSync(recordingsDir, { recursive: true, force: true });
  }
});

/** The real sidecar writers on a real recordings folder; `promises` replaces single file calls. */
function createSidecarFixture(t, promises = {}) {
  const recordingsDir = makeTempDir('avanevis-speaker-file-test-');
  t.after(() => fs.rmSync(recordingsDir, { recursive: true, force: true }));
  const meeting = {
    id: 'weekly',
    audioPath: path.join(recordingsDir, 'weekly.wav'),
    transcriptPath: path.join(recordingsDir, 'weekly.md'),
  };
  fs.writeFileSync(meeting.transcriptPath, '# Weekly\n');
  const artifacts = createDiarizationArtifacts({
    path,
    fs: { ...fs, promises: { ...fs.promises, ...promises } },
    getRecordingsDir: () => recordingsDir,
    updateMeetingAiMetadata: () => {},
    updateMeetingAiMetadataBounded: async (id, updates) => ({ id, ai: updates }),
  });
  return {
    save: () => artifacts.persistGuidedDiarizationArtifacts(meeting, SPEAKER_STATUS, TURNS),
    saveCaptions: (attemptId = 'a1') => artifacts.writeAttemptCaptionsSidecar({
      audioFile: meeting.audioPath, attemptId, transcriptMarkdown: '# Weekly\n',
      transcriptionResult: { captionCues: [{ startMs: 0, endMs: 900, text: 'Hello.' }] },
    }),
    speakersPath: path.join(recordingsDir, 'weekly.speakers.json'),
    files: () => fs.readdirSync(recordingsDir).sort(),
  };
}

test('no name that is written while a transcription ends is longer than the scan leaves room for', async (t) => {
  const python = path.sep === '\\' ? 'python' : 'python3'; // An earlier test changes process.platform.
  const script = 'import sys; sys.path.insert(0, sys.argv[1]); import recording_file_names as names; print(len(names.LONGEST_STAGED_WRITE))';
  const room = Number(execFileSync(python, ['-c', script, path.join(__dirname, '../../backend/meetings')], { encoding: 'utf8' }));
  const added = [];
  const note = (file) => added.push(path.basename(file).replace(`.${process.pid}.`, `.${'9'.repeat(10)}.`).length - 'weekly'.length);
  const fixture = createSidecarFixture(t, {
    writeFile: async (file, ...rest) => { note(file); return fs.promises.writeFile(file, ...rest); },
    rename: async (from, to) => { note(to); return fs.promises.rename(from, to); },
  });
  await fixture.save();
  await fixture.saveCaptions('11111111-1111-4111-8111-111111111111');
  assert.equal(added.length, 4);
  assert.equal(Math.max(...added), room);
});

test('speaker and captions files are synced under a temporary name and then renamed', async (t) => {
  const writes = [];
  const fixture = createSidecarFixture(t, {
    writeFile: async (file, text, options) => {
      writes.push({ name: path.basename(file), flush: options?.flush });
      return fs.promises.writeFile(file, text, options);
    },
  });
  await fixture.save();
  await fixture.saveCaptions();
  assert.equal(writes.length, 2);
  for (const { name, flush } of writes) {
    assert.match(name, /^\..+\.tmp$/);  // Scan, search and export skip `.tmp` files.
    assert.equal(flush, true, name);
  }
  assert.deepEqual(fixture.files(), ['weekly.captions-a1.json', 'weekly.md', 'weekly.speakers.json']);
  assert.ok(JSON.parse(fs.readFileSync(fixture.speakersPath, 'utf8')).sourceTranscriptHash);
});

test('an interrupted speaker or captions write leaves the old file and no temporary one', async (t) => {
  for (const [step, promises] of [
    ['write', { writeFile: async (file, text) => { fs.writeFileSync(file, text.slice(0, 5)); throw new Error('disk full'); } }],
    ['rename', { rename: async () => { throw new Error('disk full'); } }],
  ]) {
    const fixture = createSidecarFixture(t, promises);
    fs.writeFileSync(fixture.speakersPath, 'old');
    await assert.rejects(fixture.save(), /disk full/, step);
    await assert.rejects(fixture.saveCaptions(), /disk full/, step);
    assert.equal(fs.readFileSync(fixture.speakersPath, 'utf8'), 'old', step);
    assert.deepEqual(fixture.files(), ['weekly.md', 'weekly.speakers.json'], step);
  }
});

test('a file that is locked for a moment does not lose the speaker file', async (t) => {
  let refusals = 2;
  const fixture = createSidecarFixture(t, {
    rename: async (from, to) => {
      if (refusals > 0) {
        refusals -= 1;
        throw Object.assign(new Error('locked'), { code: 'EPERM' });
      }
      return fs.promises.rename(from, to);
    },
  });
  await fixture.save();
  assert.equal(refusals, 0);
  assert.deepEqual(fixture.files(), ['weekly.md', 'weekly.speakers.json']);
});
