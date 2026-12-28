'use strict';

// The real summary service with fake child processes and real files in a temp folder. The fake runner writes a
// finished summary, and the fake library takes it, unless a test says otherwise.

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');

const { makeTempDir } = require('./temp-dir');
const { createSummaryService } = require('../../src/main/summary-service');
const { createAiAddonCancelErrorStandalone } = require('../../src/main/ai-addon-ipc');
const { createRecordingPathGuards } = require('../../src/main/recording-path-guards');

const confirmedHash = `sha256:${createHash('sha256').update('# Meeting\n').digest('hex')}`;
const confirmedOptions = { meetingId: 'meeting_1', summaryLanguage: 'en', summaryLanguageSource: 'chosen', sourceTranscriptHash: confirmedHash };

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
  speakersFile = null,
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
  onSpawn = () => {},
  // What `update-ai` does in place of saving. `meeting` is the row that the library holds from then on.
  onUpdate = null,
  // What a read of the row answers after the save, in place of the row.
  getAfterUpdate = null,
  fsModule = fs,
  linkedStore = null,
  transcriptName = 'meeting.md',
  // Names of the summary files that the library holds.
  previousNames = null,
  waitForLibraryCommands,
} = {}) {
  const userData = makeTempDir('avanevis-summary-service-');
  const recordingsDir = path.join(userData, 'recordings');
  // The list can name a file in a linked folder by the link or by the folder behind it.
  let listedDir = recordingsDir;
  if (linkedStore) {
    const realDir = makeTempDir('avanevis-summary-other-disk-');
    fs.symlinkSync(realDir, recordingsDir, process.platform === 'win32' ? 'junction' : 'dir');
    if (linkedStore === 'folder behind it') listedDir = fs.realpathSync.native(realDir);
  }
  fs.mkdirSync(recordingsDir, { recursive: true });
  const transcriptPath = path.join(listedDir, transcriptName);
  const [previousOutputJson, previousOutputMarkdown] = (previousNames || ['meeting.summary.json', 'meeting.summary.md']).map((name) => path.resolve(listedDir, name));
  let generatedOutputJson = null;
  let generatedOutputMarkdown = null;
  const spawnedArgs = [];
  fs.writeFileSync(transcriptPath, '# Meeting\n');

  const meeting = {
    id: 'meeting_1',
    audioPath: path.join(listedDir, 'meeting.opus'),
    transcriptPath,
    transcriptionStatus: 'completed',
    language: 'en',
    ...(meetingTag ? { tag: meetingTag } : {}),
    ...meetingFields,
    ai: {
      ...(speakerNames || speakersFile ? { diarization: {
        status: 'completed', speakerNames: speakerNames || {}, ...(speakersFile ? { segmentsPath: path.resolve(listedDir, speakersFile) } : {}),
      } } : {}),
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
    fs: fsModule,
    pythonConfig: { backendPath: recordingsDir },
    waitForLibraryCommands,
    spawnTrackedPython(args, options) {
      onSpawn(args, options);
      spawnedArgs.push([...args]);
      const proc = createProcess();
      const joined = args.join(' ');
      if (joined.includes('meeting_manager') && joined.includes(' get ')) {
        const saved = spawnedArgs.some((earlier) => earlier.includes('update-ai'));
        const { stdout = '', stderr = '', code } = (saved && getAfterUpdate) || { stdout: JSON.stringify(meeting), code: 0 };
        setImmediate(() => {
          proc.stdout.emit('data', Buffer.from(stdout));
          proc.stderr.emit('data', Buffer.from(stderr));
          proc.emit('close', code);
        });
      } else if (joined.includes('update-ai') && onUpdate) {
        setImmediate(() => onUpdate(proc, { meeting, committed: JSON.parse(args[args.indexOf('--summary-json') + 1]) }));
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
      ...(options.speakersJsonPath ? ['--speakers-json', options.speakersJsonPath] : []),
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
    assertSafeExistingSegmentsPath: createRecordingPathGuards({ app: { getPath: () => userData }, getRecordingsDir: () => recordingsDir }).assertSafeExistingSegmentsPath,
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
    service,
    recordingsDir,
    transcriptPath,
    outputJson: previousOutputJson,
    outputMarkdown: previousOutputMarkdown,
    getGeneratedPaths: () => ({ outputJson: generatedOutputJson, outputMarkdown: generatedOutputMarkdown }),
    getSpawnedArgs: () => spawnedArgs.map((args) => [...args]),
  };
}

module.exports = { confirmedHash, confirmedOptions, createHarness, createProcess };
