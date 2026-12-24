'use strict';

/** Retry with an engine that the renderer names: what main accepts, refuses and saves. */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createTranscriptionService } = require('../../src/main/transcription-service');
const { resolveTranscriptionRequest } = require('../../src/main/transcription-engine-resolver');
const { ADAPTERS, getAdapterSpec } = require('../../src/main/transcription-engine-catalog');
const { describeRetryEngine, resolveTranscriptionRetryAvailability, savedRequestRunsOnGpu } = require('../../src/renderer/transcription-retry-helpers');

const QWEN = 'qwen3-asr';
const MODEL = 'qwen3-asr-0.6b';
const LARGE = 'qwen3-asr-1.7b';
const ATTEMPT = '00000000-0000-4000-8000-000000000001';

/** Runs the test as another system, because the choice of CPU or GPU depends on it. */
function onPlatform(t, platform, arch) {
  for (const [key, value] of Object.entries({ platform, arch })) {
    const original = Object.getOwnPropertyDescriptor(process, key);
    Object.defineProperty(process, key, { ...original, value });
    t.after(() => Object.defineProperty(process, key, original));
  }
}

/** Like createHarness, the computer has no CUDA unless the test says so. A request that names its device keeps it. */
function savedRequest(selection, { platform = process.platform, arch = process.arch, hasCuda13 = false } = {}) {
  const resolved = resolveTranscriptionRequest(selection, { platform, arch, osRelease: '24.0.0', cpuSupportsAvx2: true, hasCuda13 });
  assert.equal(resolved.ok, true, resolved.message);
  return { ...resolved.request, attemptId: ATTEMPT };
}

function createHarness({
  request = null, meeting = {}, kept = null, parakeet = 'ready', qwen = 'ready', models = [MODEL], cuda = false, onStatus = () => {},
} = {}) {
  const row = {
    id: 'm1', title: 'Weekly', audioPath: '/rec/a.opus', transcriptPath: '/rec/a.md',
    transcriptionStatus: 'failed', language: 'en', ...(request ? { transcriptionRequest: request } : {}), ...meeting,
  };
  const staged = [];
  const handlers = {};
  const spawned = [];
  const service = createTranscriptionService({
    listMeetings: async () => [{ ...row }],
    app: { getPath: () => '/tmp/avanevis-retry-test', isPackaged: false },
    path,
    fs: { promises: {}, existsSync: () => false },
    os,
    pythonConfig: { backendPath: '/tmp/backend', pythonPath: 'python' },
    spawnTrackedPython: () => { spawned.push(1); return new EventEmitter(); },
    getBackendModuleArgs: (name, args) => [name, ...args],
    enqueueAiComputeAction: () => new Promise(() => {}),
    getCachedCudaStatus: () => ({ available: false }),
    detectQwen3AsrCuda13: async () => cuda,
    detectCpuAvx2SupportImplementation: () => true,
    buildCudaRuntimeEnv: (env) => env || {},
    getAiAddonRuntimeOptions: () => ({}),
    collectPythonProcessOutput: () => ({ getStdout: () => '', getStderr: () => '', assertStdoutWithinLimit() {} }),
    runWallClockComputeAction: async ({ label, action }) => (String(label).startsWith('Meeting lookup')
      ? { ...row }
      : action((proc) => proc, { signal: undefined })),
    sendToRenderer() {},
    appendSpawnLogBuffer: (buffer) => buffer,
    appendSpawnJsonStdout: (buffer) => buffer,
    assertTrustedRendererSender() {},
    getRecordingsDir: () => '/rec',
    assertSafeExistingRecordingAudioPath: (value) => value,
    assertSafeExistingSegmentsPath: (value) => value,
    assertSafeExistingTranscriptPath: (value) => value,
    terminateProcessBestEffort: async () => {},
    summarizeDiarizationError: (value) => value,
    sanitizeTranscriptionError: (value) => value,
    buildTranscriptionPlaceholderMarkdown: () => '',
    consumeCapturedTranscriptionRequest: () => kept,
    stageTranscriptionRequest: async (_id, next) => {
      staged.push({ ...next });
      return { ...row, transcriptionRequest: { ...next } };
    },
    getParakeetStatusForImport: async (options) => { onStatus(); return { status: parakeet, adapterId: options.adapterId }; },
    getQwen3AsrStatusImplementation: async (options) => {
      onStatus();
      return {
        supported: true, status: qwen, runtime: { installed: true, device: options.device },
        models: models.map((id) => ({ id, status: qwen, ready: qwen === 'ready', installed: true })),
      };
    },
    setupQwen3AsrImplementation: async () => { throw new Error('Retry must not start a download'); },
    setupParakeetImplementation: async () => { throw new Error('Retry must not start a download'); },
  });
  service.registerIpc({ handle: (channel, handler) => { handlers[channel] = handler; } });
  return {
    row, service, staged, spawned,
    jobs: () => service.getTranscriptionQueueStatePayload().jobs.map((job) => job.meetingId),
    /** The saved request of an accepted Retry, or the error of a refused one. */
    async retry(transcriptionSelection) {
      const call = handlers['retry-transcription']({}, { meetingId: 'm1', ...(transcriptionSelection ? { transcriptionSelection } : {}) });
      const refused = call.then(() => null, (error) => error);
      for (let tries = 0; tries < 200; tries += 1) {
        const error = await Promise.race([refused, new Promise((resolve) => { setTimeout(resolve, 5, 'waiting'); })]);
        if (error !== 'waiting') return { error };
        if (this.jobs().length) return { request: staged.at(-1) };
      }
      throw new Error('Retry neither queued nor refused');
    },
  };
}

test('Retry with the engine the renderer names keeps the language saved with the recording', async () => {
  const cases = [
    // Audio only: no request, so the language is on the recording.
    [{ meeting: { language: 'fr' } }, { engine: QWEN, modelId: MODEL }, QWEN, 'fr'],
    [{ request: savedRequest({ engine: 'parakeet', language: 'de' }), meeting: { language: 'en' } }, { engine: QWEN, modelId: MODEL }, QWEN, 'de'],
    [{ request: savedRequest({ engine: QWEN, language: 'es' }), meeting: { language: 'en' } }, { engine: 'parakeet' }, 'parakeet', 'es'],
    [{ request: { schemaVersion: 1, engine: 'whisper', language: 'zh', modelSize: 'small' } }, { engine: QWEN, modelId: MODEL }, QWEN, 'zh'],
    // A selection with its own language still wins.
    [{ meeting: { language: 'fr' } }, { engine: 'parakeet', language: 'it' }, 'parakeet', 'it'],
  ];
  for (const [options, selection, engine, language] of cases) {
    const h = createHarness(options);
    const { request, error } = await h.retry(selection);
    assert.equal(error, undefined, error?.message);
    assert.deepEqual([request.engine, request.language], [engine, language]);
    assert.notEqual(request.attemptId, ATTEMPT);
  }
});

test('Retry refuses a saved language that the named engine cannot transcribe, and saves nothing', async () => {
  for (const [options, selection, code] of [
    [{ meeting: { language: 'bg' } }, { engine: QWEN, modelId: MODEL }, 'QWEN3_ASR_UNSUPPORTED_LANGUAGE'],
    [{ request: savedRequest({ engine: QWEN, language: 'fa' }) }, { engine: 'parakeet' }, 'PARAKEET_UNSUPPORTED_LANGUAGE'],
  ]) {
    const h = createHarness(options);
    const { error } = await h.retry(selection);
    assert.equal(error?.code, code);
    assert.deepEqual([h.staged, h.jobs()], [[], []]);
  }
});

test('Retry with a named engine that is not set up is refused before the saved request changes', async () => {
  for (const [selection, states, message] of [
    [{ engine: QWEN, modelId: MODEL }, { qwen: 'not-installed' }, /Qwen3-ASR needs setup in Settings/],
    [{ engine: QWEN, modelId: MODEL }, { qwen: 'repair-required' }, /Qwen3-ASR needs setup in Settings/],
    [{ engine: QWEN, modelId: 'qwen3-asr-1.7b' }, {}, /Qwen3-ASR needs setup in Settings/],
    [{ engine: 'parakeet' }, { parakeet: 'not-installed' }, /Parakeet needs setup in Settings/],
    [{ engine: 'parakeet' }, { parakeet: 'device-unavailable' }, /Parakeet needs setup in Settings/],
  ]) {
    const h = createHarness({ ...states, meeting: { transcriptionStatus: 'pending' } });
    const { error } = await h.retry(selection);
    assert.equal(error?.code, 'TRANSCRIPTION_SETUP_REQUIRED', JSON.stringify(selection));
    assert.match(error.message, message);
    assert.deepEqual([h.staged, h.jobs(), h.spawned], [[], [], []]);
  }
});

test('Retry without a named engine still uses the saved request and does not ask for a status', async () => {
  const request = savedRequest({ engine: 'parakeet', language: 'de' });
  const h = createHarness({ request, onStatus: () => { throw new Error('no status needed'); } });
  const result = await h.retry();
  assert.equal(result.error, undefined, result.error?.message);
  assert.deepEqual({ ...result.request, attemptId: ATTEMPT }, request);
});

test('a request saved for the GPU never moves to an engine that runs on the CPU', async (t) => {
  onPlatform(t, 'linux', 'x64');
  const linux = { platform: 'linux', arch: 'x64' };
  const parakeetGpu = savedRequest({ engine: 'parakeet', language: 'en', device: 'cuda' }, linux);
  const parakeetCpu = savedRequest({ engine: 'parakeet', language: 'en', device: 'cpu' }, linux);
  const qwenGpu = savedRequest({ engine: QWEN, language: 'en', device: 'cuda' }, linux);
  const qwen = { engine: QWEN, modelId: MODEL };
  for (const [request, selection, cuda, device] of [
    [parakeetGpu, qwen, false, null],
    [parakeetGpu, { ...qwen, device: 'cpu' }, true, null],
    [parakeetGpu, qwen, true, 'cuda'],
    [parakeetCpu, qwen, false, 'cpu'],
    [qwenGpu, { engine: 'parakeet', device: 'cpu' }, true, null],
    [qwenGpu, { engine: 'parakeet', device: 'cuda' }, true, 'parakeet-onnx-linux-cuda-v1'],
  ]) {
    const h = createHarness({ request, cuda });
    const result = await h.retry(selection);
    const label = JSON.stringify([request.engine, selection, cuda]);
    if (device === null) {
      assert.equal(result.error?.code, 'TRANSCRIPTION_GPU_REQUIRED', label);
      assert.match(result.error.message, /saved to run on the GPU/, label);
      assert.deepEqual([h.staged, h.jobs()], [[], []], label);
    } else {
      assert.equal(result.request?.device || result.request?.adapterId, device, `${label} ${result.error?.message}`);
    }
  }
});

/** What the renderer sends for the row it sees, with both engines ready unless the test says otherwise. */
function askRenderer(harness, { activeEngine, modelId = MODEL, parakeet = 'ready', models = [MODEL, LARGE], contextTerms = '' }) {
  return resolveTranscriptionRetryAvailability(harness.row, {
    preferences: { activeEngine, transcriptionLanguage: 'fr', qwen3Asr: { modelId, contextTerms } },
    parakeetStatus: { status: parakeet },
    qwenStatus: { status: 'ready', supported: true, models: models.map((id) => ({ id, status: 'ready', ready: true })) },
  });
}

test('after a failed save Retry runs the engine and the model that the renderer names', async () => {
  const keptQwen = savedRequest({ engine: QWEN, modelId: LARGE, language: 'de', contextTerms: 'Tehran' });
  const keptParakeet = savedRequest({ engine: 'parakeet', language: 'de' });
  for (const [kept, choice, expected] of [
    // Another engine than the kept one.
    [keptQwen, { activeEngine: 'parakeet' }, { engine: 'parakeet', language: 'de' }],
    [keptParakeet, { activeEngine: QWEN }, { engine: QWEN, modelId: MODEL, language: 'de' }],
    // The chosen engine is not ready, and the other one takes over by name.
    [keptQwen, { activeEngine: QWEN, models: [] }, { engine: 'parakeet', language: 'de' }],
    // Another model of the kept engine: the language and the vocabulary of the recording stay.
    [keptQwen, { activeEngine: QWEN, contextTerms: 'other' }, { engine: QWEN, modelId: MODEL, language: 'de', contextTerms: 'Tehran' }],
    // The same engine and model: exactly the kept request.
    [keptQwen, { activeEngine: QWEN, modelId: LARGE, contextTerms: 'other' }, keptQwen],
    [keptParakeet, { activeEngine: 'parakeet' }, keptParakeet],
  ]) {
    const label = JSON.stringify([kept.engine, choice]);
    const h = createHarness({ kept, models: [MODEL, LARGE], meeting: SCANNED.waiting });
    const retry = askRenderer(h, choice);
    const { request, error } = await h.retry(retry.selection);
    assert.equal(error, undefined, `${label} ${error?.message}`);
    for (const key of Object.keys(expected).filter((name) => name !== 'attemptId')) assert.equal(request[key], expected[key], `${label} ${key}`);
    assert.equal(request.engine, retry.engine, label);
    assert.match(retry.runLabel, request.engine === 'parakeet' ? /^Parakeet v3$/ : (request.modelId === LARGE ? /^Qwen3-ASR 1\.7B$/ : /^Qwen3-ASR 0\.6B$/), label);
  }
  // No engine is ready: main uses the kept request, which the renderer cannot see, so it names none.
  const h = createHarness({ kept: keptQwen, meeting: { transcriptionStatus: 'pending' } });
  const retry = askRenderer(h, { activeEngine: 'parakeet', parakeet: 'not-installed' });
  assert.deepEqual([retry.selection, retry.runLabel], [null, '']);
  assert.equal((await h.retry(retry.selection)).request.engine, QWEN);
});

test('from Parakeet to Qwen3-ASR, the detected language wins over the label and over the caller', async () => {
  const label = (language) => savedRequest({ engine: 'parakeet', language });
  const heard = (detectedLanguage, languageSource = 'parakeet-v3-auto') => ({ detectedLanguage, languageSource });
  const toQwen = { engine: QWEN, modelId: MODEL };
  for (const [options, selection, language] of [
    [{ request: label('en'), meeting: heard('de') }, toQwen, 'de'],
    [{ request: label('auto'), meeting: heard('de') }, toQwen, 'de'],
    [{ request: label('en'), meeting: heard('de') }, { ...toQwen, language: 'fr' }, 'de'],
    [{ meeting: { language: 'en', ...heard('de') } }, toQwen, 'de'],
    // Qwen3-ASR cannot take the detected one, nothing was detected, or something else than Parakeet v3 wrote it.
    [{ request: label('en'), meeting: heard('bg') }, toQwen, 'en'],
    [{ request: label('en'), meeting: heard('auto') }, toQwen, 'en'],
    [{ request: label('en') }, toQwen, 'en'],
    [{ request: label('en'), meeting: heard('de', 'qwen3-asr-detected') }, toQwen, 'en'],
    [{ request: label('en'), meeting: heard('en', 'parakeet-v2-en') }, toQwen, 'en'],
    // The language of a Qwen3-ASR request was chosen for Qwen3-ASR, and Parakeet detects it by itself.
    [{ request: savedRequest({ engine: QWEN, language: 'en' }), meeting: heard('de'), models: [LARGE] }, { engine: QWEN, modelId: LARGE }, 'en'],
    [{ request: savedRequest({ engine: QWEN, language: 'en' }), meeting: heard('de') }, { engine: 'parakeet' }, 'en'],
  ]) {
    const h = createHarness(options);
    const { request, error } = await h.retry(selection);
    const text = JSON.stringify([options.request?.engine, options.meeting, selection]);
    assert.equal(error, undefined, `${text} ${error?.message}`);
    assert.equal(request.language, language, text);
    // The renderer checks and names the same language.
    const activeEngine = selection.engine;
    assert.equal(askRenderer(h, { activeEngine, modelId: selection.modelId }).language, language, text);
  }
});

// As backend/meetings/scan_sync.py writes them (pinned in tests/python/test_scan_and_sync_steps.py). The language is a guess.
const GUESS = { language: 'en', model: 'unknown', transcriptionError: null };
const SCANNED = {
  finished: { ...GUESS, transcriptionStatus: 'completed', transcriptionResult: { schemaVersion: 1, engine: 'unknown', artifactRevision: null } },
  waiting: { ...GUESS, transcriptionStatus: 'pending' },
  'audio only': { ...GUESS, transcriptionStatus: 'failed', transcriptionError: 'AUDIO_ONLY_NOT_TRANSCRIBED' },
};

test('a language that the scan only guessed is never forced on Qwen3-ASR', async () => {
  const heard = { detectedLanguage: 'de', languageSource: 'parakeet-v3-auto' };
  for (const [name, extra, choice, engine, language, text] of [
    ['finished', {}, { activeEngine: QWEN }, 'parakeet', 'auto', 'Uses Parakeet v3.'],
    ['finished', {}, { activeEngine: QWEN, parakeet: 'not-installed' }, QWEN, 'auto', 'Uses Qwen3-ASR 0.6B.'],
    ['waiting', {}, { activeEngine: QWEN }, QWEN, 'auto', 'Uses Qwen3-ASR 0.6B.'],
    ['waiting', {}, { activeEngine: QWEN, models: [] }, 'parakeet', 'auto', 'Uses Parakeet v3.'],
    ['waiting', {}, { activeEngine: 'parakeet' }, 'parakeet', 'auto', ''],
    ['waiting', heard, { activeEngine: QWEN }, QWEN, 'de', 'Uses Qwen3-ASR 0.6B, in German.'],
    ['audio only', {}, { activeEngine: QWEN }, QWEN, 'auto', 'Uses Qwen3-ASR 0.6B.'],
    // The same rows with a model: somebody chose the language with it.
    ['finished', { model: 'small' }, { activeEngine: QWEN, parakeet: 'not-installed' }, QWEN, 'en', 'Uses Qwen3-ASR 0.6B, in English.'],
    ['waiting', { model: MODEL }, { activeEngine: QWEN }, QWEN, 'en', 'Uses Qwen3-ASR 0.6B, in English.'],
  ]) {
    const label = JSON.stringify([name, extra, choice]);
    const h = createHarness({ meeting: { ...SCANNED[name], ...extra } });
    const retry = askRenderer(h, choice);
    assert.equal(describeRetryEngine(retry), text, label);
    const { request, error } = await h.retry(retry.selection);
    assert.equal(error, undefined, `${label} ${error?.message}`);
    assert.deepEqual([request.engine, request.language, retry.engine, retry.language], [engine, language, engine, language], label);
  }
});

test('the resume and a Retry without a selection do not save the guess as a chosen language', async () => {
  const resumed = createHarness({ meeting: SCANNED.waiting });
  await resumed.service.resumePendingTranscriptions({});
  assert.deepEqual(resumed.staged.map(({ engine, language }) => [engine, language]), [['parakeet', 'auto']]);
  const { request } = await createHarness({ meeting: SCANNED.waiting }).retry();
  assert.deepEqual([request.engine, request.language], ['parakeet', 'auto']);
  // A request that was kept for the row has the language that the user chose.
  const kept = savedRequest({ engine: 'parakeet', language: 'en' });
  const chosen = await createHarness({ kept, meeting: SCANNED.waiting }).retry({ engine: QWEN, modelId: MODEL });
  assert.deepEqual([chosen.request.engine, chosen.request.language], [QWEN, 'en']);
});

test('a refused Retry after a failed save says which engine and model the recording was made for', async (t) => {
  onPlatform(t, 'linux', 'x64');
  const linux = { platform: 'linux', arch: 'x64' };
  const small = / This recording was made for Qwen3-ASR 0\.6B\. To use it, choose Qwen3-ASR 0\.6B in Settings > Transcription, then retry\.$/;
  for (const [kept, options, selection, code, text] of [
    [{ engine: QWEN, language: 'en', device: 'cuda' }, {}, { engine: 'parakeet', device: 'cpu' }, 'TRANSCRIPTION_GPU_REQUIRED', small],
    [{ engine: QWEN, language: 'fa' }, {}, { engine: 'parakeet' }, 'PARAKEET_UNSUPPORTED_LANGUAGE', small],
    [{ engine: QWEN, language: 'en' }, {}, { engine: QWEN, modelId: LARGE }, 'TRANSCRIPTION_SETUP_REQUIRED', small],
    [{ engine: 'parakeet', language: 'bg' }, {}, { engine: QWEN, modelId: MODEL }, 'QWEN3_ASR_UNSUPPORTED_LANGUAGE', / made for Parakeet v3\. To use it, choose Parakeet v3 in /],
  ]) {
    const h = createHarness({ kept: savedRequest(kept, linux), meeting: SCANNED.waiting, ...options });
    const { error } = await h.retry(selection);
    assert.equal(error?.code, code);
    assert.match(error.message, text);
    assert.deepEqual([h.staged, h.jobs()], [[], []]);
  }
  // A request that History shows needs no such sentence.
  const shown = await createHarness({ request: savedRequest({ engine: QWEN, language: 'fa' }, linux) }).retry({ engine: 'parakeet' });
  assert.doesNotMatch(shown.error.message, /was made for/);
});

test('what the renderer offers is what main does, and what it refuses main refuses', async (t) => {
  onPlatform(t, 'linux', 'x64');
  const linux = { platform: 'linux', arch: 'x64' };
  const model = (state) => ({ id: MODEL, status: state, ready: state === 'ready' });
  const saved = (engine, extra) => (language) => savedRequest({ engine, language, ...extra }, linux);
  const SAVED = {
    none: { build: () => null, languages: ['en', 'fa', 'bg', 'xx'] },
    whisper: { build: (language) => ({ engine: 'whisper', language, modelSize: 'small' }), languages: ['en', 'fa', 'bg', 'xx'] },
    'parakeet cpu': { build: saved('parakeet', { device: 'cpu' }), languages: ['en', 'bg'] },
    'parakeet cuda': { build: saved('parakeet', { device: 'cuda' }), languages: ['en', 'bg'] },
    'qwen cpu': { build: saved(QWEN, { device: 'cpu', contextTerms: 'metformin' }), languages: ['en', 'fa'] },
    'qwen cuda': { build: saved(QWEN, { device: 'cuda' }), languages: ['en', 'fa'] },
  };
  const checks = [];
  let offered = 0;
  let refused = 0;
  for (const [name, { build, languages }] of Object.entries(SAVED)) {
    for (const language of languages) {
      for (const activeEngine of ['parakeet', QWEN]) {
        for (const device of ['cpu', 'cuda']) {
          for (const parakeet of ['ready', 'not-installed']) {
            for (const qwen of ['ready', 'not-installed']) {
              const label = JSON.stringify({ name, language, activeEngine, device, parakeet, qwen });
              const request = build(language);
              const harness = createHarness({ request, meeting: { language }, parakeet, qwen, cuda: device === 'cuda' });
              const adapterId = `parakeet-onnx-linux-${device}-v1`;
              const retry = resolveTranscriptionRetryAvailability(harness.row, {
                preferences: { activeEngine, transcriptionLanguage: 'fr', parakeet: { adapterId, device }, qwen3Asr: { modelId: MODEL } },
                parakeetStatus: { status: parakeet, adapterId, device },
                qwenStatus: { status: qwen, supported: true, device, models: [model(qwen)] },
              });
              checks.push((async () => {
                if (!retry.available) {
                  refused += 1;
                  // A caller that asks all the same gets the same answer from main.
                  const savedEngine = request?.engine === QWEN ? QWEN : 'parakeet';
                  const selection = activeEngine === savedEngine ? undefined
                    : { engine: activeEngine, ...(activeEngine === QWEN ? { modelId: MODEL } : { adapterId, device }) };
                  assert.equal((await harness.retry(selection)).error?.code, retry.code, label);
                  return;
                }
                offered += 1;
                const result = await harness.retry(retry.selection);
                if (retry.selection && retry.state !== 'ready') {
                  assert.equal(result.error?.code, 'TRANSCRIPTION_SETUP_REQUIRED', label);
                  return;
                }
                assert.equal(result.error, undefined, `${label} ${result.error?.message}`);
                assert.deepEqual([result.request.engine, result.request.language], [retry.engine, retry.language], label);
                if (request?.contextTerms) {
                  assert.equal(result.request.contextTerms || '', retry.engine === QWEN ? 'metformin' : '', label);
                  assert.equal(Boolean(retry.note), retry.engine !== QWEN, label);
                }
                if (/cuda/.test(name)) assert.match(result.request.device || result.request.adapterId, /cuda/, label);
              })());
            }
          }
        }
      }
    }
  }
  await Promise.all(checks);
  assert.equal(offered + refused, 16 * 16);
  assert.ok(offered > 100 && refused > 30, `${offered} offered, ${refused} refused`);
});

test('both sides read the GPU of a saved request the same way, for every adapter', () => {
  for (const adapterId of Object.values(ADAPTERS)) {
    assert.equal(savedRequestRunsOnGpu({ engine: 'parakeet', adapterId }), getAdapterSpec(adapterId).device !== 'cpu', adapterId);
  }
  for (const [device, gpu] of [['cpu', false], ['cuda', true], ['metal', true], [undefined, false]]) {
    assert.equal(savedRequestRunsOnGpu({ engine: QWEN, device }), gpu);
  }
});
