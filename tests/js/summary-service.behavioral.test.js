'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const confirmedHash = `sha256:${createHash('sha256').update('# Meeting\n').digest('hex')}`;
const confirmedOptions = { meetingId: 'meeting_1', summaryLanguage: 'en', summaryLanguageSource: 'chosen', sourceTranscriptHash: confirmedHash };

const { makeTempDir } = require('./temp-dir');
const { createSummaryService } = require('../../src/main/summary-service');
const { createAiAddonCancelErrorStandalone } = require('../../src/main/ai-addon-ipc');

function createProcess() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kill = () => { proc.killed = true; };
  return proc;
}

function createHarness({
  summaryExitCode = 0,
  metadataOutput = null,
  previousSummary = null,
  meetingTag = null,
  speakerNames = null,
  meetingFields = {},
  checkAiAddonSetupStatus,
  getAiAddonRuntimeOptions = (options) => options,
  resolveCudaStatusForTranscription,
  resolveSummaryCudaStatus,
  getSummaryDeviceMemory,
  buildSummaryRuntimeEnv = () => ({ LD_LIBRARY_PATH: '/managed/cuda' }),
  platform = 'win32',
  arch = platform === 'darwin' ? 'arm64' : 'x64',
  enqueueAiComputeAction = (action) => action(),
  summaryMetadata = {},
  onGenerate = () => {},
  linkedStore = null,
  waitForLibraryCommands,
} = {}) {
  const userData = makeTempDir('avanevis-summary-service-');
  const recordingsDir = path.join(userData, 'recordings');
  // The list can name a file in a linked folder by the link or by the folder behind it.
  let listedDir = recordingsDir;
  if (linkedStore) {
    const realDir = makeTempDir('avanevis-summary-other-disk-');
    fs.symlinkSync(realDir, recordingsDir, process.platform === 'win32' ? 'junction' : 'dir');
    if (linkedStore === 'folder behind it') listedDir = fs.realpathSync(realDir);
  }
  fs.mkdirSync(recordingsDir, { recursive: true });
  const transcriptPath = path.join(listedDir, 'meeting.md');
  const previousOutputJson = path.join(listedDir, 'meeting.summary.json');
  const previousOutputMarkdown = path.join(listedDir, 'meeting.summary.md');
  let generatedOutputJson = null;
  let generatedOutputMarkdown = null;
  const spawnedArgs = [];
  fs.writeFileSync(transcriptPath, '# Meeting\n');

  const meeting = {
    id: 'meeting_1',
    transcriptPath,
    transcriptionStatus: 'completed',
    language: 'en',
    ...(meetingTag ? { tag: meetingTag } : {}),
    ...meetingFields,
    ai: {
      ...(speakerNames ? { diarization: { speakerNames } } : {}),
      summary: previousSummary || {
        status: 'completed',
        jsonPath: previousOutputJson,
        markdownPath: previousOutputMarkdown,
      },
    },
  };
  const summaryResult = {
    metadata: {
      profile: 'balanced',
      model: 'qwen3.5-9b-q4-k-m',
      generatedAt: '2026-07-10T00:00:00.000Z',
      sourceTranscriptHash: confirmedHash,
      language: 'en', languageSource: 'chosen', transcriptLanguage: 'en', languageCheck: 'passed',
      modelId: 'qwen3.5-9b-q4-k-m', languagePolicyVersion: 'summary-language-v6',
      ...summaryMetadata,
    },
    summary: { overview: 'new summary' },
  };

  const service = createSummaryService({
    app: { getPath: () => userData },
    path,
    fs,
    pythonConfig: { backendPath: recordingsDir },
    waitForLibraryCommands,
    spawnTrackedPython(args) {
      spawnedArgs.push([...args]);
      const proc = createProcess();
      const joined = args.join(' ');
      if (joined.includes('meeting_manager') && joined.includes(' get ')) {
        setImmediate(() => {
          proc.stdout.emit('data', Buffer.from(JSON.stringify(meeting)));
          proc.emit('close', 0);
        });
      } else if (joined.includes('update-ai')) {
        setImmediate(() => {
          const metadataIndex = args.indexOf('--summary-json');
          const committedSummary = JSON.parse(args[metadataIndex + 1]);
          proc.stdout.emit('data', Buffer.from(metadataOutput ?? JSON.stringify({
            ...meeting,
            ai: { summary: committedSummary },
          })));
          proc.emit('close', 0);
        });
      } else {
        setImmediate(() => {
          onGenerate(transcriptPath);
          if (summaryExitCode === 0) {
            const outputJsonIndex = args.indexOf('--output-json');
            const outputMarkdownIndex = args.indexOf('--output-markdown');
            generatedOutputJson = args[outputJsonIndex + 1].replace(/\.tmp$/, '');
            generatedOutputMarkdown = args[outputMarkdownIndex + 1].replace(/\.tmp$/, '');
            fs.writeFileSync(args[outputJsonIndex + 1], JSON.stringify({ overview: 'new summary' }));
            fs.writeFileSync(args[outputMarkdownIndex + 1], '# New summary\n');
            proc.stdout.emit('data', Buffer.from(JSON.stringify(summaryResult)));
          } else {
            proc.stderr.emit('data', Buffer.from('summary generation failed'));
          }
          proc.emit('close', summaryExitCode);
        });
      }
      return proc;
    },
    getBackendModuleArgs: (moduleName, extraArgs = []) => ['-m', moduleName, ...extraArgs],
    enqueueAiComputeAction,
    createAiAddonCancelError: createAiAddonCancelErrorStandalone,
    getAiAddonRuntimeOptions,
    resolveCudaStatusForTranscription,
    resolveSummaryCudaStatus,
    getSummaryDeviceMemory,
    buildSummaryRuntimeEnv,
    buildSummaryArgs: (options) => [
      '-m', 'summaries.summary_runner',
      '--output-json', options.outputJson,
      '--output-markdown', options.outputMarkdown,
      '--language', options.summaryLanguage,
      '--language-source', options.summaryLanguageSource,
      ...(options.transcriptLanguage ? ['--transcript-language', options.transcriptLanguage] : []),
      '--source-transcript-hash', options.sourceTranscriptHash,
      '--model-id', options.modelId,
      '--speaker-names-json', JSON.stringify(options.speakerNames),
      ...(options.tag ? ['--tag', options.tag] : []),
      ...(options.template ? ['--template', options.template] : []),
    ],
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
    sendToRenderer() {},
    appendSpawnLogBuffer: (buffer, chunk) => buffer + String(chunk),
    appendSpawnJsonStdout: (buffer, chunk) => buffer + String(chunk),
    assertTrustedRendererSender() {},
    assertSafeExistingTranscriptPath: (value) => value,
    assertSafeExistingSegmentsPath: (value) => value,
    terminateProcessBestEffort: async (proc) => proc?.kill(),
    summarizeSummaryValidationError: (value) => value || 'summary failed',
    platform,
    arch,
    checkAiAddonSetupStatus: checkAiAddonSetupStatus || (async () => ({
      features: { summary: { status: 'ready', setupComplete: true, modelId: 'qwen3.5-9b-q4-k-m', cache: { valid: true }, runtimeCache: { valid: true } } },
    })),
    getSummaryArtifactForPlatform: () => ({ modelId: 'qwen3.5-9b-q4-k-m', modelLabel: 'Test', filename: 'model.gguf' }),
    getSummaryArtifactPath: () => path.join(userData, 'model.gguf'),
    getSummaryRuntimeDir: () => path.join(userData, 'runtime'),
  });

  const handlers = {};
  service.registerIpc({ handle(channel, handler) { handlers[channel] = handler; } });
  return {
    handlers,
    recordingsDir,
    transcriptPath,
    outputJson: previousOutputJson,
    outputMarkdown: previousOutputMarkdown,
    getGeneratedPaths: () => ({ outputJson: generatedOutputJson, outputMarkdown: generatedOutputMarkdown }),
    getSpawnedArgs: () => spawnedArgs.map((args) => [...args]),
  };
}

test('generate-summary stays fail-closed before spawning preflight when the feature is unsupported', async () => {
  const { handlers, getSpawnedArgs } = createHarness({
    platform: 'linux',
    checkAiAddonSetupStatus: async () => ({
      features: {
        summary: {
          status: 'unsupported',
          setupComplete: false,
          availability: {
            reason: 'Local summaries are not available on Linux in this version. They will return in a future Linux update.',
          },
        },
      },
    }),
  });

  await assert.rejects(
    handlers['generate-summary']({ sender: {} }, confirmedOptions),
    /not available on Linux in this version/,
  );
  assert.deepEqual(getSpawnedArgs(), []);
});

const LINUX_CUDA13_RUNTIME = { id: 'llama-cpp-b13368-linux-x64-cuda-13.5', acceleration: 'cuda', cudaMajor: 13 };
const LINUX_LEGACY_CUDA12_RUNTIME = { id: 'llama-cpp-v0.3.0-linux-x64-cuda-12.8', acceleration: 'cuda' };

function linuxInstalledStatus(runtimeArtifact, overrides = {}) {
  return async () => ({ features: { summary: {
    status: 'ready', setupComplete: true, modelId: 'qwen3.5-9b-q4-k-m',
    cache: { valid: true }, runtimeCache: { valid: true, runtimeArtifact },
    ...overrides,
  } } });
}

test('Linux summary generation fails closed when the live CUDA resolver is unavailable', async () => {
  // CUDA 13 install: the CUDA 13 device check is mandatory.
  const harness = createHarness({ platform: 'linux', checkAiAddonSetupStatus: linuxInstalledStatus(LINUX_CUDA13_RUNTIME) });
  await assert.rejects(
    harness.handlers['generate-summary']({ sender: {} }, confirmedOptions),
    /CUDA 13 device check/,
  );
  assert.equal(harness.getSpawnedArgs().some((args) => args.includes('summaries.summary_runner')), false);

  // Legacy CUDA 12 install: the managed CUDA 12 resolver is mandatory.
  const legacy = createHarness({ platform: 'linux', checkAiAddonSetupStatus: linuxInstalledStatus(LINUX_LEGACY_CUDA12_RUNTIME) });
  await assert.rejects(
    legacy.handlers['generate-summary']({ sender: {} }, confirmedOptions),
    /live CUDA runtime resolver/,
  );
  assert.equal(legacy.getSpawnedArgs().some((args) => args.includes('summaries.summary_runner')), false);
});

test('Linux summary admission uses the live CUDA 13 result when the cache is cold', async (t) => {
  const readyCuda13 = {
    feature: 'summary', profile: 'cuda13',
    statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true,
    missingLibraries: [], matchedProfile: 'cuda13',
  };
  const deviceMemory = { totalBytes: 16 * 1024 ** 3 };
  const checks = [];
  const harness = createHarness({
    platform: 'linux',
    getAiAddonRuntimeOptions: (options) => ({ cudaStatus: null, summaryCudaStatus: null, ...options }),
    resolveCudaStatusForTranscription: async () => {
      checks.push('managed-cuda12-probe');
      throw new Error('Speaker Identification managed CUDA 12 must not gate a CUDA 13 summary');
    },
    resolveSummaryCudaStatus: async ({ registerProcess, cancelSignal }) => {
      assert.equal(typeof registerProcess, 'function');
      assert.ok(cancelSignal);
      checks.push('probe');
      return readyCuda13;
    },
    getSummaryDeviceMemory: async ({ live }) => {
      assert.equal(live, true);
      return deviceMemory;
    },
    buildSummaryRuntimeEnv: ({ runtimeArtifact }) => {
      assert.equal(runtimeArtifact.id, LINUX_CUDA13_RUNTIME.id);
      return { LD_LIBRARY_PATH: '/runtime/cuda-13.5', AVANEVIS_LLAMA_CUDA_LIBRARY_ROOT: '/runtime/cuda-13.5', AVANEVIS_LLAMA_CUDA_MAJOR: '13' };
    },
    checkAiAddonSetupStatus: async (options) => {
      const ready = options.summaryCudaStatus === readyCuda13;
      checks.push(ready ? 'ready' : 'cold');
      if (ready) {
        assert.equal(options.deviceMemory, deviceMemory);
        assert.equal(options.cudaStatus, null);
      }
      return { features: { summary: {
        status: ready ? 'ready' : 'unsupported', setupComplete: ready,
        modelId: 'qwen3.5-9b-q4-k-m', cache: { valid: true }, runtimeCache: { valid: true, runtimeArtifact: LINUX_CUDA13_RUNTIME },
        fit: { blocked: !ready, reason: 'Runtime setup needed' },
      } } };
    },
  });
  const userData = path.dirname(harness.recordingsDir);
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  // No managed CUDA 12 tree exists: CUDA 13 summaries never need it.
  assert.equal(fs.existsSync(path.join(userData, 'ai-addons', 'cuda')), false);
  await harness.handlers['generate-summary']({ sender: {} }, confirmedOptions);
  assert.deepEqual(checks, ['cold', 'cold', 'probe', 'ready']);
  assert.ok(harness.getSpawnedArgs().some((args) => args.includes('summaries.summary_runner')));
});

test('Linux summary admission refuses a GPU or driver without CUDA 13 and never falls back to CPU', async () => {
  let probes = 0;
  const harness = createHarness({
    platform: 'linux',
    checkAiAddonSetupStatus: linuxInstalledStatus(LINUX_CUDA13_RUNTIME),
    resolveSummaryCudaStatus: async () => {
      probes += 1;
      return {
        feature: 'summary', profile: 'cuda13', statusCode: 'driverTooOld', installed: true,
        deviceAvailable: true, runtimeLoadable: false, missingLibraries: [], matchedProfile: null,
        error: 'NVIDIA driver 570.10 is older than 580.65.06.',
      };
    },
    getSummaryDeviceMemory: async () => ({ totalBytes: 16 * 1024 ** 3 }),
  });
  await assert.rejects(
    harness.handlers['generate-summary']({ sender: {} }, confirmedOptions),
    /supports CUDA 13\. NVIDIA driver 570\.10 is older than 580\.65\.06\. CPU mode is not supported\./,
  );
  assert.equal(probes, 1);
  assert.equal(harness.getSpawnedArgs().some((args) => args.includes('summaries.summary_runner')), false);
});

test('Linux legacy CUDA 12 summary install keeps the managed CUDA 12 gate until Repair', async (t) => {
  const readyCuda12 = {
    statusCode: 'ready', installed: true, deviceAvailable: true, runtimeLoadable: true,
    missingLibraries: [], matchedProfile: 'cuda12',
  };
  const order = [];
  const harness = createHarness({
    platform: 'linux',
    resolveCudaStatusForTranscription: async () => { order.push('cuda12'); return readyCuda12; },
    resolveSummaryCudaStatus: async () => { order.push('cuda13'); throw new Error('must not run for a legacy runtime'); },
    getSummaryDeviceMemory: async () => ({ totalBytes: 16 * 1024 ** 3 }),
    checkAiAddonSetupStatus: async (options = {}) => {
      if (options.deviceMemory) assert.equal(options.cudaStatus, readyCuda12);
      return linuxInstalledStatus(LINUX_LEGACY_CUDA12_RUNTIME)();
    },
  });
  t.after(() => fs.rmSync(path.dirname(harness.recordingsDir), { recursive: true, force: true }));
  await harness.handlers['generate-summary']({ sender: {} }, confirmedOptions);
  assert.deepEqual(order, ['cuda12']);
  assert.ok(harness.getSpawnedArgs().some((args) => args.includes('summaries.summary_runner')));

  const notReady = createHarness({
    platform: 'linux',
    resolveCudaStatusForTranscription: async () => ({ ...readyCuda12, statusCode: 'missing', runtimeLoadable: false, matchedProfile: null }),
    getSummaryDeviceMemory: async () => ({ totalBytes: 16 * 1024 ** 3 }),
    checkAiAddonSetupStatus: linuxInstalledStatus(LINUX_LEGACY_CUDA12_RUNTIME),
  });
  await assert.rejects(
    notReady.handlers['generate-summary']({ sender: {} }, confirmedOptions),
    /managed CUDA 12 runtime and NVIDIA GPU/,
  );
});

test('a recording whose transcription has not finished is refused with what to do first, and nothing is written', async () => {
  for (const meetingFields of [
    { transcriptionStatus: 'pending' },
    { transcriptionStatus: 'failed' },
    // A "Retry transcription" that failed keeps the earlier transcript.
    { transcriptionStatus: 'failed', transcript: '# Meeting\n\nHello.' },
  ]) {
    const { handlers, getSpawnedArgs } = createHarness({ meetingFields });
    await assert.rejects(handlers['generate-summary']({ sender: {} }, confirmedOptions), {
      message: 'The transcription of this recording has not finished. Wait for it to finish, or transcribe the recording in History first.',
    });
    // Only the read of the recording ran: no summary, and no change of the library.
    assert.equal(getSpawnedArgs().length, 1, JSON.stringify(meetingFields));
  }
});

test('failed summary regeneration preserves the previously committed sidecars', async () => {
  const { handlers, outputJson, outputMarkdown } = createHarness({ summaryExitCode: 1 });
  fs.writeFileSync(outputJson, '{"overview":"old summary"}');
  fs.writeFileSync(outputMarkdown, '# Old summary\n');

  await assert.rejects(
    handlers['generate-summary']({ sender: {} }, confirmedOptions),
    /summary generation failed/,
  );

  assert.equal(fs.readFileSync(outputJson, 'utf8'), '{"overview":"old summary"}');
  assert.equal(fs.readFileSync(outputMarkdown, 'utf8'), '# Old summary\n');
});

test('successful metadata commit remains successful when update-ai stdout is malformed', async () => {
  const { handlers, outputJson, outputMarkdown, getGeneratedPaths } = createHarness({ metadataOutput: '{not-json' });
  fs.writeFileSync(outputJson, '{"overview":"old summary"}');
  fs.writeFileSync(outputMarkdown, '# Old summary\n');

  const result = await handlers['generate-summary']({ sender: {} }, confirmedOptions);

  const generated = getGeneratedPaths();
  assert.equal(fs.readFileSync(generated.outputJson, 'utf8'), '{"overview":"new summary"}');
  assert.equal(fs.readFileSync(generated.outputMarkdown, 'utf8'), '# New summary\n');
  assert.equal(fs.existsSync(outputJson), false);
  assert.equal(fs.existsSync(outputMarkdown), false);
  assert.equal(result.meeting.ai.summary.status, 'completed');
  assert.equal(result.meeting.ai.summary.jsonPath, generated.outputJson);
});

for (const linkedStore of ['link', 'folder behind it']) {
  test(`a new summary stays when recordings/ is a link and the list names the ${linkedStore}`, async (t) => {
    let harness;
    try {
      harness = createHarness({ linkedStore });
    } catch (error) {
      if (error.code === 'EPERM') return t.skip('this account may not make links');
      throw error;
    }
    fs.writeFileSync(harness.outputJson, '{"old":true}');
    fs.writeFileSync(harness.outputMarkdown, '# Old summary\n');

    await harness.handlers['generate-summary']({ sender: {} }, confirmedOptions);

    const { outputJson, outputMarkdown } = harness.getGeneratedPaths();
    assert.equal(fs.readFileSync(outputMarkdown, 'utf8'), '# New summary\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(outputJson, 'utf8')), { overview: 'new summary' });
    assert.equal(fs.existsSync(harness.outputJson), false, 'the summary before it is replaced');
    assert.equal(fs.existsSync(harness.outputMarkdown), false);
    return undefined;
  });
}

/** Waits for something that a wrong change could keep from ever happening. */
async function until(condition, what) {
  for (let turn = 0; turn < 200; turn += 1) {
    if (condition()) return;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  assert.fail(`did not happen: ${what}`);
}

/** A harness whose `waitAt`-th wait for the library takes until `end` is called. */
function createWaitingHarness(waitAt) {
  let end;
  const copying = new Promise((resolve) => { end = resolve; });
  let waits = 0;
  const harness = createHarness({ waitForLibraryCommands: async () => { waits += 1; if (waits === waitAt) await copying; } });
  return { ...harness, end, isWaiting: () => waits === waitAt, count: (command) => harness.getSpawnedArgs().filter((args) => args.includes(command)).length };
}

test('a summary waits for a delete that copies between two disks before it reads the recording', async () => {
  const { handlers, end, isWaiting, count } = createWaitingHarness(1);
  const summary = handlers['generate-summary']({ sender: {} }, confirmedOptions);
  await until(isWaiting, 'the wait before the recording is read');
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(count('get'), 0);
  end();
  await summary;
  assert.equal(count('get'), 1);
});

test('a summary that waits for a delete can be cancelled at once, and reads nothing afterwards', async () => {
  const { handlers, end, isWaiting, count } = createWaitingHarness(1);
  const ended = assert.rejects(handlers['generate-summary']({ sender: {} }, confirmedOptions), /cancelled/i);
  await until(isWaiting, 'the wait before the recording is read');
  await handlers['cancel-summary-generation']({ sender: {} });
  await ended;
  end();
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(count('get'), 0);
});

test('a finished summary waits for a delete that copies between two disks before it is saved', async () => {
  const { handlers, end, isWaiting, count } = createWaitingHarness(2);
  const saving = handlers['generate-summary']({ sender: {} }, confirmedOptions);
  await until(isWaiting, 'the wait before the summary is saved');
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(count('update-ai'), 0);
  end();
  await saving;
  assert.equal(count('update-ai'), 1);
});

for (const linkedStore of [null, 'link']) {
  test(`the summary of a recording whose name differs only in case stays${linkedStore ? ' behind a link' : ''}`, async (t) => {
    let harness;
    try {
      harness = createHarness({ linkedStore });
    } catch (error) {
      if (error.code === 'EPERM') return t.skip('this account may not make links');
      throw error;
    }
    const folder = harness.recordingsDir;
    const others = ['Meeting.md', 'Meeting.123-456-7.summary.json', 'Meeting.123-456-7.summary.md'].map((name) => path.join(folder, name));
    const isOneFile = fs.existsSync(others[0]);
    others.forEach((file) => fs.writeFileSync(file, 'other'));
    await harness.handlers['generate-summary']({ sender: {} }, confirmedOptions);
    // Where the disk takes both names for one file, they are old summaries of this recording.
    assert.deepEqual(others.map((file) => fs.existsSync(file)), [true, !isOneFile, !isOneFile]);
    return undefined;
  });
}

test('successful summary cleanup removes only same-meeting summary sidecars', async () => {
  const outsideDir = makeTempDir('avanevis-summary-outside-');
  const outsidePath = path.join(outsideDir, 'meeting.summary.json');
  fs.writeFileSync(outsidePath, 'outside');

  const harness = createHarness({
    previousSummary: {
      status: 'completed',
      jsonPath: null,
      markdownPath: null,
    },
  });
  const otherMeetingSummary = path.join(harness.recordingsDir, 'other.summary.md');
  const speakerSidecar = path.join(harness.recordingsDir, 'meeting.speakers.json');
  const orphanJson = path.join(harness.recordingsDir, 'meeting.100-200-300.summary.json');
  const orphanMarkdown = path.join(harness.recordingsDir, 'meeting.100-200-300.summary.md');
  fs.writeFileSync(otherMeetingSummary, 'other');
  fs.writeFileSync(speakerSidecar, 'speakers');
  fs.writeFileSync(orphanJson, 'orphan json');
  fs.writeFileSync(orphanMarkdown, 'orphan markdown');
  const meeting = await harness.handlers['generate-summary'](
    { sender: {} },
    confirmedOptions,
  );

  assert.equal(fs.existsSync(harness.transcriptPath), true);
  assert.equal(fs.existsSync(otherMeetingSummary), true);
  assert.equal(fs.existsSync(speakerSidecar), true);
  assert.equal(fs.existsSync(outsidePath), true);
  assert.equal(fs.existsSync(orphanJson), false);
  assert.equal(fs.existsSync(orphanMarkdown), false);
  assert.equal(fs.existsSync(meeting.jsonPath), true);
  assert.equal(fs.existsSync(meeting.markdownPath), true);
});

for (const hostilePathKind of ['transcript', 'other-meeting', 'outside']) {
  test(`hostile previous summary metadata cannot delete ${hostilePathKind} files`, async () => {
    const outsideDir = makeTempDir('avanevis-summary-hostile-');
    const harness = createHarness();
    const otherMeetingSummary = path.join(harness.recordingsDir, 'other.summary.json');
    const outsideSummary = path.join(outsideDir, 'meeting.summary.json');
    fs.writeFileSync(otherMeetingSummary, 'other');
    fs.writeFileSync(outsideSummary, 'outside');
    const hostilePath = hostilePathKind === 'transcript'
      ? harness.transcriptPath
      : hostilePathKind === 'other-meeting'
        ? otherMeetingSummary
        : outsideSummary;

    // The preflight meeting object is closed over by the harness; mutate the
    // returned metadata through the file paths it exposes before generation.
    const preflightProcMeeting = {
      status: 'completed',
      jsonPath: hostilePath,
      markdownPath: hostilePath,
    };
    // Rebuild with hostile persisted metadata so real generate-summary cleanup runs.
    const hostileHarness = createHarness({ previousSummary: preflightProcMeeting });
    const hostileOther = path.join(hostileHarness.recordingsDir, 'other.summary.json');
    if (hostilePathKind === 'other-meeting') {
      preflightProcMeeting.jsonPath = hostileOther;
      preflightProcMeeting.markdownPath = hostileOther;
      fs.writeFileSync(hostileOther, 'other');
    } else if (hostilePathKind === 'transcript') {
      preflightProcMeeting.jsonPath = hostileHarness.transcriptPath;
      preflightProcMeeting.markdownPath = hostileHarness.transcriptPath;
    }

    await hostileHarness.handlers['generate-summary']({ sender: {} }, confirmedOptions);
    const protectedPath = hostilePathKind === 'transcript'
      ? hostileHarness.transcriptPath
      : hostilePathKind === 'other-meeting'
        ? hostileOther
        : outsideSummary;
    assert.equal(fs.existsSync(protectedPath), true);
  });
}

for (const language of [undefined, 'xx', 'unknown', 'ES', 'en;--model']) {
  test(`unavailable language ${language} rejects before inference and preserves prior output`, async () => {
    const harness = createHarness();
    fs.writeFileSync(harness.outputMarkdown, 'prior summary');
    await assert.rejects(harness.handlers['generate-summary']({}, { ...confirmedOptions, summaryLanguage: language }), /can’t write a summary in that language/);
    assert.equal(harness.getSpawnedArgs().length, 1);
    assert.equal(fs.readFileSync(harness.outputMarkdown, 'utf8'), 'prior summary');
  });
}

test('the summary language, its source, the recording language and the check are all saved', async () => {
  const cases = [
    // An English summary of an Italian recording that says Bulgarian on Record: the words win.
    [{ textLanguage: 'it', language: 'bg' }, 'en', 'chosen', 'it', 'unsure'],
    [{ textLanguage: 'it', language: 'bg' }, 'it', 'recording', 'it', 'passed'],
    // Too little speech: the choice on Record. With Auto it counts as English, and the runner is not told so.
    [{ textLanguage: null, language: 'fa' }, 'fa', 'recording', 'fa', 'passed'],
    [{ textLanguage: null, language: 'auto' }, 'en', 'recording', null, 'passed'],
    [{ textLanguage: null, language: 'auto' }, 'fa', 'chosen', null, 'passed'],
  ];
  for (const [meetingFields, language, languageSource, known, languageCheck] of cases) {
    const transcriptLanguage = known || 'en';
    const harness = createHarness({ meetingFields, summaryMetadata: { language, languageSource, transcriptLanguage: known || undefined, languageCheck } });
    const result = await harness.handlers['generate-summary']({}, {
      // What the page says about the recording is not used.
      ...confirmedOptions, summaryLanguage: language, summaryLanguageSource: languageSource, transcriptLanguage: 'de',
    });
    const args = harness.getSpawnedArgs()[1];
    assert.deepEqual(
      ['--language', '--language-source', '--transcript-language'].map((flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null)),
      [language, languageSource, known],
    );
    const saved = result.meeting.ai.summary;
    assert.deepEqual(
      { language: saved.language, languageSource: saved.languageSource, transcriptLanguage: saved.transcriptLanguage, languageCheck: saved.languageCheck },
      { language, languageSource, transcriptLanguage, languageCheck },
    );
  }
});

test('"same as the recording" is refused when the recording is in another language than the window said', async () => {
  const harness = createHarness({ meetingFields: { textLanguage: 'it' } });
  fs.writeFileSync(harness.outputMarkdown, 'prior summary');
  await assert.rejects(
    harness.handlers['generate-summary']({}, { ...confirmedOptions, summaryLanguage: 'en', summaryLanguageSource: 'recording' }),
    /^Error: The recording’s language changed\. Open Prepare summary and try again\.$/,
  );
  assert.equal(harness.getSpawnedArgs().length, 1);
  assert.equal(fs.readFileSync(harness.outputMarkdown, 'utf8'), 'prior summary');
  // The refused request leaves nothing locked.
  await harness.handlers['generate-summary']({}, { ...confirmedOptions, summaryLanguageSource: 'chosen' }).catch((error) => {
    assert.match(error.message, /didn’t match your choices/);
  });
  assert.equal(harness.getSpawnedArgs().length, 3);
});

test('a request that does not say where the language comes from starts nothing', async () => {
  for (const summaryLanguageSource of [undefined, null, 'userConfirmed', 'auto']) {
    const harness = createHarness();
    await assert.rejects(harness.handlers['generate-summary']({}, { ...confirmedOptions, summaryLanguageSource }), /summaryLanguageSource/);
    assert.equal(harness.getSpawnedArgs().length, 0);
  }
});

test('missing or stale transcript hash rejects before inference', async () => {
  for (const sourceTranscriptHash of [undefined, `sha256:${'0'.repeat(64)}`]) {
    const harness = createHarness();
    await assert.rejects(harness.handlers['generate-summary']({}, { ...confirmedOptions, sourceTranscriptHash }), /requires the hash|transcript changed/);
    assert.equal(harness.getSpawnedArgs().length, 1);
  }
});

test('a transcript without speech is refused before any model or runner starts', async () => {
  const header = '# Audio Transcript\r\n\r\n**File:** meeting.opus\r\n**Date:** 2026-12-01 10:00:00\r\n'
    + '**Duration:** 0:00:42\r\n**Language:** Auto\r\n**Transcribed with:** Parakeet v3\r\n\r\n---\r\n\r\n## Transcript\r\n\r\n';
  const generate = (text) => {
    const harness = createHarness({ enqueueAiComputeAction: () => { throw new Error('reached the queue'); } });
    fs.writeFileSync(harness.transcriptPath, text);
    fs.writeFileSync(harness.outputMarkdown, 'prior summary');
    const hash = `sha256:${createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex')}`;
    return { harness, attempt: harness.handlers['generate-summary']({}, { ...confirmedOptions, sourceTranscriptHash: hash }) };
  };
  for (const body of ['', '\r\nNo speech transcribed.\r\n']) {
    const { harness, attempt } = generate(header + body);
    await assert.rejects(attempt, /^Error: No speech was found in this recording, so there is nothing to summarize\.$/);
    assert.equal(harness.getSpawnedArgs().length, 1);
    assert.equal(fs.readFileSync(harness.outputMarkdown, 'utf8'), 'prior summary');
  }
  for (const text of [
    `${header}**[00:00 - 00:02]**\r\nNo speech transcribed.\r\n`,
    `${header}**Date:** is a fruit.\r\n`,
    'No speech transcribed.\n',
  ]) {
    await assert.rejects(generate(text).attempt, /reached the queue/);
  }
});

test('queued model change rejects the frozen attempt without inference', async () => {
  let calls = 0;
  const harness = createHarness({ checkAiAddonSetupStatus: async () => ({ features: { summary: {
    status: 'ready', setupComplete: true,
    modelId: ++calls === 1 ? 'qwen3.5-9b-q4-k-m' : 'qwen3.5-4b-q4-k-m',
  } } }) });
  await assert.rejects(harness.handlers['generate-summary']({}, confirmedOptions), /installation changed while queued/);
  assert.equal(harness.getSpawnedArgs().length, 1);
});

for (const platform of ['win32', 'darwin']) {
  test(`${platform}: language and source hash propagate to Python and committed metadata`, async () => {
    const harness = createHarness({ platform });
    const result = await harness.handlers['generate-summary']({}, confirmedOptions);
    const args = harness.getSpawnedArgs()[1];
    assert.equal(args[args.indexOf('--language') + 1], 'en');
    assert.equal(args[args.indexOf('--source-transcript-hash') + 1], confirmedHash);
    assert.equal(result.meeting.ai.summary.language, 'en');
    assert.equal(result.meeting.ai.summary.languageSource, 'chosen');
    assert.equal(result.meeting.ai.summary.languagePolicyVersion, 'summary-language-v6');
  });
}

test('imported CRLF transcripts use the same hash as Python and hydrated renderer text', async () => {
  const harness = createHarness();
  fs.writeFileSync(harness.transcriptPath, '# Meeting\r\n');
  const result = await harness.handlers['generate-summary']({}, confirmedOptions);
  assert.equal(result.meeting.ai.summary.sourceTranscriptHash, confirmedHash);
});

test('incorrect provenance or transcript change before finalization keeps prior summary', async () => {
  const wrong = [
    { language: 'es' }, { languageSource: 'recording' }, { languageSource: 'userConfirmed' }, { transcriptLanguage: 'es' },
    { languageCheck: undefined }, { languageCheck: 'mismatch' },
  ].map((summaryMetadata) => ({ summaryMetadata }));
  for (const options of [...wrong, { onGenerate: (file) => fs.writeFileSync(file, 'changed') }]) {
    const harness = createHarness(options);
    fs.writeFileSync(harness.outputMarkdown, 'prior summary');
    await assert.rejects(harness.handlers['generate-summary']({}, confirmedOptions), /The transcript changed, or the summary didn’t match your choices/);
    assert.equal(fs.readFileSync(harness.outputMarkdown, 'utf8'), 'prior summary');
    assert.equal(harness.getSpawnedArgs().some((args) => args.includes('update-ai')), false);
    assert.equal(fs.readdirSync(harness.recordingsDir).some((file) => file.endsWith('.tmp')), false);
  }
});

test('generate-summary passes and persists the recording tag and format override separately', async () => {
  const harness = createHarness({
    meetingTag: 'interview',
    summaryMetadata: {
      tag: 'interview',
      template: 'meeting',
      templateVersion: 'tag-templates-v1',
    },
  });

  const result = await harness.handlers['generate-summary']({}, { ...confirmedOptions, template: 'meeting' });
  const runnerArgs = harness.getSpawnedArgs()[1];
  assert.equal(runnerArgs[runnerArgs.indexOf('--template') + 1], 'meeting');
  const tagIdx = runnerArgs.indexOf('--tag');
  assert.notEqual(tagIdx, -1);
  assert.equal(runnerArgs[tagIdx + 1], 'interview');
  assert.equal(result.meeting.ai.summary.tag, 'interview');
  assert.equal(result.meeting.ai.summary.template, 'meeting');
  assert.equal(result.meeting.ai.summary.templateVersion, 'tag-templates-v1');
});


test('untagged regeneration clears a previous summary tag', async () => {
  const harness = createHarness({ previousSummary: { status: 'completed', tag: 'interview' }, summaryMetadata: { tag: null } });
  const result = await harness.handlers['generate-summary']({}, confirmedOptions);
  assert.equal(result.meeting.ai.summary.tag, null);
  assert.equal(result.meeting.ai.summary.template, 'other');
  const args = harness.getSpawnedArgs().find((entry) => entry.includes('update-ai'));
  assert.equal(JSON.parse(args[args.indexOf('--summary-json') + 1]).tag, null);
});

test('untagged recording with explicit format selection keeps tag null and passes --template', async () => {
  const harness = createHarness({
    meetingTag: null,
    summaryMetadata: { tag: null, template: 'interview', templateVersion: 'tag-templates-v1' },
  });
  const result = await harness.handlers['generate-summary']({}, { ...confirmedOptions, template: 'interview' });
  const runnerArgs = harness.getSpawnedArgs()[1];
  assert.equal(runnerArgs.includes('--tag'), false);
  assert.equal(runnerArgs[runnerArgs.indexOf('--template') + 1], 'interview');
  assert.equal(result.meeting.ai.summary.tag, null);
  assert.equal(result.meeting.ai.summary.template, 'interview');
});


test('generation captures speaker names and persists the runner snapshot hash', async () => {
  const hash = `sha256:${'a'.repeat(64)}`;
  const harness = createHarness({ speakerNames: { 'Speaker 1': 'Alice' }, summaryMetadata: { speakerNamesHash: hash } });
  const result = await harness.handlers['generate-summary']({}, confirmedOptions);
  const args = harness.getSpawnedArgs()[1];
  assert.deepEqual(JSON.parse(args[args.indexOf('--speaker-names-json') + 1]), { 'Speaker 1': 'Alice' });
  assert.equal(result.meeting.ai.summary.speakerNamesHash, hash);
});

test('summary service awaits ensureSummaryProcessExited and passes inferenceDescriptor to buildSummaryArgs', async () => {
  let exitWaitCalls = 0;
  let capturedBuildOptions = null;
  const { createSummaryService } = require('../../src/main/summary-service');
  const { createAiAddonCancelErrorStandalone } = require('../../src/main/ai-addon-ipc');
  const { EventEmitter } = require('node:events');
  const os = require('node:os');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'summary-exit-gate-'));
  const transcriptPath = path.join(tmpDir, 'meeting.md');
  fs.writeFileSync(transcriptPath, 'Hello team\n', 'utf8');
  const sourceHash = `sha256:${require('node:crypto').createHash('sha256').update('Hello team\n', 'utf8').digest('hex')}`;
  const handlers = {};
  const service = createSummaryService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    pythonConfig: { backendPath: tmpDir },
    spawnTrackedPython: (args) => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      process.nextTick(() => {
        if (args.includes('get')) {
          proc.stdout.emit('data', JSON.stringify({ id: 'm-1', transcriptPath, ai: {} }));
        } else {
          proc.stdout.emit('data', JSON.stringify({ id: 'm-1', ai: { summary: { status: 'completed' } } }));
        }
        proc.emit('close', 0);
      });
      return proc;
    },
    spawnSummaryPython: () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      process.nextTick(() => {
        fs.writeFileSync(`${transcriptPath.replace(/\.md$/, '')}.${Date.now()}-${process.pid}-1.summary.json.tmp`, '{}');
        proc.emit('close', 1);
      });
      return proc;
    },
    ensureSummaryProcessExited: async () => {
      exitWaitCalls += 1;
    },
    getBackendModuleArgs: (mod, args = []) => ['-m', mod, ...args],
    enqueueAiComputeAction: (fn) => fn(),
    createAiAddonCancelError: createAiAddonCancelErrorStandalone,
    getAiAddonRuntimeOptions: () => ({}),
    buildSummaryArgs: (opts) => {
      capturedBuildOptions = opts;
      return ['-m', 'summaries.summary_runner', '--output-json', opts.outputJson, '--output-markdown', opts.outputMarkdown];
    },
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
    sendToRenderer: () => {},
    appendSpawnLogBuffer: (acc, chunk) => acc + chunk.toString(),
    appendSpawnJsonStdout: (acc, chunk) => acc + chunk.toString(),
    assertTrustedRendererSender: () => {},
    assertSafeExistingTranscriptPath: (p) => p,
    assertSafeExistingSegmentsPath: (p) => p,
    terminateProcessBestEffort: () => {},
    summarizeSummaryValidationError: (msg) => msg || 'failed',
    platform: 'darwin',
    arch: 'arm64',
    checkAiAddonSetupStatus: async () => ({
      features: {
        summary: {
          status: 'ready',
          setupComplete: true,
          modelId: 'qwen3.5-9b-q4-k-m',
          artifactId: 'art',
          runtimeCache: { runtimeDir: path.join(tmpDir, 'runtime'), runtimeArtifact: { id: 'rt' } },
        },
      },
    }),
    getSummaryArtifactForPlatform: () => ({ modelId: 'qwen3.5-9b-q4-k-m', modelLabel: 'Qwen 9B', inference: { contextTokens: 32768, family: 'qwen' } }),
    getSummaryArtifactPath: () => path.join(tmpDir, 'model.gguf'),
    getSummaryRuntimeDir: () => path.join(tmpDir, 'runtime'),
  });
  service.registerIpc({ handle: (ch, fn) => { handlers[ch] = fn; } });
  await assert.rejects(
    () => handlers['generate-summary']({}, { meetingId: 'm-1', summaryLanguage: 'en', summaryLanguageSource: 'chosen', sourceTranscriptHash: sourceHash }),
  );
  assert.equal(exitWaitCalls, 1);
  assert.deepEqual(capturedBuildOptions.inferenceDescriptor, { contextTokens: 32768, family: 'qwen' });
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('generate-summary rejects unknown and noncanonical formats before starting preflight', async () => {
  const harness = createHarness();
  for (const template of ['unknown', 'Voice Note', '', 42, null]) {
    await assert.rejects(
      harness.handlers['generate-summary']({}, { ...confirmedOptions, template }),
      /Unsupported summary format/,
    );
  }
  assert.deepEqual(harness.getSpawnedArgs(), []);
});

test('generate-summary shares resident loopback llama-server with Chat via summary-process-slot and preserves single-model invariant', async (t) => {
  const { createSummaryProcessSlot } = require('../../src/main/summary-process-slot');
  const { createHistoryQaService } = require('../../src/main/history-qa-service');
  const { createChatThreadStore } = require('../../src/main/chat-thread-store');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-summary-shared-srv-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const recordingsDir = path.join(tmpDir, 'recordings');
  const runtimeDir = path.join(tmpDir, 'runtime');
  const extractDir = path.join(runtimeDir, 'extract');
  fs.mkdirSync(recordingsDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });
  fs.writeFileSync(path.join(extractDir, 'llama-cli'), 'cli');
  fs.writeFileSync(path.join(extractDir, 'llama-server'), 'server');
  const modelPath = path.join(tmpDir, 'model.gguf');
  fs.writeFileSync(modelPath, 'gguf');
  const transcriptPath = path.join(recordingsDir, 'meeting.md');
  fs.writeFileSync(transcriptPath, '# Meeting\n');

  let groupAlive = false;
  const slot = createSummaryProcessSlot({
    platform: 'darwin',
    releaseTimeoutMs: 50,
    pollMs: 2,
    kill: () => {
      if (!groupAlive) {
        throw Object.assign(new Error('exited'), { code: 'ESRCH' });
      }
    },
  });

  const spawnedServers = [];
  const spawnedSummaryPythonCalls = [];
  const spawnedTrackedPythonCalls = [];
  const progressEvents = [];
  let releaseSummaryRunner = null;

  const makeProc = (pid) => {
    const proc = createProcess();
    proc.pid = pid;
    proc.avanevisProcessGroup = true;
    const stdinEmitter = new EventEmitter();
    stdinEmitter.chunks = [];
    stdinEmitter.write = (data) => { stdinEmitter.chunks.push(String(data)); stdinEmitter.emit('data', String(data)); return true; };
    stdinEmitter.end = (data) => { if (data !== undefined) { stdinEmitter.chunks.push(String(data)); stdinEmitter.emit('data', String(data)); } stdinEmitter.emit('end'); };
    proc.stdin = stdinEmitter;
    proc.kill = (sig = 'SIGTERM') => {
      proc.killed = true;
      proc.killedSignal = sig;
      groupAlive = false;
      setImmediate(() => proc.emit('close', 0));
    };
    return proc;
  };

  let pidSeq = 41000;
  const meeting = {
    id: 'meeting_1',
    transcriptPath,
    transcriptionStatus: 'completed',
    language: 'en',
    ai: {},
  };
  const summaryResult = {
    metadata: {
      profile: 'balanced',
      model: 'Qwen 9B',
      generatedAt: '2026-07-10T00:00:00.000Z',
      sourceTranscriptHash: confirmedHash,
      language: 'en',
      languageSource: 'chosen',
      transcriptLanguage: 'en',
      languageCheck: 'passed',
      modelId: 'qwen3.5-9b-q4-k-m',
      languagePolicyVersion: 'summary-language-v6',
    },
    summary: { summary: 'Warm server summary' },
  };
  const runtimeArtifact = { id: 'llama-cpp-b13368-darwin-arm64-metal', acceleration: 'metal' };
  const artifact = {
    id: 'qwen-artifact',
    modelId: 'qwen3.5-9b-q4-k-m',
    modelLabel: 'Qwen 9B',
    filename: 'model.gguf',
    inference: { contextTokens: 32768, family: 'qwen', promptFormat: 'chatml', disableThinking: true },
  };
  const statusFn = async () => ({
    features: {
      summary: {
        status: 'ready',
        setupComplete: true,
        modelId: 'qwen3.5-9b-q4-k-m',
        artifactId: 'qwen-artifact',
        cache: { valid: true },
        runtimeCache: { valid: true, runtimeDir, runtimeArtifact },
      },
    },
  });

  const spawnTrackedPython = (args, opts = {}) => {
    const proc = makeProc(++pidSeq);
    spawnedTrackedPythonCalls.push({ args: [...args], env: opts.env || {}, proc });
    const joined = args.join(' ');
    if (joined.includes('meeting_manager') && joined.includes(' get ')) {
      setImmediate(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify(meeting)));
        proc.emit('close', 0);
      });
    } else if (joined.includes('update-ai')) {
      setImmediate(() => {
        const idx = args.indexOf('--summary-json');
        const committed = JSON.parse(args[idx + 1]);
        proc.stdout.emit('data', Buffer.from(JSON.stringify({ ...meeting, ai: { summary: committed } })));
        proc.emit('close', 0);
      });
    } else if (args.includes('summaries.summary_runner')) {
      const finishRunner = () => {
        const outJson = args[args.indexOf('--output-json') + 1];
        const outMd = args[args.indexOf('--output-markdown') + 1];
        fs.writeFileSync(outJson, JSON.stringify({ summary: 'Warm server summary' }));
        fs.writeFileSync(outMd, '# Summary\n');
        proc.stdout.emit('data', Buffer.from(JSON.stringify(summaryResult)));
        proc.emit('close', 0);
      };
      releaseSummaryRunner = finishRunner;
    } else if (args.includes('history_qa.qa_runner') && args.includes('--two-phase')) {
      let buf = '';
      const handleLine = (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.op === 'retrieve') {
          setImmediate(() => {
            proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
              phase: 'retrieved',
              evidenceCount: 1,
              searchedMeetingCount: 1,
              evidence: [{ evidenceId: 'E1', meetingId: 'meeting_1', meetingTitle: 'M1', text: 'Hi' }],
            })}\n`));
          });
        } else if (msg.op === 'answer') {
          setImmediate(() => {
            proc.stdout.emit('data', Buffer.from(`${JSON.stringify({
              status: 'answered',
              answerMarkdown: 'Grounded [E1].',
              citations: msg.evidence,
              searchedMeetingCount: 1,
              evidenceCount: 1,
            })}\n`));
            proc.emit('close', 0);
          });
        }
      };
      proc.stdin.on('data', (chunk) => {
        buf += String(chunk);
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const l of lines) handleLine(l);
      });
    }
    return proc;
  };

  const spawnSummaryPython = (args, opts) => {
    spawnedSummaryPythonCalls.push(args);
    return slot.spawnModel(() => spawnTrackedPython(args, opts));
  };

  const spawnSummaryServer = (exePath, args, opts) => slot.spawnModel(() => {
    const proc = makeProc(++pidSeq);
    groupAlive = true;
    spawnedServers.push({ exePath, args, env: opts.env, proc });
    return proc;
  });

  const collectPythonProcessOutput = (python) => {
    let stdout = '';
    let stderr = '';
    python.stdout.on('data', (d) => { stdout += String(d); });
    python.stderr.on('data', (d) => { stderr += String(d); });
    return { getStdout: () => stdout, getStderr: () => stderr, assertStdoutWithinLimit() {} };
  };

  const summaryService = createSummaryService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    platform: 'darwin',
    arch: 'arm64',
    pythonConfig: { backendPath: tmpDir },
    spawnTrackedPython,
    spawnSummaryPython,
    ensureSummaryProcessExited: slot.ensureExited,
    getBackendModuleArgs: (mod, extra = []) => ['-m', mod, ...extra],
    enqueueAiComputeAction: (action) => action(),
    createAiAddonCancelError: createAiAddonCancelErrorStandalone,
    getAiAddonRuntimeOptions: (opts) => opts || {},
    buildSummaryArgs: (opts) => [
      '-m', 'summaries.summary_runner',
      '--output-json', opts.outputJson,
      '--output-markdown', opts.outputMarkdown,
      '--language', opts.summaryLanguage,
      '--source-transcript-hash', opts.sourceTranscriptHash,
      '--model-id', opts.modelId,
    ],
    collectPythonProcessOutput,
    sendToRenderer: (ch, payload) => progressEvents.push({ ch, payload }),
    appendSpawnLogBuffer: (acc, chunk) => acc + String(chunk),
    appendSpawnJsonStdout: (acc, chunk) => acc + String(chunk),
    assertTrustedRendererSender: () => {},
    assertSafeExistingTranscriptPath: (p) => p,
    assertSafeExistingSegmentsPath: (p) => p,
    terminateProcessBestEffort: async (proc) => proc?.kill?.(),
    summarizeSummaryValidationError: (msg) => msg || 'failed',
    checkAiAddonSetupStatus: statusFn,
    getSummaryArtifactForPlatform: () => artifact,
    getSummaryArtifactPath: () => modelPath,
    getSummaryRuntimeDir: () => runtimeDir,
  });

  const historyQaService = createHistoryQaService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    platform: 'darwin',
    arch: 'arm64',
    idleTimeoutMs: 60000,
    pythonConfig: { backendPath: tmpDir },
    spawnTrackedPython,
    spawnSummaryPython,
    spawnServerProcess: spawnSummaryServer,
    ensureSummaryProcessExited: slot.ensureExited,
    getOutstandingSummaryProcess: slot.getOutstandingProcess,
    hasActiveSummaryGeneration: (proc) => summaryService.getActiveSummaryProcess() === proc,
    getBackendModuleArgs: (mod, extra = []) => ['-m', mod, ...extra],
    collectPythonProcessOutput,
    enqueueAiComputeAction: (action) => action(),
    enqueueGpuResourceActionForQa: (action) => action(),
    getAiAddonRuntimeOptions: (opts) => opts || {},
    checkAiAddonSetupStatus: statusFn,
    getSummaryArtifactForPlatform: () => artifact,
    getSummaryRuntimeArtifactForPlatform: () => runtimeArtifact,
    getModelById: () => ({ id: 'qwen3.5-9b-q4-k-m', label: 'Qwen 9B' }),
    getSummaryArtifactPath: () => modelPath,
    getSummaryRuntimeDir: () => runtimeDir,
    historySearchService: {
      getGeneration: () => 1,
      enqueueOperation: (action) => action(),
      retainProcessUntilExit: () => {},
      getIndexPath: () => path.join(tmpDir, 'index.sqlite'),
      ensureSynced: async () => {},
    },
    chatThreadStore: createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs }),
    allocateLoopbackPort: async () => 47891,
    probeServerHealth: async () => true,
    terminateProcessBestEffort: async (proc) => proc?.kill?.(),
  });

  const summaryHandlers = {};
  summaryService.registerIpc({ handle: (ch, fn) => { summaryHandlers[ch] = fn; } });

  // Wait for the event itself: a fixed delay is too short on a busy CI machine.
  const waitUntil = async (condition) => {
    for (let i = 0; i < 1000 && !condition(); i += 1) await new Promise((r) => setTimeout(r, 5));
  };
  const summaryRunnerCalls = () => spawnedTrackedPythonCalls
    .filter((c) => c.args.includes('summaries.summary_runner')).length;

  // 1. Start summary generation -> boots shared llama-server via summary-process-slot.
  const summaryPromise = summaryHandlers['generate-summary']({ sender: {} }, confirmedOptions);
  await waitUntil(() => summaryRunnerCalls() === 1);

  assert.equal(spawnedServers.length, 1);
  assert.equal(spawnedSummaryPythonCalls.length, 0);
  assert.equal(slot.hasOutstandingProcess(), true);
  const runnerCall = spawnedTrackedPythonCalls.find((c) => c.args.includes('summaries.summary_runner'));
  assert.ok(runnerCall);
  assert.equal(runnerCall.env.AVANEVIS_LLAMA_SERVER_URL, 'http://127.0.0.1:47891');
  assert.equal(runnerCall.env.LLAMA_API_KEY, spawnedServers[0].env.LLAMA_API_KEY);
  assert.ok(!runnerCall.args.some((a) => String(a).includes(spawnedServers[0].env.LLAMA_API_KEY)));

  // Complete summary generation; llama-server stays warm for subsequent Chat & Summaries!
  releaseSummaryRunner();
  const sumRes = await summaryPromise;
  assert.equal(sumRes.meeting.ai.summary.status, 'completed');
  assert.equal(historyQaService.isModelLoaded(), true);

  // 2. Subsequent Chat turn with the same model reuses the warm llama-server with ZERO reload!
  const chatRes = await historyQaService.askHistory({ question: 'What happened?' });
  assert.equal(chatRes.status, 'answered');
  assert.equal(spawnedServers.length, 1);

  // 3. M1: Chat -> Summary and Summary -> Summary both reuse the warm llama-server with ZERO reload!
  let releaseSecondSummary = null;
  const secondSummaryPromise = summaryHandlers['generate-summary']({ sender: {} }, confirmedOptions);
  await waitUntil(() => summaryRunnerCalls() === 2);
  assert.equal(spawnedServers.length, 1, 'Chat -> Summary must reuse resident llama-server');
  releaseSummaryRunner();
  const sumRes2 = await secondSummaryPromise;
  assert.equal(sumRes2.meeting.ai.summary.status, 'completed');
  assert.equal(spawnedServers.length, 1);

  // 4. M2: Manual Free memory while summary actively borrows llama-server reports busy/deferred
  // (never falsely unloaded:true), keeps server alive mid-summary, and unloads immediately on release!
  const qaHandlers = {};
  historyQaService.registerIpc({ handle: (ch, fn) => { qaHandlers[ch] = fn; } });
  const thirdSummaryPromise = summaryHandlers['generate-summary']({ sender: {} }, confirmedOptions);
  await waitUntil(() => summaryRunnerCalls() === 3);
  assert.equal(spawnedServers.length, 1, 'Summary -> Summary must reuse resident llama-server');

  const busyUnload = await qaHandlers['unload-history-qa-model']({ sender: {} });
  assert.equal(busyUnload.unloaded, false);
  assert.equal(busyUnload.deferred, true);
  assert.equal(busyUnload.busy, true);
  assert.equal(spawnedServers[0].proc.killed, false, 'must not kill llama-server mid-summary');

  releaseSummaryRunner();
  const sumRes3 = await thirdSummaryPromise;
  assert.equal(sumRes3.meeting.ai.summary.status, 'completed');
  await waitUntil(() => !historyQaService.isModelLoaded() && !slot.hasOutstandingProcess());
  assert.equal(historyQaService.isModelLoaded(), false, 'deferred manual unload must run as soon as summary releases');
  assert.equal(slot.hasOutstandingProcess(), false);
  assert.equal(spawnedServers[0].proc.killedSignal, 'SIGTERM');
  void releaseSecondSummary;
});

test('M1: CLI fallback summary strictly releases resident llama-server before spawning llama-cli', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-m1-cli-fallback-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const { createSummaryProcessSlot } = require('../../src/main/summary-process-slot');
  const { createHistoryQaService } = require('../../src/main/history-qa-service');
  const { createChatThreadStore } = require('../../src/main/chat-thread-store');

  const recordingsDir = path.join(tmpDir, 'recordings');
  const runtimeDir = path.join(tmpDir, 'runtime');
  const extractDir = path.join(runtimeDir, 'extract');
  fs.mkdirSync(recordingsDir, { recursive: true });
  fs.mkdirSync(extractDir, { recursive: true });
  const cliPath = path.join(extractDir, 'llama-cli');
  const serverPath = path.join(extractDir, 'llama-server');
  fs.writeFileSync(cliPath, '#!/bin/sh\n', 'utf8');
  fs.writeFileSync(serverPath, '#!/bin/sh\n', 'utf8');

  const modelPath = path.join(tmpDir, 'model.gguf');
  fs.writeFileSync(modelPath, 'gguf', 'utf8');
  const transcriptPath = path.join(recordingsDir, 'meeting_cli.md');
  const transcriptText = '## Transcript\n\n**[00:00 - 00:05]** Hello team.\n';
  fs.writeFileSync(transcriptPath, transcriptText, 'utf8');
  const nodeCrypto = require('node:crypto');
  const sourceHash = `sha256:${nodeCrypto.createHash('sha256').update(transcriptText).digest('hex')}`;

  const artifact = {
    modelId: 'qwen3.5-9b-q4-k-m',
    artifactId: 'qwen-art-1',
    modelLabel: 'Qwen 9B',
    inference: { contextTokens: 32768, family: 'qwen', promptFormat: 'chatml', disableThinking: true },
  };
  const runtimeArtifact = { id: 'llama-cpp-b13368-darwin-arm64-metal' };
  const slot = createSummaryProcessSlot({ platform: 'darwin', kill: () => { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; } });

  const events = [];
  const spawnSummaryServer = () => slot.spawnModel(() => {
    const proc = new EventEmitter();
    proc.pid = 77001;
    proc.avanevisProcessGroup = true;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = (sig) => {
      events.push(`server-kill:${sig || 'SIGTERM'}`);
      setImmediate(() => proc.emit('close', 0));
    };
    events.push('server-spawn');
    return proc;
  });

  const spawnSummaryPython = () => slot.spawnModel(() => {
    events.push('cli-summary-spawn');
    const proc = new EventEmitter();
    proc.pid = 77002;
    proc.avanevisProcessGroup = true;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => setImmediate(() => proc.emit('close', 1));
    setImmediate(() => {
      proc.stdout.emit('data', Buffer.from(JSON.stringify({
        summary: { summary: 'CLI summary' },
        metadata: {
          language: 'en',
          languageSource: 'chosen',
          languageCheck: 'passed',
          modelId: 'qwen3.5-9b-q4-k-m',
          languagePolicyVersion: 'summary-language-v6',
          sourceTranscriptHash: sourceHash,
        },
        jsonPath: path.join(recordingsDir, 'meeting_cli.summary.json'),
        markdownPath: path.join(recordingsDir, 'meeting_cli.summary.md'),
      })));
      proc.emit('close', 0);
    });
    return proc;
  });

  const spawnTrackedPython = (args) => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    const handleInput = (chunk) => {
      if (!chunk) return;
      if (String(chunk).includes('retrieve')) {
        setImmediate(() => proc.stdout.emit('data', Buffer.from(JSON.stringify({
          phase: 'retrieved',
          evidenceCount: 1,
          searchedMeetingCount: 1,
          detectedDateFilter: '',
          retrievalMode: 'direct_full',
          evidence: [{ id: 'E1', meetingId: 'm_cli', text: 'Hello' }],
        }) + '\n')));
      } else {
        setImmediate(() => {
          proc.stdout.emit('data', Buffer.from(JSON.stringify({
            status: 'answered',
            answerMarkdown: 'Answered.',
            citations: [],
          }) + '\n'));
          proc.emit('close', 0);
        });
      }
    };
    proc.stdin = {
      on() {},
      write: handleInput,
      end: handleInput,
    };
    proc.kill = () => {};
    if (args.includes('meeting_manager') && args.includes('get')) {
      setImmediate(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({ id: 'm_cli', transcriptPath, ai: {} })));
        proc.emit('close', 0);
      });
    } else if (args.includes('meeting_manager') && args.includes('update-ai')) {
      setImmediate(() => {
        proc.stdout.emit('data', Buffer.from(JSON.stringify({ id: 'm_cli', ai: { summary: { status: 'completed' } } })));
        proc.emit('close', 0);
      });
    }
    return proc;
  };

  const statusFn = async () => ({
    features: {
      summary: {
        status: 'ready',
        setupComplete: true,
        modelId: 'qwen3.5-9b-q4-k-m',
        artifactId: 'qwen-art-1',
        cache: { valid: true, installed: true },
        runtimeCache: { valid: true, runtimeDir, runtimeArtifact },
        availability: { supported: true },
      },
    },
  });
  const collectPythonProcessOutput = (proc) => {
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (c) => { stdout += String(c); });
    proc.stderr.on('data', (c) => { stderr += String(c); });
    return { getStdout: () => stdout, getStderr: () => stderr, assertStdoutWithinLimit() {} };
  };

  const historyQaService = createHistoryQaService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    platform: 'darwin',
    arch: 'arm64',
    idleTimeoutMs: 60000,
    pythonConfig: { backendPath: tmpDir },
    spawnTrackedPython,
    spawnSummaryPython,
    spawnServerProcess: spawnSummaryServer,
    ensureSummaryProcessExited: slot.ensureExited,
    getOutstandingSummaryProcess: slot.getOutstandingProcess,
    getBackendModuleArgs: (mod, extra = []) => ['-m', mod, ...extra],
    collectPythonProcessOutput,
    enqueueAiComputeAction: (action) => action(),
    enqueueGpuResourceActionForQa: (action) => action(),
    getAiAddonRuntimeOptions: (opts) => opts || {},
    checkAiAddonSetupStatus: statusFn,
    getSummaryArtifactForPlatform: () => artifact,
    getSummaryRuntimeArtifactForPlatform: () => runtimeArtifact,
    getModelById: () => ({ id: 'qwen3.5-9b-q4-k-m', label: 'Qwen 9B' }),
    getSummaryArtifactPath: () => modelPath,
    getSummaryRuntimeDir: () => runtimeDir,
    historySearchService: {
      getGeneration: () => 1,
      enqueueOperation: (action) => action(),
      retainProcessUntilExit: () => {},
      getIndexPath: () => path.join(tmpDir, 'index.sqlite'),
      ensureSynced: async () => {},
    },
    chatThreadStore: createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs }),
    allocateLoopbackPort: async () => 47892,
    probeServerHealth: async () => true,
    terminateProcessBestEffort: async (proc) => proc?.kill?.('SIGTERM'),
  });

  // Boot resident server via Chat first.
  const chatRes = await historyQaService.askHistory({ question: 'Hello?' });
  assert.equal(chatRes.status, 'answered');
  assert.equal(historyQaService.isModelLoaded(), true);

  // Now remove llama-server binary so Summary must take CLI fallback!
  fs.unlinkSync(serverPath);

  const summaryService = createSummaryService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    platform: 'darwin',
    arch: 'arm64',
    pythonConfig: { backendPath: tmpDir },
    spawnTrackedPython,
    spawnSummaryPython,
    ensureSummaryProcessExited: slot.ensureExited,
    releaseSummaryModel: (reason) => historyQaService.ensureUnloadedForCompetingWork(reason),
    getBackendModuleArgs: (mod, extra = []) => ['-m', mod, ...extra],
    enqueueAiComputeAction: (action) => action(),
    createAiAddonCancelError: (m) => Object.assign(new Error(m), { code: 'AI_ADDON_SETUP_CANCELLED' }),
    getAiAddonRuntimeOptions: (opts) => opts || {},
    buildSummaryArgs: () => ['-m', 'summaries.summary_runner'],
    collectPythonProcessOutput,
    sendToRenderer: () => {},
    appendSpawnLogBuffer: (a, c) => a + String(c),
    appendSpawnJsonStdout: (a, c) => a + String(c),
    assertTrustedRendererSender: () => {},
    assertSafeExistingTranscriptPath: (p) => p,
    assertSafeExistingSegmentsPath: (p) => p,
    terminateProcessBestEffort: async (proc) => proc?.kill?.('SIGTERM'),
    summarizeSummaryValidationError: (m) => m || 'failed',
    checkAiAddonSetupStatus: statusFn,
    getSummaryArtifactForPlatform: () => artifact,
    getSummaryArtifactPath: () => modelPath,
    getSummaryRuntimeDir: () => runtimeDir,
  });

  const summaryHandlers = {};
  summaryService.registerIpc({ handle: (ch, fn) => { summaryHandlers[ch] = fn; } });

  // Pre-create temp sidecars expected by rename.
  const origRename = fs.promises.rename.bind(fs.promises);
  t.mock.method(fs.promises, 'rename', async (src, dst) => {
    if (!fs.existsSync(src)) fs.writeFileSync(src, '{}', 'utf8');
    return origRename(src, dst);
  });

  const res = await summaryHandlers['generate-summary']({ sender: {} }, {
    meetingId: 'm_cli',
    summaryLanguage: 'en',
    summaryLanguageSource: 'chosen',
    sourceTranscriptHash: sourceHash,
    modelId: 'qwen3.5-9b-q4-k-m',
    profile: 'balanced',
  });
  assert.equal(res.meeting.ai.summary.status, 'completed');
  assert.deepEqual(events, ['server-spawn', 'server-kill:SIGTERM', 'cli-summary-spawn']);
  assert.equal(historyQaService.isModelLoaded(), false);
});

test('cancelling a borrowed summary recycles the resident llama-server so slot 0 is not blocked', async (t) => {
  const { createSummaryProcessSlot } = require('../../src/main/summary-process-slot');
  const { createHistoryQaService } = require('../../src/main/history-qa-service');
  const { createChatThreadStore } = require('../../src/main/chat-thread-store');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-summary-cancel-recycle-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const runtimeDir = path.join(tmpDir, 'runtime');
  const extractDir = path.join(runtimeDir, 'extract');
  fs.mkdirSync(extractDir, { recursive: true });
  fs.writeFileSync(path.join(extractDir, 'llama-cli'), '#!/bin/sh\n', 'utf8');
  fs.writeFileSync(path.join(extractDir, 'llama-server'), '#!/bin/sh\n', 'utf8');
  const modelPath = path.join(tmpDir, 'model.gguf');
  fs.writeFileSync(modelPath, 'gguf', 'utf8');
  const transcriptPath = path.join(tmpDir, 'transcript.md');
  fs.writeFileSync(transcriptPath, '# Transcript\n\nLong meeting content.\n', 'utf8');
  const sourceHash = `sha256:${createHash('sha256').update('# Transcript\n\nLong meeting content.\n', 'utf8').digest('hex')}`;

  const events = [];
  const slot = createSummaryProcessSlot({
    platform: 'darwin',
    kill: () => { const e = new Error('ESRCH'); e.code = 'ESRCH'; throw e; },
  });
  const spawnSummaryServer = () => slot.spawnModel(() => {
    events.push('server-spawn');
    const proc = new EventEmitter();
    proc.pid = 77201;
    proc.avanevisProcessGroup = true;
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = (sig = 'SIGTERM') => {
      events.push(`server-kill:${sig}`);
      setImmediate(() => proc.emit('close', 0));
      return true;
    };
    return proc;
  });

  let runnerProc = null;
  let resolveRunnerSpawned;
  const runnerSpawned = new Promise((resolve) => { resolveRunnerSpawned = resolve; });
  const spawnTrackedPython = (args) => {
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    let killed = false;
    proc.kill = (sig = 'SIGTERM') => {
      if (killed) return true;
      killed = true;
      events.push(`python-kill:${sig}`);
      setImmediate(() => proc.emit('close', 1));
      return true;
    };
    const mod = args[1];
    if (mod === 'meeting_manager') {
      setImmediate(() => {
        proc.stdout.emit('data', JSON.stringify({
          id: 'm_cancel',
          title: 'Cancel Test',
          transcriptPath,
          transcriptionStatus: 'completed',
          ai: {},
        }));
        proc.emit('close', 0);
      });
    } else if (mod === 'summaries.summary_runner') {
      events.push('summary-runner-spawn');
      runnerProc = proc;
      resolveRunnerSpawned();
    }
    return proc;
  };

  const artifact = {
    id: 'qwen-art-1',
    artifactId: 'qwen-art-1',
    modelId: 'qwen3.5-9b-q4-k-m',
    modelLabel: 'Qwen 9B',
    inference: { contextTokens: 32768, family: 'qwen', promptFormat: 'chatml', disableThinking: true },
  };
  const runtimeArtifact = { id: 'llama-cpp-b13368-darwin-arm64-metal' };
  const statusFn = async () => ({
    features: {
      summary: {
        status: 'ready',
        setupComplete: true,
        modelId: 'qwen3.5-9b-q4-k-m',
        artifactId: 'qwen-art-1',
        cache: { valid: true, installed: true },
        runtimeCache: { valid: true, runtimeDir, runtimeArtifact },
        availability: { supported: true },
      },
    },
  });
  const collectPythonProcessOutput = (proc) => {
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (c) => { stdout += String(c); });
    proc.stderr.on('data', (c) => { stderr += String(c); });
    return { getStdout: () => stdout, getStderr: () => stderr, assertStdoutWithinLimit() {} };
  };

  const historyQaService = createHistoryQaService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    platform: 'darwin',
    arch: 'arm64',
    idleTimeoutMs: 60000,
    pythonConfig: { backendPath: tmpDir },
    spawnTrackedPython,
    spawnSummaryPython: spawnTrackedPython,
    spawnServerProcess: spawnSummaryServer,
    ensureSummaryProcessExited: slot.ensureExited,
    getOutstandingSummaryProcess: slot.getOutstandingProcess,
    getBackendModuleArgs: (mod, extra = []) => ['-m', mod, ...extra],
    collectPythonProcessOutput,
    enqueueAiComputeAction: (action) => action(),
    enqueueGpuResourceActionForQa: (action) => action(),
    getAiAddonRuntimeOptions: (opts) => opts || {},
    checkAiAddonSetupStatus: statusFn,
    getSummaryArtifactForPlatform: () => artifact,
    getSummaryRuntimeArtifactForPlatform: () => runtimeArtifact,
    getModelById: () => ({ id: 'qwen3.5-9b-q4-k-m', label: 'Qwen 9B' }),
    getSummaryArtifactPath: () => modelPath,
    getSummaryRuntimeDir: () => runtimeDir,
    historySearchService: {
      getGeneration: () => 1,
      enqueueOperation: (action) => action(),
      retainProcessUntilExit: () => {},
      getIndexPath: () => path.join(tmpDir, 'index.sqlite'),
      ensureSynced: async () => {},
    },
    chatThreadStore: createChatThreadStore({ app: { getPath: () => tmpDir }, path, fs }),
    allocateLoopbackPort: async () => 47893,
    probeServerHealth: async () => true,
    terminateProcessBestEffort: async (proc) => proc?.kill?.('SIGTERM'),
  });

  const summaryService = createSummaryService({
    app: { getPath: () => tmpDir },
    path,
    fs,
    platform: 'darwin',
    arch: 'arm64',
    pythonConfig: { backendPath: tmpDir },
    spawnTrackedPython,
    spawnSummaryPython: spawnTrackedPython,
    ensureSummaryProcessExited: slot.ensureExited,
    releaseSummaryModel: (reason) => historyQaService.ensureUnloadedForCompetingWork(reason),
    getBackendModuleArgs: (mod, extra = []) => ['-m', mod, ...extra],
    enqueueAiComputeAction: (action) => action(),
    createAiAddonCancelError: (m) => Object.assign(new Error(m), { code: 'AI_ADDON_SETUP_CANCELLED' }),
    getAiAddonRuntimeOptions: (opts) => opts || {},
    buildSummaryArgs: () => ['-m', 'summaries.summary_runner'],
    collectPythonProcessOutput,
    sendToRenderer: () => {},
    appendSpawnLogBuffer: (a, c) => a + String(c),
    appendSpawnJsonStdout: (a, c) => a + String(c),
    assertTrustedRendererSender: () => {},
    assertSafeExistingTranscriptPath: (p) => p,
    assertSafeExistingSegmentsPath: (p) => p,
    terminateProcessBestEffort: async (proc) => proc?.kill?.('SIGTERM'),
    summarizeSummaryValidationError: (m) => m || 'failed',
    checkAiAddonSetupStatus: statusFn,
    getSummaryArtifactForPlatform: () => artifact,
    getSummaryArtifactPath: () => modelPath,
    getSummaryRuntimeDir: () => runtimeDir,
  });

  const summaryHandlers = {};
  summaryService.registerIpc({ handle: (ch, fn) => { summaryHandlers[ch] = fn; } });

  const genPromise = summaryHandlers['generate-summary']({ sender: {} }, {
    meetingId: 'm_cancel',
    summaryLanguage: 'en',
    summaryLanguageSource: 'chosen',
    sourceTranscriptHash: sourceHash,
    modelId: 'qwen3.5-9b-q4-k-m',
    profile: 'balanced',
  });

  await runnerSpawned;
  assert.ok(runnerProc, 'expected summary_runner process to be spawned');
  assert.equal(historyQaService.isModelLoaded(), true);

  const cancelRes = await summaryHandlers['cancel-summary-generation']({ sender: {} }, { meetingId: 'm_cancel' });
  assert.equal(cancelRes.canceled, true);

  await assert.rejects(genPromise, (err) => err && err.code === 'AI_ADDON_SETUP_CANCELLED');
  assert.equal(historyQaService.isModelLoaded(), false);
  assert.equal(historyQaService.getModelState().reason, 'summary_aborted');
  assert.deepEqual(events, [
    'server-spawn',
    'summary-runner-spawn',
    'python-kill:SIGTERM',
    'server-kill:SIGTERM',
  ]);
});

test('generate-summary refuses a runtime that needs Repair before spawning summary_runner or starting a server', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-summary-repair-block-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const recordingsDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });
  const transcriptPath = path.join(recordingsDir, 'meeting.md');
  fs.writeFileSync(transcriptPath, '# Meeting\n');
  const hash = `sha256:${createHash('sha256').update('# Meeting\n').digest('hex')}`;

  for (const scenario of [
    {
      name: 'win32 runtimeOutdated on runtimeCache',
      platform: 'win32',
      arch: 'x64',
      summaryStatus: {
        status: 'ready',
        setupComplete: true,
        modelId: 'gemma-4-e4b',
        cache: { valid: true, installed: true },
        runtimeCache: {
          valid: true,
          installed: true,
          runtimeOutdated: true,
          runtimeArtifact: { id: 'llama-cpp-b13023-win32-x64-cuda-13.5', version: 'b13023' },
        },
      },
      expectedBuild: 'b13023',
    },
    {
      name: 'linux runtimeOutdated on summary even when cache and runtimeCache are valid',
      platform: 'linux',
      arch: 'x64',
      summaryStatus: {
        status: 'ready',
        setupComplete: true,
        modelId: 'gemma-4-e4b',
        runtimeOutdated: true,
        cache: { valid: true, installed: true },
        runtimeCache: {
          valid: true,
          installed: true,
          runtimeOutdated: true,
          runtimeArtifact: { id: 'llama-cpp-b12631-linux-x64-cuda-12.8', version: 'b12631', cudaMajor: 12 },
        },
      },
      expectedBuild: 'b12631',
    },
    {
      name: 'installed invalid runtime',
      platform: 'win32',
      arch: 'x64',
      summaryStatus: {
        status: 'error',
        setupComplete: false,
        modelId: 'gemma-4-e4b',
        cache: { valid: true, installed: true },
        runtimeCache: {
          valid: false,
          installed: true,
          runtimeArtifact: { id: 'llama-cpp-b9173-win32-x64-cuda-12.4', version: 'b9173' },
        },
      },
      expectedBuild: 'b9173',
    },
    {
      name: 'retired model on an earlier runtime has no Repair and keeps running',
      platform: 'win32',
      arch: 'x64',
      keepsRunning: true,
      summaryStatus: {
        status: 'ready',
        setupComplete: true,
        modelId: 'gemma-4-e4b',
        runtimeOutdated: true,
        cache: { valid: true, installed: true },
        runtimeCache: {
          valid: true,
          installed: true,
          runtimeOutdated: true,
          runtimeArtifact: { id: 'llama-cpp-b13023-win32-x64-cuda-13.5', version: 'b13023' },
        },
      },
      libraryModel: { modelId: 'gemma-4-e4b', installed: true, runtimeOutdated: true, retired: true },
    },
    {
      name: 'device that cannot take the pinned runtime has Repair disabled and keeps running',
      platform: 'win32',
      arch: 'x64',
      keepsRunning: true,
      summaryStatus: {
        status: 'ready',
        setupComplete: true,
        modelId: 'gemma-4-e4b',
        runtimeOutdated: true,
        cache: { valid: true, installed: true },
        runtimeCache: {
          valid: true,
          installed: true,
          runtimeOutdated: true,
          runtimeArtifact: { id: 'llama-cpp-b12631-win32-x64-cuda-12.4', version: 'b12631' },
        },
      },
      libraryModel: {
        modelId: 'gemma-4-e4b', installed: true, runtimeOutdated: true, repairAvailable: false,
        repairBlockedReason: 'This device does not meet CUDA 13 requirements.',
      },
    },
  ]) {
    const spawned = [];
    const progressEvents = [];
    let cudaProbes = 0;
    const service = createSummaryService({
      app: { getPath: () => tmpDir },
      path,
      fs,
      platform: scenario.platform,
      arch: scenario.arch,
      pythonConfig: { backendPath: recordingsDir },
      spawnTrackedPython(args) {
        spawned.push([...args]);
        const proc = createProcess();
        if (args.includes('get')) {
          setImmediate(() => {
            proc.stdout.emit('data', Buffer.from(JSON.stringify({
              id: 'meeting_1',
              transcriptPath,
              transcriptionStatus: 'completed',
              ai: {},
            })));
            proc.emit('close', 0);
          });
        } else {
          throw new Error(`Unexpected spawn: ${args.join(' ')}`);
        }
        return proc;
      },
      spawnSummaryPython() {
        throw new Error('Must not spawn summary runner when runtime needs Repair');
      },
      getBackendModuleArgs: (mod, extra = []) => ['-m', mod, ...extra],
      enqueueAiComputeAction: () => {
        throw new Error('Must not enqueue compute when runtime needs Repair');
      },
      createAiAddonCancelError: createAiAddonCancelErrorStandalone,
      getAiAddonRuntimeOptions: (opts) => opts || {},
      resolveSummaryCudaStatus: async () => { cudaProbes += 1; return { cudaAvailable: true }; },
      buildSummaryArgs: () => { throw new Error('Must not build summary args'); },
      collectPythonProcessOutput(python) {
        let stdout = '';
        let stderr = '';
        python.stdout.on('data', (d) => { stdout += String(d); });
        python.stderr.on('data', (d) => { stderr += String(d); });
        return { getStdout: () => stdout, getStderr: () => stderr, assertStdoutWithinLimit() {} };
      },
      sendToRenderer(channel, payload) {
        if (channel === 'summary-progress') progressEvents.push(payload);
      },
      appendSpawnLogBuffer: (a, c) => a + String(c),
      appendSpawnJsonStdout: (a, c) => a + String(c),
      assertTrustedRendererSender: () => {},
      assertSafeExistingTranscriptPath: (p) => p,
      assertSafeExistingSegmentsPath: (p) => p,
      terminateProcessBestEffort: async () => {},
      summarizeSummaryValidationError: (m) => m || 'failed',
      checkAiAddonSetupStatus: async () => ({
        features: { summary: scenario.summaryStatus },
        ...(scenario.libraryModel ? { summaryLibrary: { models: [scenario.libraryModel] } } : {}),
      }),
      getSummaryArtifactForPlatform: () => ({ modelId: 'gemma-4-e4b', modelLabel: 'Gemma 4 E4B', filename: 'model.gguf' }),
      getSummaryArtifactPath: () => path.join(tmpDir, 'model.gguf'),
      getSummaryRuntimeDir: () => path.join(tmpDir, 'runtime'),
    });

    const handlers = {};
    service.registerIpc({ handle: (ch, fn) => { handlers[ch] = fn; } });

    if (scenario.keepsRunning) {
      // No Repair is reachable, so the job is admitted. It then stops at this
      // harness's compute stub, which is past the Repair gate.
      await assert.rejects(
        () => handlers['generate-summary']({}, {
          meetingId: 'meeting_1',
          modelId: 'gemma-4-e4b',
          summaryLanguage: 'en',
          summaryLanguageSource: 'chosen',
          sourceTranscriptHash: hash,
        }),
        (err) => err && err.code !== 'SUMMARY_RUNTIME_REPAIR_REQUIRED'
          && /Must not enqueue compute/.test(err.message),
        scenario.name,
      );
      assert.equal(progressEvents.some((evt) => evt.errorCode === 'SUMMARY_RUNTIME_REPAIR_REQUIRED'), false, scenario.name);
      continue;
    }

    await assert.rejects(
      () => handlers['generate-summary']({}, {
        meetingId: 'meeting_1',
        modelId: 'gemma-4-e4b',
        summaryLanguage: 'en',
        summaryLanguageSource: 'chosen',
        sourceTranscriptHash: hash,
      }),
      (err) => err
        && err.code === 'SUMMARY_RUNTIME_REPAIR_REQUIRED'
        && err.message === 'This model needs Repair before it can run.'
        && err.details?.modelId === 'gemma-4-e4b'
        && err.details?.runtimeBuild === scenario.expectedBuild,
      scenario.name,
    );
    assert.equal(cudaProbes, 0, scenario.name);
    assert.equal(spawned.some((args) => args.includes('summaries.summary_runner')), false, scenario.name);
    const errEvent = progressEvents.find((evt) => evt.phase === 'error');
    assert.deepEqual(errEvent, {
      feature: 'summary',
      meetingId: 'meeting_1',
      phase: 'error',
      message: 'This model needs Repair before it can run.',
      errorCode: 'SUMMARY_RUNTIME_REPAIR_REQUIRED',
      errorDetails: {
        modelId: 'gemma-4-e4b',
        runtimeBuild: scenario.expectedBuild,
      },
    }, scenario.name);
  }
});

test('generate-summary refuses a runtime that becomes Repair-required while queued', async () => {
  let checkCount = 0;
  const harness = createHarness({
    checkAiAddonSetupStatus: async () => {
      checkCount += 1;
      const outdated = checkCount >= 2;
      return {
        features: {
          summary: {
            status: 'ready',
            setupComplete: true,
            modelId: 'qwen3.5-9b-q4-k-m',
            cache: { valid: true, installed: true },
            runtimeCache: {
              valid: true,
              installed: true,
              ...(outdated ? { runtimeOutdated: true } : {}),
              runtimeArtifact: { id: 'llama-cpp-b13023-win32-x64-cuda-13.5', version: 'b13023' },
            },
          },
        },
      };
    },
  });

  await assert.rejects(
    () => harness.handlers['generate-summary']({}, confirmedOptions),
    (err) => err
      && err.code === 'SUMMARY_RUNTIME_REPAIR_REQUIRED'
      && err.details?.modelId === 'qwen3.5-9b-q4-k-m'
      && err.details?.runtimeBuild === 'b13023',
  );
  assert.equal(harness.getSpawnedArgs().some((args) => args.includes('summaries.summary_runner')), false);
});

test('generate-summary forwards whitelisted errorCode and enriches errorDetails with modelId and runtimeBuild', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-summary-error-fwd-'));
  const tempBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-summary-tmpbase-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(tempBaseDir, { recursive: true, force: true }));
  const recordingsDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });
  const transcriptPath = path.join(recordingsDir, 'meeting.md');
  fs.writeFileSync(transcriptPath, '# Meeting\n');
  const hash = `sha256:${createHash('sha256').update('# Meeting\n').digest('hex')}`;
  const progressEvents = [];
  let createdJobTempDir = null;

  const service = createSummaryService({
    // Pinned so the test does not take the host's Linux CUDA 13 admission path, and so
    // the pair is a supported one on an Apple Silicon host too.
    platform: 'win32',
    arch: 'x64',
    app: { getPath: () => tmpDir },
    path,
    fs,
    getTempBaseDir: () => tempBaseDir,
    pythonConfig: { backendPath: recordingsDir },
    spawnTrackedPython(args, opts) {
      const proc = createProcess();
      if (args.includes('get')) {
        setImmediate(() => {
          proc.stdout.emit('data', Buffer.from(JSON.stringify({
            id: 'meeting_1',
            transcriptPath,
            transcriptionStatus: 'completed',
            ai: {},
          })));
          proc.emit('close', 0);
        });
      } else {
        createdJobTempDir = opts?.env?.TMPDIR || null;
        setImmediate(() => {
          if (createdJobTempDir) {
            fs.writeFileSync(path.join(createdJobTempDir, 'chunk-1.prompt.txt'), 'secret transcript');
          }
          const stderrText = `${JSON.stringify({
            type: 'progress',
            feature: 'summary',
            phase: 'error',
            message: 'Context overflow.',
            errorCode: 'SUMMARY_CONTEXT_OVERFLOW',
            errorDetails: {
              promptTokens: 35000,
              contextTokens: 32768,
              rawBody: 'do not leak',
              extraField: 'drop me',
            },
          })}\nERROR: Local summary server returned HTTP 400.\n`;
          // The pipe can hand one line over in two reads. Split inside the
          // error code: neither half parses alone.
          const splitAt = stderrText.indexOf('SUMMARY_CONTEXT') + 7;
          proc.stderr.emit('data', Buffer.from(stderrText.slice(0, splitAt)));
          proc.stderr.emit('data', Buffer.from(stderrText.slice(splitAt)));
          proc.emit('close', 1);
        });
      }
      return proc;
    },
    getBackendModuleArgs: (mod, extra = []) => ['-m', mod, ...extra],
    enqueueAiComputeAction: (action) => action(),
    createAiAddonCancelError: createAiAddonCancelErrorStandalone,
    getAiAddonRuntimeOptions: (opts) => opts || {},
    buildSummaryArgs: () => ['-m', 'summaries.summary_runner'],
    collectPythonProcessOutput(python) {
      let stdout = '';
      let stderr = '';
      python.stdout.on('data', (d) => { stdout += String(d); });
      python.stderr.on('data', (d) => { stderr += String(d); });
      return { getStdout: () => stdout, getStderr: () => stderr, assertStdoutWithinLimit() {} };
    },
    sendToRenderer(channel, payload) {
      if (channel === 'summary-progress') progressEvents.push(payload);
    },
    appendSpawnLogBuffer: (a, c) => a + String(c),
    appendSpawnJsonStdout: (a, c) => a + String(c),
    assertTrustedRendererSender: () => {},
    assertSafeExistingTranscriptPath: (p) => p,
    assertSafeExistingSegmentsPath: (p) => p,
    terminateProcessBestEffort: async () => {},
    summarizeSummaryValidationError: (m) => m || 'failed',
    checkAiAddonSetupStatus: async () => ({
      features: {
        summary: {
          status: 'ready',
          setupComplete: true,
          modelId: 'gemma-4-e4b',
          cache: { valid: true, installed: true },
          runtimeCache: {
            valid: true,
            installed: true,
            runtimeArtifact: { id: 'llama-cpp-b13368-win32-x64-cuda-13.5', version: 'b13368' },
          },
        },
      },
    }),
    getSummaryArtifactForPlatform: () => ({ modelId: 'gemma-4-e4b', modelLabel: 'Gemma 4 E4B', filename: 'model.gguf' }),
    getSummaryArtifactPath: () => path.join(tmpDir, 'model.gguf'),
    getSummaryRuntimeDir: () => path.join(tmpDir, 'runtime'),
  });

  const handlers = {};
  service.registerIpc({ handle: (ch, fn) => { handlers[ch] = fn; } });

  await assert.rejects(() => handlers['generate-summary']({}, {
    meetingId: 'meeting_1',
    summaryLanguage: 'en',
    summaryLanguageSource: 'chosen',
    sourceTranscriptHash: hash,
  }));

  const errEvent = progressEvents.find((evt) => evt.phase === 'error');
  assert.deepEqual(errEvent, {
    feature: 'summary',
    meetingId: 'meeting_1',
    phase: 'error',
    message: 'Context overflow.',
    errorCode: 'SUMMARY_CONTEXT_OVERFLOW',
    errorDetails: {
      promptTokens: 35000,
      contextTokens: 32768,
      modelId: 'gemma-4-e4b',
      runtimeBuild: 'b13368',
    },
  });
  // Failed job temp directory is cleaned up after child exit.
  assert.ok(createdJobTempDir, 'expected per-job TMPDIR to be created');
  assert.equal(fs.existsSync(createdJobTempDir), false);
});

test('generate-summary does not start the runner when its job temp folder cannot be created', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-summary-no-tmp-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const recordingsDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });
  const transcriptPath = path.join(recordingsDir, 'meeting.md');
  fs.writeFileSync(transcriptPath, '# Meeting\n');
  const hash = `sha256:${createHash('sha256').update('# Meeting\n').digest('hex')}`;
  let runnerSpawns = 0;

  const service = createSummaryService({
    // Pinned so the test does not take the host's Linux CUDA 13 admission path, and so
    // the pair is a supported one on an Apple Silicon host too.
    platform: 'win32',
    arch: 'x64',
    app: { getPath: () => tmpDir },
    path,
    fs,
    // The parent does not exist, so creating the job folder fails.
    getTempBaseDir: () => path.join(tmpDir, 'missing-parent', 'temp'),
    pythonConfig: { backendPath: recordingsDir },
    spawnTrackedPython(args) {
      const proc = createProcess();
      if (args.includes('get')) {
        setImmediate(() => {
          proc.stdout.emit('data', Buffer.from(JSON.stringify({
            id: 'meeting_1',
            transcriptPath,
            transcriptionStatus: 'completed',
            ai: {},
          })));
          proc.emit('close', 0);
        });
      } else {
        runnerSpawns += 1;
        setImmediate(() => proc.emit('close', 1));
      }
      return proc;
    },
    getBackendModuleArgs: (mod, extra = []) => ['-m', mod, ...extra],
    enqueueAiComputeAction: (action) => action(),
    createAiAddonCancelError: createAiAddonCancelErrorStandalone,
    getAiAddonRuntimeOptions: (opts) => opts || {},
    buildSummaryArgs: () => ['-m', 'summaries.summary_runner'],
    collectPythonProcessOutput(python) {
      let stdout = '';
      let stderr = '';
      python.stdout.on('data', (d) => { stdout += String(d); });
      python.stderr.on('data', (d) => { stderr += String(d); });
      return { getStdout: () => stdout, getStderr: () => stderr, assertStdoutWithinLimit() {} };
    },
    sendToRenderer() {},
    appendSpawnLogBuffer: (a, c) => a + String(c),
    appendSpawnJsonStdout: (a, c) => a + String(c),
    assertTrustedRendererSender: () => {},
    assertSafeExistingTranscriptPath: (p) => p,
    assertSafeExistingSegmentsPath: (p) => p,
    terminateProcessBestEffort: async () => {},
    summarizeSummaryValidationError: (m) => m || 'failed',
    checkAiAddonSetupStatus: async () => ({
      features: {
        summary: {
          status: 'ready',
          setupComplete: true,
          modelId: 'gemma-4-e4b',
          cache: { valid: true, installed: true },
          runtimeCache: {
            valid: true,
            installed: true,
            runtimeArtifact: { id: 'llama-cpp-b13368-win32-x64-cuda-13.5', version: 'b13368' },
          },
        },
      },
    }),
    getSummaryArtifactForPlatform: () => ({ modelId: 'gemma-4-e4b', modelLabel: 'Gemma 4 E4B', filename: 'model.gguf' }),
    getSummaryArtifactPath: () => path.join(tmpDir, 'model.gguf'),
    getSummaryRuntimeDir: () => path.join(tmpDir, 'runtime'),
  });

  const handlers = {};
  service.registerIpc({ handle: (ch, fn) => { handlers[ch] = fn; } });

  await assert.rejects(
    () => handlers['generate-summary']({}, {
      meetingId: 'meeting_1',
      summaryLanguage: 'en',
      summaryLanguageSource: 'chosen',
      sourceTranscriptHash: hash,
    }),
    /Could not create a temporary folder for this summary/,
  );
  assert.equal(runnerSpawns, 0, 'the runner would otherwise write prompt files where this job cannot clean them up');
});

test('cancelling a summary removes only that job temp folder after the child exits', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-summary-cancel-tmp-'));
  const tempBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-summary-cancel-base-'));
  const otherJobDir = path.join(tempBaseDir, 'avanevis-summary-other-job');
  fs.mkdirSync(otherJobDir, { recursive: true });
  fs.writeFileSync(path.join(otherJobDir, 'chunk-1.prompt.txt'), 'other job transcript');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(tempBaseDir, { recursive: true, force: true }));

  const recordingsDir = path.join(tmpDir, 'recordings');
  fs.mkdirSync(recordingsDir, { recursive: true });
  const transcriptPath = path.join(recordingsDir, 'meeting.md');
  fs.writeFileSync(transcriptPath, '# Meeting\n');
  const hash = `sha256:${createHash('sha256').update('# Meeting\n').digest('hex')}`;

  let runnerProc = null;
  let createdJobTempDir = null;
  let markSpawned;
  const spawned = new Promise((resolve) => { markSpawned = resolve; });

  const service = createSummaryService({
    // Pinned so the test does not take the host's Linux CUDA 13 admission path, and so
    // the pair is a supported one on an Apple Silicon host too.
    platform: 'win32',
    arch: 'x64',
    app: { getPath: () => tmpDir },
    path,
    fs,
    getTempBaseDir: () => tempBaseDir,
    pythonConfig: { backendPath: recordingsDir },
    spawnTrackedPython(args, opts) {
      const proc = createProcess();
      if (args.includes('get')) {
        setImmediate(() => {
          proc.stdout.emit('data', Buffer.from(JSON.stringify({
            id: 'm_tmp_cancel',
            transcriptPath,
            transcriptionStatus: 'completed',
            ai: {},
          })));
          proc.emit('close', 0);
        });
      } else {
        runnerProc = proc;
        createdJobTempDir = opts?.env?.TMPDIR || null;
        assert.equal(opts?.env?.TEMP, createdJobTempDir);
        assert.equal(opts?.env?.TMP, createdJobTempDir);
        fs.writeFileSync(path.join(createdJobTempDir, 'chunk-1.prompt.txt'), 'cancelled job transcript');
        markSpawned();
      }
      return proc;
    },
    getBackendModuleArgs: (mod, extra = []) => ['-m', mod, ...extra],
    enqueueAiComputeAction: (action) => action(),
    createAiAddonCancelError: createAiAddonCancelErrorStandalone,
    getAiAddonRuntimeOptions: (opts) => opts || {},
    buildSummaryArgs: () => ['-m', 'summaries.summary_runner'],
    collectPythonProcessOutput(python) {
      let stdout = '';
      let stderr = '';
      python.stdout.on('data', (d) => { stdout += String(d); });
      python.stderr.on('data', (d) => { stderr += String(d); });
      return { getStdout: () => stdout, getStderr: () => stderr, assertStdoutWithinLimit() {} };
    },
    sendToRenderer: () => {},
    appendSpawnLogBuffer: (a, c) => a + String(c),
    appendSpawnJsonStdout: (a, c) => a + String(c),
    assertTrustedRendererSender: () => {},
    assertSafeExistingTranscriptPath: (p) => p,
    assertSafeExistingSegmentsPath: (p) => p,
    terminateProcessBestEffort: async () => {},
    summarizeSummaryValidationError: (m) => m || 'failed',
    checkAiAddonSetupStatus: async () => ({
      features: {
        summary: {
          status: 'ready',
          setupComplete: true,
          modelId: 'qwen3.5-9b-q4-k-m',
          cache: { valid: true, installed: true },
          runtimeCache: { valid: true, installed: true, runtimeArtifact: { id: 'llama-cpp-b13368-win32-x64-cuda-13.5' } },
        },
      },
    }),
    getSummaryArtifactForPlatform: () => ({ modelId: 'qwen3.5-9b-q4-k-m', modelLabel: 'Test', filename: 'model.gguf' }),
    getSummaryArtifactPath: () => path.join(tmpDir, 'model.gguf'),
    getSummaryRuntimeDir: () => path.join(tmpDir, 'runtime'),
  });

  const handlers = {};
  service.registerIpc({ handle: (ch, fn) => { handlers[ch] = fn; } });

  const genPromise = handlers['generate-summary']({}, {
    meetingId: 'm_tmp_cancel',
    summaryLanguage: 'en',
    summaryLanguageSource: 'chosen',
    sourceTranscriptHash: hash,
  });
  await spawned;
  assert.ok(createdJobTempDir);
  assert.match(path.basename(createdJobTempDir), /^avanevis-summary-[A-Za-z0-9._-]+$/);
  assert.equal(fs.existsSync(createdJobTempDir), true);

  // Cancel MUST NOT delete the temp directory while the child is still running.
  const cancelRes = await handlers['cancel-summary-generation']({}, { meetingId: 'm_tmp_cancel' });
  assert.equal(cancelRes.canceled, true);
  assert.equal(fs.existsSync(createdJobTempDir), true);

  // Once the child exits, only this job's temp directory is removed.
  runnerProc.emit('close', 1);
  await assert.rejects(genPromise, (err) => err && err.code === 'AI_ADDON_SETUP_CANCELLED');
  assert.equal(fs.existsSync(createdJobTempDir), false);
  assert.equal(fs.existsSync(path.join(otherJobDir, 'chunk-1.prompt.txt')), true);
});
