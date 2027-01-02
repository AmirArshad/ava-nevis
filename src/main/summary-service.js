'use strict';

const os = require('os');
const pathModule = require('path');
const { getSummaryLanguagePolicy } = require('../summary-language-policy');

/**
 * Summary generation IPC service for the AvaNevis main process.
 *
 * Owns the single shared `activeSummaryGeneration` reference and registers
 * `generate-summary` / `cancel-summary-generation`. Preflight runs before
 * enqueue; the generation subprocess stays on `enqueueAiComputeAction`.
 * Handler bodies are moved verbatim from `src/main.js`; cross-module
 * dependencies are injected via `deps`.
 */

const { StringDecoder } = require('node:string_decoder');
const {
  buildHuggingFaceOfflineEnv,
  buildClearedHuggingFaceTokenEnv,
  parseAiBackendProgressLine,
  AI_COMPUTE_TIMEOUT_MS,
  runWallClockComputeAction,
} = require('../main-process-helpers');
const {
  splitBufferedLines,
  SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE,
  sanitizeSummaryErrorDetails,
  extractSummaryRuntimeBuild,
  isSummaryRuntimeRepairRequired,
  findSummaryLibraryModel,
  createSummaryRuntimeRepairError,
} = require('../main-process/ai-progress-helpers');
const {
  checkAiAddonSetupStatus: defaultCheckAiAddonSetupStatus,
  getSummaryArtifactPath: defaultGetSummaryArtifactPath,
  getSummaryRuntimeDir: defaultGetSummaryRuntimeDir,
} = require('../ai-addon-setup');
const {
  buildSummaryRuntimeEnv: defaultBuildSummaryRuntimeEnv,
} = require('../ai-addon/manifest-store');
const {
  getSummaryArtifactForPlatform: defaultGetSummaryArtifactForPlatform,
  getSummaryRuntimeCudaMajor,
} = require('../ai-addon-state');
const { withSummaryKvCacheType } = require('../ai-addon/summary-kv-cache');
const { isLinuxCudaStatusReadyForAdmission } = require('../main-process/linux-cuda-runtime-helpers');
const { normalizeTag } = require('../renderer/tag-helpers');
const { SAME_AS_RECORDING, resolveSummaryChoice } = require('../renderer/summary-language-helpers');
const { renameWithRetry } = require('../main-process/rename-retry');
const { getSummarySlotCoordinator } = require('./summary-process-slot');
const { hashTranscriptTextLF } = require('./transcript-hashes');
const { isTranscriptWithoutSpeech } = require('../main-process/transcript-speech');
const { hasMeetingTranscript } = require('../renderer/summary-ui-helpers');
const { splitTranscriptHeader } = require('../renderer/transcript-header-helpers');

const TRANSCRIPT_CHANGED_MESSAGE = 'The transcript changed. Open Prepare summary and try again.';

/** Whether the recording kept a finished transcript when a new transcription of it failed or was cancelled, and not only a note. */
function hasKeptTranscript(meeting) {
  return meeting.transcriptionStatus === 'failed' && hasMeetingTranscript(meeting) && !splitTranscriptHeader(meeting.transcript).isNote;
}

const SUMMARY_JOB_TEMP_DIR_NAME_RE = /^avanevis-summary-[A-Za-z0-9._-]+$/;

function comparableTempJailPath(targetPath, pathLib, platform) {
  const normalized = pathLib.normalize(String(targetPath || ''));
  return (platform === 'win32' || platform === 'darwin') ? normalized.toLowerCase() : normalized;
}

/** Another account can read the arguments and, on some systems, the environment of a process, so the names travel in a file. */
async function writeSpeakerNamesFile({ speakerNames, dir, fsModule, pathModule: pathLib }) {
  if (!speakerNames || !Object.keys(speakerNames).length) {
    return null;
  }
  try {
    const filePath = pathLib.join(dir, 'speaker-names.json');
    await fsModule.promises.writeFile(filePath, JSON.stringify(speakerNames), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return filePath;
  } catch {
    // A summary without the names would look finished and be wrong.
    throw new Error('Could not save the speaker names for this summary. Check free disk space and try again.');
  }
}

async function removeSummaryJobTempDir({ dir, baseDir, fsModule, pathModule: pathLib, platform }) {
  if (!dir || !baseDir || typeof dir !== 'string' || typeof baseDir !== 'string') {
    return;
  }
  const baseName = pathLib.basename(dir);
  if (!SUMMARY_JOB_TEMP_DIR_NAME_RE.test(baseName)) {
    return;
  }
  try {
    const stat = await fsModule.promises.lstat(dir);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
      return;
    }
    const realBase = await fsModule.promises.realpath(baseDir);
    const realDir = await fsModule.promises.realpath(dir);
    if (comparableTempJailPath(pathLib.dirname(realDir), pathLib, platform) !== comparableTempJailPath(realBase, pathLib, platform)) {
      return;
    }
    await fsModule.promises.rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 25,
    });
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      console.warn('Could not clean up summary temp directory:', error?.message || error);
    }
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isSameMeetingSummarySidecar({ filePath, recordingsDir, transcriptBase }) {
  if (!filePath) {
    return false;
  }
  const resolved = pathModule.resolve(String(filePath));
  const relative = pathModule.relative(recordingsDir, resolved);
  if (!relative || relative.startsWith('..') || pathModule.isAbsolute(relative) || relative.includes(pathModule.sep)) {
    return false;
  }

  const transcriptStem = pathModule.basename(transcriptBase);
  const basename = pathModule.basename(resolved);
  const escapedStem = escapeRegExp(transcriptStem);
  return basename === `${transcriptStem}.summary.json`
    || basename === `${transcriptStem}.summary.md`
    || new RegExp(`^${escapedStem}\\.\\d+-\\d+-\\d+\\.summary\\.(?:json|md)$`, 'i').test(basename);
}

/**
 * The summary files that the library named for a recording until now, also when they were made from an earlier
 * transcript, which has another name. Only files in the recordings folder itself, and only names that the app
 * makes from the name of the audio: a path in the list alone does not show that a file may be deleted.
 */
async function findPreviousSummaries({ filePaths, audioPath, recordingsDir, fs }) {
  const audioStem = pathModule.parse(String(audioPath || '')).name;
  if (!audioStem) return [];
  const pattern = new RegExp(`^${escapeRegExp(audioStem)}(?:\\.transcript-[0-9a-f-]{36})?(?:\\.\\d+-\\d+-\\d+)?\\.summary\\.(?:json|md)$`);
  // The list can name the folder by a link or by the folder behind it.
  const folders = new Set([pathModule.resolve(recordingsDir), await fs.promises.realpath(recordingsDir).catch(() => null)]);
  return filePaths.map((filePath) => pathModule.resolve(String(filePath)))
    .filter((filePath) => folders.has(pathModule.dirname(filePath)) && pattern.test(pathModule.basename(filePath)))
    .map((filePath) => pathModule.join(recordingsDir, pathModule.basename(filePath)));
}

/**
 * Whether a name that differs only in case is still this recording's. It is when the disk finds the file under
 * the recording's own spelling too, and the folder lists no such file. Else it belongs to another recording.
 */
async function isSameNameOnDisk({ filePath, transcriptBase, listedNames, fs }) {
  const stem = pathModule.basename(transcriptBase);
  const name = pathModule.basename(filePath);
  if (name.startsWith(stem)) return true;
  const ownSpelling = `${stem}${name.slice(stem.length)}`;
  if (!listedNames.has(name) || listedNames.has(ownSpelling)) return false;
  return fs.promises.lstat(pathModule.join(pathModule.dirname(filePath), ownSpelling)).then(() => true, () => false);
}

/**
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {typeof import('path')} deps.path
 * @param {typeof import('fs')} deps.fs
 * @param {object} deps.pythonConfig
 * @param {Function} deps.spawnTrackedPython
 * @param {Function} deps.getBackendModuleArgs
 * @param {Function} deps.enqueueAiComputeAction
 * @param {Function} deps.createAiAddonCancelError
 * @param {Function} deps.getAiAddonRuntimeOptions
 * @param {Function} deps.buildSummaryArgs
 * @param {Function} deps.collectPythonProcessOutput
 * @param {Function} deps.sendToRenderer
 * @param {Function} deps.appendSpawnLogBuffer
 * @param {Function} deps.appendSpawnJsonStdout
 * @param {Function} deps.assertTrustedRendererSender
 * @param {Function} deps.assertSafeExistingTranscriptPath
 * @param {Function} deps.assertSafeExistingSegmentsPath
 * @param {Function} deps.terminateProcessBestEffort
 * @param {Function} deps.summarizeSummaryValidationError
 * @param {NodeJS.Platform} [deps.platform]
 * @param {Function} [deps.isQuitCommitted]
 * @param {Function} [deps.checkAiAddonSetupStatus]
 * @param {Function} [deps.getSummaryArtifactForPlatform]
 * @param {Function} [deps.getSummaryArtifactPath]
 * @param {Function} [deps.getSummaryRuntimeDir]
 * @param {Function} [deps.onSummaryCommitted]
 * @param {Function} [deps.reportWork] - is told of a summary that ended; see work-notices.js
 */
function createSummaryService(deps) {
  // Single shared reference — never duplicate this let in main.js.
  let activeSummaryGeneration = null;
  let summaryAttemptCounter = 0;

  const {
    app,
    path,
    fs,
    pythonConfig,
    spawnTrackedPython,
    spawnSummaryPython = spawnTrackedPython,
    ensureSummaryProcessExited = async () => {},
    waitForLibraryCommands = async () => {},
    releaseSummaryModel = null,
    getSummaryDeviceMemory = async () => null,
    getBackendModuleArgs,
    enqueueAiComputeAction,
    createAiAddonCancelError,
    getAiAddonRuntimeOptions,
    buildSummaryArgs,
    collectPythonProcessOutput,
    sendToRenderer,
    appendSpawnLogBuffer,
    appendSpawnJsonStdout,
    assertTrustedRendererSender,
    assertSafeExistingTranscriptPath,
    assertSafeExistingSegmentsPath,
    terminateProcessBestEffort,
    summarizeSummaryValidationError,
    platform = process.platform,
    arch = process.arch,
    isQuitCommitted = () => false,
    checkAiAddonSetupStatus = defaultCheckAiAddonSetupStatus,
    buildSummaryRuntimeEnv = defaultBuildSummaryRuntimeEnv,
    getSummaryArtifactForPlatform = defaultGetSummaryArtifactForPlatform,
    getSummaryArtifactPath = defaultGetSummaryArtifactPath,
    getSummaryRuntimeDir = defaultGetSummaryRuntimeDir,
    resolveCudaStatusForTranscription = null,
    resolveSummaryCudaStatus = null,
    distributionMode = null,
    getSystemCudaDllDirs = () => [],
    resourcesPath = process.resourcesPath,
    getTempBaseDir = () => os.tmpdir(),
    onSummaryCommitted = () => {},
    reportWork = () => {},
    isTranscriptionWaitingOrRunning = () => false,
  } = deps;

  async function removeSummarySidecarFiles(filePaths = []) {
    await Promise.all(filePaths.filter(Boolean).map((filePath) => (
      fs.promises.rm(filePath, { force: true }).catch(() => {})
    )));
  }

  /**
   * What the library holds of a recording now: its row, `null` when it holds none, `undefined` when nobody can tell.
   * Any other line than the one for a recording that is not there, such as one about a damaged list, is no answer.
   */
  async function readSavedMeeting(meetingId) {
    await waitForLibraryCommands();
    return new Promise((resolve) => {
      const python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
        '--recordings-dir', path.join(app.getPath('userData'), 'recordings'), 'get', '--', meetingId,
      ]), { cwd: pythonConfig.backendPath });
      const answer = collectPythonProcessOutput(python, { jsonResult: true });
      python.on('error', () => resolve(undefined));
      python.on('close', (code) => {
        if (code !== 0) {
          resolve(answer.getStderr().trim() === `Meeting not found: ${meetingId}` ? null : undefined);
          return;
        }
        try {
          answer.assertStdoutWithinLimit();
          resolve(JSON.parse(answer.getStdout()));
        } catch (_error) {
          resolve(undefined);
        }
      });
    });
  }

  function canAbortActiveSummaryGeneration() {
    return Boolean(
      activeSummaryGeneration?.controller
      && !activeSummaryGeneration.controller.signal.aborted
      && activeSummaryGeneration.phase !== 'metadata'
    );
  }

  function hasActiveSummaryGeneration() {
    return Boolean(activeSummaryGeneration);
  }

  function getActiveSummaryPhase() {
    return activeSummaryGeneration?.phase ?? null;
  }

  function abortActiveSummaryForQuit(message = 'Summary generation was cancelled because the app is quitting.') {
    if (!canAbortActiveSummaryGeneration()) {
      return;
    }
    const processRef = activeSummaryGeneration.process;
    activeSummaryGeneration.controller.abort(createAiAddonCancelError(message));
    terminateProcessBestEffort(processRef);
    // Clear immediately when no subprocess is registered (queued / between phases)
    // so quit cannot leave a sticky "already running" lock on the compute queue.
    // When a child is live, leave the slot until finish() clears it.
    if (!processRef) {
      activeSummaryGeneration = null;
    }
  }

  function getActiveSummaryProcess() {
    return activeSummaryGeneration?.process || null;
  }

  function registerIpc(ipcMain) {
    ipcMain.handle('generate-summary', async (event, options = {}) => {
      assertTrustedRendererSender(event);

      const { meetingId, profile, modelId, summaryLanguage, summaryLanguageSource, sourceTranscriptHash, template } = options;
      if (!meetingId) {
        throw new Error('generate-summary requires a meetingId');
      }
      if (template !== undefined && (typeof template !== 'string' || normalizeTag(template) !== template)) {
        throw new Error('Unsupported summary format.');
      }
      const normalizedMeetingId = String(meetingId);

      if (isQuitCommitted()) {
        throw new Error('Cannot generate a summary while the app is quitting.');
      }
      if (summaryLanguageSource !== 'recording' && summaryLanguageSource !== 'chosen') {
        throw new Error('generate-summary requires a summaryLanguageSource of recording or chosen');
      }

      if (activeSummaryGeneration) {
        throw new Error('Summary generation is already running. Cancel it or wait for it to finish.');
      }

      const controller = new AbortController();
      activeSummaryGeneration = {
        meetingId: normalizedMeetingId,
        controller,
        phase: 'preflight',
        process: null,
      };

      const clearActiveSummaryGeneration = () => {
        if (activeSummaryGeneration && activeSummaryGeneration.controller === controller) {
          activeSummaryGeneration = null;
        }
      };

      // Unsupported platforms must fail closed before the meeting-manager
      // preflight. Keep the established Windows/macOS meeting-first ordering so
      // their error precedence, cancellation, and checksum timing do not change.
      if (platform !== 'win32' && platform !== 'darwin') {
        // Linux: the authoritative gate is the live CUDA check at queued job
        // start (CUDA 13, or the managed CUDA 12 gate for a legacy CUDA 12
        // install). A cold CUDA cache reports 'unsupported', so an installed
        // and verified model and runtime may continue to that gate; anything
        // else fails closed here, before the meeting preflight spawns.
        try {
          const platformStatus = await checkAiAddonSetupStatus(getAiAddonRuntimeOptions({ reuseSpeakrsCliHashes: true }));
          const unsupportedSummary = platformStatus && platformStatus.features && platformStatus.features.summary;
          const linuxInstalled = platform === 'linux'
            && unsupportedSummary?.cache?.valid === true
            && unsupportedSummary?.runtimeCache?.valid === true;
          if (unsupportedSummary && unsupportedSummary.status === 'unsupported' && !linuxInstalled) {
            throw new Error(
              (unsupportedSummary.availability && unsupportedSummary.availability.reason)
              || unsupportedSummary.error
              || 'Local summaries are not supported on this platform.',
            );
          }
          // A cancel or a quit can come during the check.
          if (controller.signal.aborted) throw createAiAddonCancelError('Summary generation was cancelled.');
          if (isQuitCommitted()) {
            throw new Error('Cannot generate a summary while the app is quitting.');
          }
        } catch (error) {
          clearActiveSummaryGeneration();
          throw error;
        }
      }

      const meeting = await new Promise((resolve, reject) => {
        let preflightSettled = false;
        let cleanupPreflightCancel = () => {};
        const finishPreflight = (callback, value) => {
          if (preflightSettled) {
            return;
          }
          preflightSettled = true;
          cleanupPreflightCancel();
          callback(value);
        };
        const cleanupCancel = (() => {
          const handleAbort = () => {
            finishPreflight(reject, createAiAddonCancelError('Summary generation was cancelled.'));
          };
          controller.signal.addEventListener('abort', handleAbort, { once: true });
          return () => controller.signal.removeEventListener('abort', handleAbort);
        })();
        cleanupPreflightCancel = cleanupCancel;

        if (controller.signal.aborted) {
          finishPreflight(reject, createAiAddonCancelError('Summary generation was cancelled.'));
          return;
        }

        const readMeeting = () => {
          if (preflightSettled) return;
          const recordingsDir = path.join(app.getPath('userData'), 'recordings');
          const python = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
            '--recordings-dir', recordingsDir,
            'get', '--', normalizedMeetingId,
          ]), { cwd: pythonConfig.backendPath });
          activeSummaryGeneration.process = python;
          const preflightOutput = collectPythonProcessOutput(python, { jsonResult: true });
          python.on('close', (code) => {
            if (controller.signal.aborted) {
              finishPreflight(reject, createAiAddonCancelError('Summary generation was cancelled.'));
              return;
            }
            try {
              preflightOutput.assertStdoutWithinLimit();
            } catch (error) {
              finishPreflight(reject, error);
              return;
            }
            if (code === 0) {
              try {
                finishPreflight(resolve, JSON.parse(preflightOutput.getStdout()));
              } catch (error) {
                finishPreflight(reject, new Error(`Failed to parse meeting before summary generation: ${error.message}`));
              }
              return;
            }
            finishPreflight(reject, new Error(preflightOutput.getStderr().trim() || 'Meeting not found'));
          });
          python.on('error', (error) => finishPreflight(reject, controller.signal.aborted ? createAiAddonCancelError('Summary generation was cancelled.') : error));
        };
        // While a delete copies between two disks the read would fail on the lock of the library.
        waitForLibraryCommands().then(readMeeting).catch((error) => finishPreflight(reject, error));
      }).catch((error) => {
        clearActiveSummaryGeneration();
        throw error;
      });

      // Preflight child is done; clear so cancel can treat this as "queued / not running".
      if (activeSummaryGeneration && activeSummaryGeneration.controller === controller) {
        activeSummaryGeneration.process = null;
      }

      if (controller.signal.aborted) {
        clearActiveSummaryGeneration();
        throw createAiAddonCancelError('Summary generation was cancelled.');
      }

      if (!meeting || !meeting.transcriptPath) {
        clearActiveSummaryGeneration();
        throw new Error('Meeting transcript is not available for summary generation.');
      }
      // The hash below then shows that it is the transcript that the person was shown.
      const isTranscribed = !meeting.transcriptionStatus || meeting.transcriptionStatus === 'completed' || hasKeptTranscript(meeting);
      if (!isTranscribed || isTranscriptionWaitingOrRunning(normalizedMeetingId)) {
        clearActiveSummaryGeneration();
        throw new Error('The transcription of this recording has not finished. Wait for it to finish, or transcribe the recording in Library first.');
      }

      let aiStatus;
      try {
        // Skip full GGUF re-hash on every generate; setup/validate already pin checksums.
        // Re-verify only when the artifact mtime/size changed since the last match.
        const statusOptions = getAiAddonRuntimeOptions({
          verifySelectedSummaryOnly: true, reuseSpeakrsCliHashes: true,
          verifyChecksums: true,
          verifyChecksumsIfChanged: true,
          ...(modelId ? { summaryModelId: modelId } : {}),
        });
        aiStatus = await checkAiAddonSetupStatus(statusOptions);
      } catch (error) {
        clearActiveSummaryGeneration();
        throw error;
      }

      if (controller.signal.aborted) {
        clearActiveSummaryGeneration();
        throw createAiAddonCancelError('Summary generation was cancelled.');
      }
      const linuxSummaryReadyForAdmission = platform === 'linux'
        && aiStatus.features.summary.cache?.valid === true
        && aiStatus.features.summary.runtimeCache?.valid === true;
      if (aiStatus.features.summary.status === 'unsupported' && !linuxSummaryReadyForAdmission) {
        clearActiveSummaryGeneration();
        throw new Error(
          (aiStatus.features.summary.availability && aiStatus.features.summary.availability.reason)
          || aiStatus.features.summary.error
          || 'Local summaries are not supported on this platform.',
        );
      }
      if (isSummaryRuntimeRepairRequired(
        aiStatus.features.summary,
        findSummaryLibraryModel(aiStatus, aiStatus.features.summary.modelId || modelId),
      )) {
        const repairError = createSummaryRuntimeRepairError({
          modelId: aiStatus.features.summary.modelId || modelId || null,
          runtimeArtifact: aiStatus.features.summary.runtimeCache?.runtimeArtifact || null,
        });
        sendToRenderer('summary-progress', {
          feature: 'summary',
          meetingId: normalizedMeetingId,
          phase: 'error',
          message: SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE,
          errorCode: repairError.code,
          ...(repairError.details ? { errorDetails: repairError.details } : {}),
        });
        clearActiveSummaryGeneration();
        throw repairError;
      }
      if ((!linuxSummaryReadyForAdmission
        && (aiStatus.features.summary.status !== 'ready' || !aiStatus.features.summary.setupComplete))) {
        clearActiveSummaryGeneration();
        throw new Error('Summaries & Chat setup is not ready.');
      }

      const selectedModelId = aiStatus.features.summary.modelId;
      if (modelId && modelId !== selectedModelId) {
        clearActiveSummaryGeneration();
        throw new Error('The selected summary model is unavailable. Choose another installed model.');
      }
      const languagePolicy = getSummaryLanguagePolicy(selectedModelId, platform, arch);
      if (!languagePolicy.languages.includes(summaryLanguage)) {
        clearActiveSummaryGeneration();
        throw new Error('This model can’t write a summary in that language. Choose another language or model.');
      }
      if (!/^sha256:[a-f0-9]{64}$/.test(sourceTranscriptHash || '')) {
        clearActiveSummaryGeneration();
        throw new Error('generate-summary requires the hash of the transcript');
      }
      // Main's own answer, from the words it has just read. A language the page sends is not used.
      // Without any sign of it the recording counts as English; `recordingLanguage` is then null and the model is told nothing.
      const { language: transcriptLanguage, recordingLanguage } = resolveSummaryChoice(meeting, SAME_AS_RECORDING, languagePolicy);
      if (summaryLanguageSource === SAME_AS_RECORDING && summaryLanguage !== transcriptLanguage) {
        clearActiveSummaryGeneration();
        throw new Error('The recording’s language changed. Open Prepare summary and try again.');
      }
      const artifact = getSummaryArtifactForPlatform(selectedModelId, platform, arch);
      if (!artifact) {
        clearActiveSummaryGeneration();
        throw new Error('No summary model artifact is available for this platform.');
      }

      let modelPath;
      let runtimeDir;
      let transcriptPath;
      try {
        modelPath = getSummaryArtifactPath(app.getPath('userData'), artifact);
        runtimeDir = aiStatus.features.summary.runtimeCache?.runtimeDir || getSummaryRuntimeDir(app.getPath('userData'), artifact);
        transcriptPath = assertSafeExistingTranscriptPath(meeting.transcriptPath);
        const transcriptText = await fs.promises.readFile(transcriptPath, 'utf8');
        if (hashTranscriptTextLF(transcriptText) !== sourceTranscriptHash) {
          throw new Error(TRANSCRIPT_CHANGED_MESSAGE);
        }
        if (isTranscriptWithoutSpeech(transcriptText)) {
          throw new Error('No speech was found in this recording, so there is nothing to summarize.');
        }
      } catch (error) {
        clearActiveSummaryGeneration();
        throw error;
      }

      const transcriptBase = transcriptPath.replace(/\.md$/i, '');
      const meetingTag = normalizeTag(meeting.tag);
      const requestedTemplate = template || meetingTag || 'other';
      const attemptId = `${Date.now()}-${process.pid}-${++summaryAttemptCounter}`;
      const outputJson = `${transcriptBase}.${attemptId}.summary.json`;
      const outputMarkdown = `${transcriptBase}.${attemptId}.summary.md`;
      const outputJsonTemp = `${outputJson}.tmp`;
      const outputMarkdownTemp = `${outputMarkdown}.tmp`;
      const previousSummaryMetadata = meeting.ai && meeting.ai.summary;
      const previousSummaryPaths = previousSummaryMetadata
        ? [previousSummaryMetadata.jsonPath, previousSummaryMetadata.markdownPath].filter(Boolean)
        : [];
      const diarizationMetadata = meeting.ai && meeting.ai.diarization;
      const speakerNames = { ...(diarizationMetadata?.speakerNames || {}) };
      const speakerMetadataPath = diarizationMetadata
        && diarizationMetadata.status === 'completed'
        && diarizationMetadata.segmentsPath;
      let speakersJsonPath;
      try {
        speakersJsonPath = speakerMetadataPath ? assertSafeExistingSegmentsPath(speakerMetadataPath) : null;
      } catch (error) {
        if (error.code !== 'ENOENT') {
          clearActiveSummaryGeneration();
          throw error;
        }
        speakersJsonPath = null;
      }

      return enqueueAiComputeAction(async () => {
        return runWallClockComputeAction({
        timeoutMs: AI_COMPUTE_TIMEOUT_MS.summary,
        label: 'Summary generation',
        terminateProcess: (proc) => {
          // Mirror quit kill-loop: never terminate update-ai during metadata finalization
          // after meetings.json may already reference the sidecars.
          if (activeSummaryGeneration
            && activeSummaryGeneration.controller === controller
            && activeSummaryGeneration.phase === 'metadata') {
            return Promise.resolve();
          }
          return terminateProcessBestEffort(proc);
        },
        action: async (registerProcess, wallClockOpts) => {
        if (controller.signal.aborted) throw createAiAddonCancelError('Summary generation was cancelled.');
        let cudaStatus;
        let summaryCudaStatus;
        if (platform === 'linux') {
          // CUDA admission runs before the summary subprocess exists. Keep the
          // probe in the same active-process slot so quit can terminate it
          // instead of clearing the slot and leaving the queue action hanging.
          const registerSummaryProcess = (proc) => {
            const isCurrent = activeSummaryGeneration
              && activeSummaryGeneration.controller === controller
              && !controller.signal.aborted;
            const registeredProcess = registerProcess(proc);
            if (!isCurrent) {
              // The action may have been queued when quit cleared its slot.
              // Kill a child that races into admission after that abort and
              // reject before it can become an orphaned compute action.
              Promise.resolve(terminateProcessBestEffort(registeredProcess)).catch(() => {});
              throw createAiAddonCancelError('Summary generation was cancelled because the app is quitting.');
            }
            activeSummaryGeneration.process = registeredProcess;
            return registeredProcess;
          };
          if (controller.signal.aborted) {
            throw createAiAddonCancelError('Summary generation was cancelled because the app is quitting.');
          }
          const legacyCuda12Runtime = getSummaryRuntimeCudaMajor(aiStatus.features.summary.runtimeCache?.runtimeArtifact) === 12;
          if (!legacyCuda12Runtime) {
            // CUDA 13 (H-6): the llama.cpp build brings its own pinned CUDA 13.5
            // libraries; admit only a CUDA 13 capable GPU and driver.
            if (typeof resolveSummaryCudaStatus !== 'function') {
              throw new Error('Linux local summaries require the CUDA 13 device check.');
            }
            summaryCudaStatus = await resolveSummaryCudaStatus({
              registerProcess: registerSummaryProcess,
              cancelSignal: controller.signal,
            });
            if (controller.signal.aborted) {
              throw createAiAddonCancelError('Summary generation was cancelled because the app is quitting.');
            }
            if (!isLinuxCudaStatusReadyForAdmission(summaryCudaStatus, 'cuda13')) {
              throw new Error(`Summaries & Chat on Linux need an NVIDIA GPU with a driver that supports CUDA 13.${summaryCudaStatus?.error ? ` ${summaryCudaStatus.error}` : ''} CPU mode is not supported.`);
            }
          } else {
            // Legacy CUDA 12 install (before H-6): unchanged managed CUDA 12 gate.
            if (typeof resolveCudaStatusForTranscription !== 'function') {
              throw new Error('Linux local summaries require the live CUDA runtime resolver.');
            }
            cudaStatus = await resolveCudaStatusForTranscription({
              registerProcess: registerSummaryProcess,
            });
            if (controller.signal.aborted) {
              throw createAiAddonCancelError('Summary generation was cancelled because the app is quitting.');
            }
            if (!isLinuxCudaStatusReadyForAdmission(cudaStatus)) {
              throw new Error('Linux local summaries require an admitted managed CUDA 12 runtime and NVIDIA GPU.');
            }
          }
        }
        const deviceMemory = await getSummaryDeviceMemory({ live: true });
        if (controller.signal.aborted) throw createAiAddonCancelError('Summary generation was cancelled.');
        const admittedStatus = await checkAiAddonSetupStatus(getAiAddonRuntimeOptions({
          verifySelectedSummaryOnly: true, reuseSpeakrsCliHashes: true,
          verifyChecksums: true, verifyChecksumsIfChanged: true, summaryModelId: selectedModelId, deviceMemory,
          ...(cudaStatus !== undefined ? { cudaStatus } : {}),
          ...(summaryCudaStatus !== undefined ? { summaryCudaStatus } : {}),
        }));
        if (controller.signal.aborted) throw createAiAddonCancelError('Summary generation was cancelled.');
        const admittedFit = admittedStatus.features.summary.fit || admittedStatus.summaryLibrary?.models?.find((item) => item.modelId === selectedModelId)?.fit;
        if (admittedFit?.blocked === true) {
          throw new Error(admittedFit.reason || 'This model cannot run safely on this computer.');
        }
        if (isSummaryRuntimeRepairRequired(
          admittedStatus.features.summary,
          findSummaryLibraryModel(admittedStatus, admittedStatus.features.summary.modelId || selectedModelId),
        )) {
          const repairError = createSummaryRuntimeRepairError({
            modelId: admittedStatus.features.summary.modelId || selectedModelId || null,
            runtimeArtifact: admittedStatus.features.summary.runtimeCache?.runtimeArtifact || null,
          });
          sendToRenderer('summary-progress', {
            feature: 'summary',
            meetingId: normalizedMeetingId,
            phase: 'error',
            message: SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE,
            errorCode: repairError.code,
            ...(repairError.details ? { errorDetails: repairError.details } : {}),
          });
          throw repairError;
        }
        if (getSummaryLanguagePolicy(selectedModelId, platform, arch).version !== languagePolicy.version
          || !getSummaryLanguagePolicy(selectedModelId, platform, arch).languages.includes(summaryLanguage)
          || JSON.stringify(admittedStatus.features.summary.runtimeCache?.runtimeArtifact) !== JSON.stringify(aiStatus.features.summary.runtimeCache?.runtimeArtifact)
          || admittedStatus.features.summary.runtimeCache?.runtimeDir !== aiStatus.features.summary.runtimeCache?.runtimeDir
          || admittedStatus.features.summary.modelId !== selectedModelId
          || admittedStatus.features.summary.artifactId !== aiStatus.features.summary.artifactId
          || (admittedStatus.features.summary.availability && admittedStatus.features.summary.availability.supported === false)
          || (platform !== 'linux' && (admittedStatus.features.summary.status !== 'ready'
            || !admittedStatus.features.summary.setupComplete))
          || (platform === 'linux' && (admittedStatus.features.summary.cache?.valid !== true
            || admittedStatus.features.summary.runtimeCache?.valid !== true))) {
          throw new Error(
            (admittedStatus.features.summary.availability && admittedStatus.features.summary.availability.supported === false
              && admittedStatus.features.summary.availability.reason)
            || 'Summary installation changed while queued. Check Settings and retry.',
          );
        }
        let summaryEnv = buildClearedHuggingFaceTokenEnv(buildHuggingFaceOfflineEnv());
        if (platform === 'linux' || platform === 'win32') {
          summaryEnv = {
            ...summaryEnv,
            ...buildSummaryRuntimeEnv({
              userDataDir: app.getPath('userData'),
              artifact,
              runtimeDir,
              runtimeArtifact: admittedStatus.features.summary.runtimeCache?.runtimeArtifact,
              platform,
              arch,
              distributionMode,
              windowsSystemCudaDirs: typeof getSystemCudaDllDirs === 'function'
                ? await getSystemCudaDllDirs('llamaCpp')
                : [],
              resourcesPath,
            }),
          };
        }
        let spawnedSummary = false;
        let summaryRunnerSpawned = false;
        let summaryRunnerFinishedNormally = false;
        let borrowedServer = null;
        let cleanupServerAbort = () => {};
        let jobTempDir = null;
        let jobTempDirRemoved = false;
        let jobTempBaseDir = null;
        const cleanupJobTempDir = async () => {
          if (jobTempDirRemoved || !jobTempDir) {
            return;
          }
          jobTempDirRemoved = true;
          await removeSummaryJobTempDir({
            dir: jobTempDir,
            baseDir: jobTempBaseDir,
            fsModule: fs,
            pathModule: path,
            platform,
          });
        };
        const runtimeBuildForDetails = extractSummaryRuntimeBuild(
          admittedStatus.features.summary.runtimeCache?.runtimeArtifact || null,
        );
        const serverHost = getSummarySlotCoordinator(ensureSummaryProcessExited)?.getServerHost?.() || null;
        try {
        if (serverHost) {
          const runtimeArtifact = admittedStatus.features.summary.runtimeCache?.runtimeArtifact || null;
          const binaryInfo = serverHost.resolveServerBinary({ runtimeDir, runtimeArtifact });
          if (binaryInfo && binaryInfo.mode === 'server') {
            if (!activeSummaryGeneration || activeSummaryGeneration.controller !== controller || controller.signal.aborted) {
              clearActiveSummaryGeneration();
              throw createAiAddonCancelError('Summary generation was cancelled.');
            }
            activeSummaryGeneration.phase = 'summary';
            activeSummaryGeneration.process = null;
            const serverAbortController = new AbortController();
            const forwardAbort = (signal) => {
              if (!serverAbortController.signal.aborted) {
                serverAbortController.abort(signal?.reason || createAiAddonCancelError('Summary generation was cancelled.'));
              }
            };
            const onCancelAbort = () => forwardAbort(controller.signal);
            const onWallClockAbort = () => forwardAbort(wallClockOpts?.signal);
            controller.signal.addEventListener('abort', onCancelAbort, { once: true });
            if (controller.signal.aborted) forwardAbort(controller.signal);
            if (wallClockOpts && wallClockOpts.signal) {
              wallClockOpts.signal.addEventListener('abort', onWallClockAbort, { once: true });
              if (wallClockOpts.signal.aborted) forwardAbort(wallClockOpts.signal);
            }
            cleanupServerAbort = () => {
              controller.signal.removeEventListener('abort', onCancelAbort);
              wallClockOpts?.signal?.removeEventListener('abort', onWallClockAbort);
            };
            const wasLoaded = Boolean(serverHost.isModelLoaded?.());
            sendToRenderer('summary-progress', {
              meetingId: normalizedMeetingId,
              phase: 'loading-model',
              message: wasLoaded ? 'Using loaded local model…' : 'Loading local model into memory…',
            });
            borrowedServer = await serverHost.acquireServerForSummary({
              modelId: selectedModelId,
              modelName: artifact.modelLabel || artifact.label || selectedModelId,
              modelPath,
              runtimeDir,
              artifact,
              runtimeArtifact,
              binaryInfo,
              cancelSignal: serverAbortController.signal,
            });
            cleanupServerAbort();
            cleanupServerAbort = () => {};
            summaryEnv = {
              ...summaryEnv,
              AVANEVIS_LLAMA_SERVER_URL: borrowedServer.url,
              LLAMA_API_KEY: borrowedServer.token,
            };
          }
        }
        if (!borrowedServer) {
          // CLI fallback or unavailable server host: strictly release any
          // resident llama-server and confirm slot exit before spawning llama-cli (M1).
          if (typeof releaseSummaryModel === 'function') {
            await releaseSummaryModel('competing_compute');
          } else if (serverHost && typeof serverHost.releaseForCompetingCompute === 'function') {
            await serverHost.releaseForCompetingCompute('competing_compute');
          }
          summaryEnv = {
            ...summaryEnv,
            AVANEVIS_LLAMA_SERVER_URL: '',
            LLAMA_API_KEY: '',
          };
        }
        if (typeof fs?.promises?.mkdtemp === 'function' && typeof getTempBaseDir === 'function') {
          try {
            const candidateBase = getTempBaseDir();
            if (typeof candidateBase === 'string' && candidateBase.trim()) {
              jobTempBaseDir = candidateBase.trim();
              jobTempDir = await fs.promises.mkdtemp(path.join(jobTempBaseDir, 'avanevis-summary-'));
              summaryEnv = {
                ...summaryEnv,
                TMPDIR: jobTempDir,
                TEMP: jobTempDir,
                TMP: jobTempDir,
              };
            }
          } catch (_tempErr) {
            jobTempDir = null;
            jobTempBaseDir = null;
            // Without its own folder the runner would pick a temp location this
            // job cannot clean up, and prompt files hold transcript text.
            throw new Error('Could not create a temporary folder for this summary. Check free disk space and try again.');
          }
        }
        const speakerNamesPath = await writeSpeakerNamesFile({ speakerNames, dir: jobTempDir, fsModule: fs, pathModule: path });
        return await new Promise((resolve, reject) => {
        if (!activeSummaryGeneration || activeSummaryGeneration.controller !== controller || controller.signal.aborted) {
          clearActiveSummaryGeneration();
          reject(createAiAddonCancelError('Summary generation was cancelled.'));
          return;
        }

        let summarySettled = false;
        activeSummaryGeneration.phase = 'summary';
        // While assigning the actual subprocess, cancellation relies on the shared
        // AbortController. terminateProcessBestEffort is best-effort for null.
        activeSummaryGeneration.process = null;
        const summaryArgs = buildSummaryArgs({
          meetingId: normalizedMeetingId,
          transcriptPath,
          runtimeDir,
          modelPath,
          outputJson: outputJsonTemp,
          outputMarkdown: outputMarkdownTemp,
          speakersJsonPath,
          speakerNamesPath,
          profile: profile || 'balanced',
          modelLabel: artifact.modelLabel || artifact.modelId,
          modelId: selectedModelId,
          summaryLanguage,
          summaryLanguageSource,
          transcriptLanguage: recordingLanguage,
          sourceTranscriptHash,
          inferenceDescriptor: withSummaryKvCacheType(
            artifact.inference || { contextTokens: 32768, family: 'qwen', promptFormat: 'chatml', disableThinking: true },
            {
              artifact,
              runtimeArtifact: admittedStatus.features.summary.runtimeCache?.runtimeArtifact,
              distributionMode,
            },
          ),
          tag: meetingTag,
          template: requestedTemplate,
        });
        const python = (borrowedServer ? spawnTrackedPython : spawnSummaryPython)(summaryArgs, { cwd: pythonConfig.backendPath, env: summaryEnv, modelJob: true });
        summaryRunnerSpawned = true;
        if (!borrowedServer) {
          spawnedSummary = true;
        }
        activeSummaryGeneration.process = python;
        registerProcess(python);

        let output = '';
        let errorOutput = '';
        const stdoutOverflow = { overflowed: false };
        const cleanupCancel = (() => {
          const handleAbort = () => {
            if (summarySettled) {
              return;
            }
            terminateProcessBestEffort(python);
          };
          controller.signal.addEventListener('abort', handleAbort, { once: true });
          return () => controller.signal.removeEventListener('abort', handleAbort);
        })();
        const finish = (callback, value) => {
          if (summarySettled) {
            return;
          }
          summarySettled = true;
          cleanupCancel();
          clearActiveSummaryGeneration();
          callback(value);
        };

        python.stdout.on('data', (data) => {
          output = appendSpawnJsonStdout(output, data, stdoutOverflow);
        });

        // A progress line can arrive split across two reads, so keep the
        // unfinished tail and decode multi-byte text across reads.
        const stderrDecoder = new StringDecoder('utf8');
        let stderrRemainder = '';
        const handleSummaryStderrLines = (lines) => {
          for (const line of lines) {
            const progressEvent = parseAiBackendProgressLine(line, 'summary');
            if (progressEvent) {
              if (progressEvent.phase === 'error' && progressEvent.errorCode) {
                const enrichedDetails = sanitizeSummaryErrorDetails({
                  ...(progressEvent.errorDetails || {}),
                  ...(selectedModelId ? { modelId: selectedModelId } : {}),
                  ...(runtimeBuildForDetails ? { runtimeBuild: runtimeBuildForDetails } : {}),
                });
                sendToRenderer('summary-progress', {
                  ...progressEvent,
                  meetingId: normalizedMeetingId,
                  ...(enrichedDetails ? { errorDetails: enrichedDetails } : {}),
                });
              } else {
                sendToRenderer('summary-progress', progressEvent);
              }
            }
          }
        };
        python.stderr.on('data', (data) => {
          const stderrChunk = Buffer.isBuffer(data) ? stderrDecoder.write(data) : String(data);
          errorOutput = appendSpawnLogBuffer(errorOutput, stderrChunk);
          const split = splitBufferedLines(stderrChunk, stderrRemainder);
          // A line this long is not a progress event; drop it instead of growing.
          stderrRemainder = split.remainder.length > 65536 ? '' : split.remainder;
          handleSummaryStderrLines(split.lines);
        });

        python.on('close', async (code) => {
          const stderrTail = stderrRemainder + stderrDecoder.end();
          stderrRemainder = '';
          if (stderrTail) handleSummaryStderrLines([stderrTail]);
          // The library names the files of this attempt, or nobody can tell.
          let keepAttemptFiles = false;
          await cleanupJobTempDir();
          const cleanupTempFiles = () => removeSummarySidecarFiles([
            outputJsonTemp,
            outputMarkdownTemp,
          ]);
          const cleanupAttemptFiles = () => removeSummarySidecarFiles([
            outputJsonTemp,
            outputMarkdownTemp,
            outputJson,
            outputMarkdown,
          ]);
          const installFinalSidecars = async () => {
            try {
              await renameWithRetry(outputJsonTemp, outputJson, fs);
              await renameWithRetry(outputMarkdownTemp, outputMarkdown, fs);
            } catch (error) {
              await cleanupAttemptFiles();
              throw error;
            }
          };

          try {
            if (controller.signal.aborted) {
              await cleanupAttemptFiles();
              finish(reject, createAiAddonCancelError('Summary generation was cancelled.'));
              return;
            }
            if (stdoutOverflow.overflowed) {
              await cleanupAttemptFiles();
              finish(reject, new Error('Summary generation output exceeded the maximum allowed size.'));
              return;
            }
            if (code !== 0) {
              await cleanupAttemptFiles();
              finish(reject, new Error(summarizeSummaryValidationError(errorOutput)));
              return;
            }
            if (!wallClockOpts?.signal?.aborted) {
              summaryRunnerFinishedNormally = true;
            }
            // While a delete copies between two disks the save would fail on the lock of the library.
            await waitForLibraryCommands();

            const result = JSON.parse(output);
            if (!result || typeof result !== 'object' || !result.metadata || typeof result.metadata !== 'object') {
              throw new Error('Summary generation returned an invalid result payload.');
            }

            if (result.metadata.language !== summaryLanguage
              || result.metadata.languageSource !== summaryLanguageSource
              || (result.metadata.transcriptLanguage ?? null) !== recordingLanguage
              || !['passed', 'unsure'].includes(result.metadata.languageCheck)
              || result.metadata.modelId !== selectedModelId
              || result.metadata.languagePolicyVersion !== languagePolicy.version
              || result.metadata.sourceTranscriptHash !== sourceTranscriptHash
              || hashTranscriptTextLF(await fs.promises.readFile(transcriptPath, 'utf8')) !== sourceTranscriptHash) {
              throw new Error('The transcript changed, or the summary didn’t match your choices. Open Prepare summary and try again.');
            }

            // Enter metadata phase before renames so quit/cancel cannot abort
            // during finalization and then delete sidecars after meetings.json
            // has already been updated (or leave inconsistent state).
            if (activeSummaryGeneration && activeSummaryGeneration.controller === controller) {
              activeSummaryGeneration.phase = 'metadata';
            }

            if (controller.signal.aborted) {
              await cleanupAttemptFiles();
              finish(reject, createAiAddonCancelError('Summary generation was cancelled.'));
              return;
            }

            await installFinalSidecars();

            // Bail before spawning update-ai if cancel landed after renames.
            // Sidecars exist on disk; meetings.json is still untouched.
            if (controller.signal.aborted) {
              await cleanupAttemptFiles();
              finish(reject, createAiAddonCancelError('Summary generation was cancelled.'));
              return;
            }

            const templateVersion = typeof result.metadata.templateVersion === 'string' && result.metadata.templateVersion.trim()
              ? result.metadata.templateVersion.trim()
              : null;
            const summaryMetadata = {
              status: 'completed',
              language: summaryLanguage,
              languageSource: summaryLanguageSource,
              transcriptLanguage,
              languageCheck: result.metadata.languageCheck,
              languagePolicyVersion: languagePolicy.version,
              modelId: selectedModelId,
              modelProfile: result.metadata.profile,
              model: result.metadata.model,
              tag: meetingTag,
              template: requestedTemplate,
              ...(templateVersion ? { templateVersion } : {}),
              generatedAt: result.metadata.generatedAt,
              sourceTranscriptHash: result.metadata.sourceTranscriptHash,
              speakerNamesHash: result.metadata.speakerNamesHash || '',
              jsonPath: outputJson,
              markdownPath: outputMarkdown,
              error: null,
            };

            const updatedMeeting = await new Promise((metadataResolve, metadataReject) => {
              const recordingsDir = path.join(app.getPath('userData'), 'recordings');
              const pythonUpdate = spawnTrackedPython(getBackendModuleArgs('meeting_manager', [
                '--recordings-dir', recordingsDir,
                'update-ai',
                '--summary-json', JSON.stringify(summaryMetadata),
                '--', normalizedMeetingId,
              ]), { cwd: pythonConfig.backendPath });
              if (activeSummaryGeneration && activeSummaryGeneration.controller === controller) {
                activeSummaryGeneration.process = pythonUpdate;
              }
              registerProcess(pythonUpdate);

              let metadataOutput = '';
              let metadataErrorOutput = '';
              const metadataStdoutOverflow = { overflowed: false };
              pythonUpdate.stdout.on('data', (data) => {
                metadataOutput = appendSpawnJsonStdout(metadataOutput, data, metadataStdoutOverflow);
              });
              pythonUpdate.stderr.on('data', (data) => { metadataErrorOutput = appendSpawnLogBuffer(metadataErrorOutput, data); });
              pythonUpdate.on('close', (updateCode) => {
                // Once update-ai exits 0, meetings.json already references the
                // sidecars — never treat a late abort as failure that deletes them.
                if (updateCode === 0) {
                  keepAttemptFiles = true;
                  if (metadataStdoutOverflow.overflowed) {
                    metadataResolve({
                      ...meeting,
                      ai: { ...(meeting.ai || {}), summary: summaryMetadata },
                    });
                    return;
                  }
                  try {
                    metadataResolve(JSON.parse(metadataOutput));
                  } catch (error) {
                    metadataResolve({
                      ...meeting,
                      ai: { ...(meeting.ai || {}), summary: summaryMetadata },
                    });
                  }
                  return;
                }
                if (controller.signal.aborted) {
                  metadataReject(createAiAddonCancelError('Summary generation was cancelled.'));
                  return;
                }
                metadataReject(new Error(summarizeSummaryValidationError(metadataErrorOutput) || 'Failed to update summary metadata'));
              });
              pythonUpdate.on('error', (error) => {
                if (controller.signal.aborted) {
                  metadataReject(createAiAddonCancelError('Summary generation was cancelled.'));
                  return;
                }
                metadataReject(error);
              });
            }).catch(async (error) => {
              // It can have saved the library before it failed.
              const saved = await readSavedMeeting(normalizedMeetingId).catch(() => undefined);
              const isSaved = path.basename(String(saved?.ai?.summary?.jsonPath || '')) === path.basename(outputJson);
              keepAttemptFiles = isSaved || saved === undefined;
              if (!isSaved) throw error;
              return saved;
            });

            const recordingsDir = path.join(app.getPath('userData'), 'recordings');
            const currentMeeting = updatedMeeting && typeof updatedMeeting === 'object'
              ? updatedMeeting
              : meeting;
            const referencedSummary = currentMeeting.ai && currentMeeting.ai.summary;
            // By name: all of them lie in the recordings folder, and that can be a link, with another path behind it.
            const keepNames = new Set([
              outputJson,
              outputMarkdown,
              referencedSummary && referencedSummary.jsonPath,
              referencedSummary && referencedSummary.markdownPath,
            ].filter(Boolean).map((filePath) => path.basename(String(filePath)).toLowerCase()));
            const sameMeetingCandidates = new Set(
              previousSummaryPaths
                .filter((filePath) => isSameMeetingSummarySidecar({ filePath, recordingsDir, transcriptBase }))
                .map((filePath) => path.resolve(String(filePath))),
            );
            const listedNames = new Set();
            try {
              const entries = await fs.promises.readdir(recordingsDir, { withFileTypes: true });
              for (const entry of entries) {
                listedNames.add(entry.name);
                if (!entry.isFile()) {
                  continue;
                }
                const candidate = path.join(recordingsDir, entry.name);
                if (isSameMeetingSummarySidecar({ filePath: candidate, recordingsDir, transcriptBase })) {
                  sameMeetingCandidates.add(path.resolve(candidate));
                }
              }
            } catch (error) {
              if (!error || error.code !== 'ENOENT') {
                console.warn('Could not scan for orphaned summary sidecars:', error.message);
              }
            }
            const replaced = (await findPreviousSummaries({
              filePaths: previousSummaryPaths, audioPath: meeting.audioPath, recordingsDir, fs,
            })).filter((filePath) => !keepNames.has(path.basename(filePath).toLowerCase()));
            for (const filePath of sameMeetingCandidates) {
              if (!keepNames.has(path.basename(filePath).toLowerCase())
                && await isSameNameOnDisk({ filePath, transcriptBase, listedNames, fs })) replaced.push(filePath);
            }
            // After the time limit another summary can have been made and saved since. Its files are not in the
            // set above, so an answer that comes that late removes nothing. The next summary does.
            if (activeSummaryGeneration?.controller === controller) await removeSummarySidecarFiles(replaced);

            try {
              onSummaryCommitted({ meetingId: normalizedMeetingId, meeting: updatedMeeting });
            } catch (_error) {
              // Derived cache notification must never break committed summary settlement.
            }

            finish(resolve, {
              ...result,
              jsonPath: outputJson,
              markdownPath: outputMarkdown,
              meeting: updatedMeeting,
            });
          } catch (error) {
            await (keepAttemptFiles ? cleanupTempFiles() : cleanupAttemptFiles());
            finish(reject, error);
          }
        });

        python.on('error', async (error) => {
          if (summarySettled) {
            return;
          }
          await cleanupJobTempDir();
          await removeSummarySidecarFiles([
            outputJsonTemp,
            outputMarkdownTemp,
          ]);
          finish(reject, controller.signal.aborted ? createAiAddonCancelError('Summary generation was cancelled.') : error);
        });
        });
        } finally {
          cleanupServerAbort();
          if (!summaryRunnerSpawned) {
            await cleanupJobTempDir();
          }
          if (borrowedServer) {
            const abortedMidRequest = summaryRunnerSpawned
              && !summaryRunnerFinishedNormally
              && Boolean(controller.signal.aborted || wallClockOpts?.signal?.aborted);
            await Promise.resolve(borrowedServer.release({ aborted: abortedMidRequest })).catch(() => {});
          }
          if (spawnedSummary) {
            await ensureSummaryProcessExited().catch(() => {});
          }
        }
        },
        });
      }).then((result) => {
        reportWork('summary', { id: normalizedMeetingId });
        return result;
      }, (error) => {
        if (!controller.signal.aborted) reportWork('summary', { id: normalizedMeetingId, failed: true });
        // Metadata-phase terminate is skipped so a hung update-ai can outlive the
        // wall-clock reject + settle grace. finish() never runs in that case and
        // would leave a sticky "already running" lock. Sidecars are already
        // committed — clearing the slot is safe and mirrors the quit invariant.
        if (activeSummaryGeneration && activeSummaryGeneration.controller === controller) {
          activeSummaryGeneration = null;
        }
        throw error;
      });
    });

    ipcMain.handle('cancel-summary-generation', async (event, options = {}) => {
      assertTrustedRendererSender(event);

      if (!activeSummaryGeneration) {
        return { canceled: false, message: 'No summary generation is currently running.' };
      }

      const requestedMeetingId = options && options.meetingId ? String(options.meetingId) : null;
      if (requestedMeetingId && requestedMeetingId !== activeSummaryGeneration.meetingId) {
        return { canceled: false, message: 'A different meeting summary is currently running.' };
      }

      // The preflight/summary phases are safe to terminate. Once sidecars are
      // written, let the quick metadata update finish so summary files are tracked.
      if (activeSummaryGeneration.phase === 'metadata') {
        return { canceled: false, message: 'Summary output is being saved and can no longer be cancelled.' };
      }

      const processRef = activeSummaryGeneration.process;
      activeSummaryGeneration.controller.abort(createAiAddonCancelError('Summary generation was cancelled.'));
      terminateProcessBestEffort(processRef);
      // Clear immediately when no subprocess is registered yet (queued behind other
      // compute, or between preflight and enqueue) so cancel cannot leave a sticky
      // "already running" lock. The enqueued closure self-rejects when it runs.
      // When a child is live, keep the slot until finish() clears it.
      if (!processRef) {
        activeSummaryGeneration = null;
      }
      return { canceled: true };
    });
  }

  return {
    hasActiveSummaryGeneration,
    canAbortActiveSummaryGeneration,
    abortActiveSummaryForQuit,
    getActiveSummaryPhase,
    getActiveSummaryProcess,
    registerIpc,
  };
}

/**
 * Convenience wiring helper: build the summary service and register IPC.
 * Returns the service so quit-flow helpers in quit-drain.js can call the exported
 * probes and abort helpers.
 */
function registerSummaryService(ipcMain, deps) {
  const service = createSummaryService(deps);
  service.registerIpc(ipcMain);
  return service;
}

module.exports = {
  createSummaryService,
  registerSummaryService,
  isSameMeetingSummarySidecar,
};
