'use strict';

// The Parakeet meeting job: device probe, temp folder, child process and admission.

const {
  isSafeRecordingsMarkdownPath,
  AI_COMPUTE_TIMEOUT_MS,
  USER_CANCELLED_TRANSCRIPTION_ERROR,
  QUEUE_JOB_STATUSES,
  QUEUE_JOB_PHASES,
  resolveMeetingDurationSeconds,
  upsertQueueJob,
  removeQueueJob,
  setActiveQueueMeeting,
  isTranscriptionJobCancelled,
  clearTranscriptionJobCancelFlag,
  isTranscriptionJobDeleted,
  getTranscriptionCancelGuardGeneration,
  getTranscriptionDeleteGuardGeneration,
} = require('../../main-process-helpers');
const {
  invalidateStatusCache: invalidateParakeetStatusCache,
  modelDir: parakeetModelDir,
  resolveEffectiveRuntimeDir,
  vadDir: parakeetVadDir,
} = require('../parakeet-setup');
const { PARAKEET_SUPPORTED_LANGUAGES, getAdapterSpec } = require('../transcription-engine-catalog');
const { removeAttemptFiles } = require('./attempt-files');
const { TRANSCRIPT_CHANGED } = require('./transcript-replacement');
const {
  buildParakeetBootstrapArgs,
  buildParakeetDeviceProbeArgs,
  buildParakeetProcessError,
  isCpuParakeetAdapter,
  launchParakeetBootstrap,
  parakeetInterpreterCacheRoot,
  parseDeviceProbeStdout,
  resolveBundledSitePackagesDir,
  resolveEmbeddedPythonPth,
  resolveParakeetPythonExecutable,
} = require('../parakeet-runtime');
const { validateStoredRequest } = require('../transcription-engine-resolver');
const { resolveTranscriptionTimeoutMs } = require('../../main-process/compute-timeout-helpers');
const { isTranscriptWithoutSpeech } = require('../../main-process/transcript-speech');
const { createLanguageCheck } = require('./language-check');
const { createPartialRecordingCheck } = require('./partial-recording');
const { createSpeakerState, createSpeakerStep } = require('./speaker-step');
const { createStartCopyJob } = require('./start-copy-job');

function createParakeetJob(context) {
  const {
    app, path, fs, os, pythonConfig, getBackendModuleArgs, enqueueAiComputeAction,
    collectPythonProcessOutput, sendToRenderer, getRecordingsDir, assertSafeExistingRecordingAudioPath,
    terminateProcessBestEffort, sanitizeTranscriptionError,
    commitTranscriptionAttempt, failTranscriptionAttempt, spawnParakeetPython,
    runParakeetDiarizationProcessForJob, getParakeetStatusForJob,
    probeParakeetRuntime, runParakeetProcessForJob, isQuitCommitted, runWallClockComputeAction, resourcesPath,
    distributionMode, getParakeetSystemCudaDirs, requiresStoreParakeetCuda, spawnParakeetWithStoreCache,
    getParakeetTempRootInfo,
    activeParakeetTempDirs, resolveJailedParakeetUserDataTempRoot, getParakeetRuntimeDirStamp,
    invalidateParakeetProbeCache, verifiedParakeetProbeCache, buildCudaProbeFingerprint,
    buildParakeetProbeCacheKey, recordVerifiedParakeetProbe,
    transcriptionQueueState, inFlightAttemptTokenByMeetingId, publishTranscriptionQueueState, getJobEpoch,
    throwIfJobBlocked, lookupMeetingById, runMeetingManagerAction,
    writeAttemptCaptionsSidecar, cleanupAttemptCaptionsSidecar,
    transcriptionTargetOptions,
  } = context;
  const {
    canFindSpeakers, describeSpeakerFailure, findSpeakers, resolveSpeakerStatus, saveSpeakerOutcome,
  } = createSpeakerStep(context);
  const { describeUnreadPart, refuseToReplaceWithPart } = createPartialRecordingCheck(context);
  const { checkLanguage } = createLanguageCheck(context);

  function resolveParakeetBundledSitePackages(adapterId) {
    if (!isCpuParakeetAdapter(adapterId)) {
      return '';
    }
    return resolveBundledSitePackagesDir({
      pythonExe: pythonConfig.pythonExe,
      platform: process.platform,
      fsModule: fs,
      pathModule: path,
    }) || '';
  }

  const startCopies = createStartCopyJob({ ...context, resolveParakeetBundledSitePackages });

  async function probeParakeetAtRuntime(
    runtimePath,
    expectedDevice,
    registerProcess,
    { adapterId = null, bypassCache = false, runtimeLockId = '' } = {},
  ) {
    const windowsSystemCudaDirs = await getParakeetSystemCudaDirs(expectedDevice);
    if (requiresStoreParakeetCuda(expectedDevice) && windowsSystemCudaDirs.length === 0) {
      invalidateParakeetProbeCache();
      return { device: 'cpu', deviceAvailable: false };
    }
    const cudaFingerprint = await buildCudaProbeFingerprint(expectedDevice, windowsSystemCudaDirs);
    const cacheKey = buildParakeetProbeCacheKey({
      runtimePath,
      expectedDevice,
      adapterId,
      windowsSystemCudaDirs,
      cudaFingerprint,
      runtimeLockId,
    });
    const currentStamp = getParakeetRuntimeDirStamp(runtimePath);
    if (!bypassCache && currentStamp) {
      const cached = verifiedParakeetProbeCache.get(cacheKey);
      if (cached && cached.stamp === currentStamp && cached.deviceAvailable === true && cached.device === expectedDevice) {
        return { device: cached.device, deviceAvailable: true };
      }
    }
    const executable = resolveParakeetPythonExecutable({
      pythonExe: pythonConfig.pythonExe, backendPath: pythonConfig.backendPath,
      runtimeDir: runtimePath,
      cacheRoot: parakeetInterpreterCacheRoot(app.getPath('userData'), path),
    });
    const args = getBackendModuleArgs('transcription.parakeet_bootstrap',
      buildParakeetBootstrapArgs({
        backendPath: pythonConfig.backendPath,
        runtimeDir: runtimePath,
        pthFile: resolveEmbeddedPythonPth(executable, fs),
        bundledSitePackages: resolveParakeetBundledSitePackages(adapterId),
        commandArgs: buildParakeetDeviceProbeArgs(expectedDevice),
      }));
    const stdout = await launchParakeetBootstrap({
      spawnParakeetPython: spawnParakeetPython
        ? (args, options) => spawnParakeetWithStoreCache(args, options, windowsSystemCudaDirs)
        : spawnParakeetPython,
      args,
      runtimeDir: runtimePath,
      cwd: pythonConfig.backendPath,
      registerProcess,
    });
    const parsed = parseDeviceProbeStdout(stdout);
    if (parsed && parsed.deviceAvailable === true && parsed.device === expectedDevice) {
      recordVerifiedParakeetProbe({
        runtimePath,
        expectedDevice,
        adapterId,
        windowsSystemCudaDirs,
        cudaFingerprint,
        runtimeLockId,
      });
    } else {
      verifiedParakeetProbeCache.delete(cacheKey);
    }
    return parsed;
  }

  async function acquireParakeetTempDir(prefix) {
    if (typeof fs?.promises?.mkdtemp !== 'function') {
      return { dir: null, release: async () => {} };
    }
    const info = getParakeetTempRootInfo();
    let rootDir = null;
    if (info.underUserData) {
      const jailed = await resolveJailedParakeetUserDataTempRoot({ create: true });
      if (jailed.status === 'unsafe') {
        throw createParakeetError(
          'Parakeet temporary directory path failed safety checks.',
          'PARAKEET_INVALID_OUTPUT',
        );
      }
      rootDir = jailed.status === 'ok' ? jailed.dir : (typeof os?.tmpdir === 'function' ? os.tmpdir() : null);
    } else if (info.rootDir) {
      rootDir = info.rootDir;
    }
    if (!rootDir) {
      return { dir: null, release: async () => {} };
    }

    let dir = await fs.promises.mkdtemp(path.join(rootDir, prefix));
    let tracked = dir;
    if (typeof fs?.promises?.realpath === 'function') {
      try {
        tracked = await fs.promises.realpath(dir);
      } catch (_error) {
        tracked = dir;
      }
    }
    activeParakeetTempDirs.add(tracked);
    return {
      dir,
      release: async () => {
        if (!dir) return;
        const dirToRemove = dir;
        const trackedDir = tracked;
        dir = null;
        tracked = null;
        try {
          await fs.promises.rm(dirToRemove, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch (_error) {
          // Best-effort; stale dir is also cleaned up on next startup.
        } finally {
          if (trackedDir) activeParakeetTempDirs.delete(trackedDir);
        }
      },
    };
  }

  async function acquireParakeetDecodeTempDir() {
    try {
      return await acquireParakeetTempDir('avanevis-parakeet-decode-');
    } catch (error) {
      if (error && error.code === 'PARAKEET_INVALID_OUTPUT') {
        throw error;
      }
      console.warn('Could not allocate Parakeet decode temp directory; continuing with fallback:', error?.message || error);
      return { dir: null, release: async () => {} };
    }
  }

  async function runParakeetProcess({ audioFile, candidatePath, request, runtimePath, modelPath,
    vadPath, speakerTurnsPath = null, preparedAudioPath = null, recordedAt = '', startCopy = null, registerProcess, beforeSpawn }) {
    const spec = getAdapterSpec(request.adapterId);
    const expectedDevice = spec.device;
    const expectedComputeType = spec.executionPrecision || 'float32';
    const windowsSystemCudaDirs = await getParakeetSystemCudaDirs(expectedDevice);
    if (requiresStoreParakeetCuda(expectedDevice) && windowsSystemCudaDirs.length === 0) {
      throw createParakeetError(
        'NVIDIA CUDA 13 Toolkit and cuDNN 9 are required for Parakeet GPU acceleration in Microsoft Store builds.',
        'PARAKEET_GPU_UNAVAILABLE',
      );
    }
    beforeSpawn();
    const decodeTemp = await acquireParakeetDecodeTempDir();
    const executable = resolveParakeetPythonExecutable({
      pythonExe: pythonConfig.pythonExe, backendPath: pythonConfig.backendPath,
      runtimeDir: runtimePath,
      cacheRoot: parakeetInterpreterCacheRoot(app.getPath('userData'), path),
    });
    const commandArgs = [
      '--run-module', 'transcription.parakeet_transcriber', '--module-args',
      '--file', audioFile, '--output', candidatePath,
      '--model-dir', modelPath, '--adapter-id', request.adapterId,
      '--artifact-revision', request.artifactRevision,
      '--runtime-lock-id', request.runtimeLockId,
      '--model-id', request.modelId,
      '--ffmpeg', pythonConfig.ffmpegPath,
    ];
    if (vadPath) commandArgs.push('--vad-dir', vadPath);
    if (speakerTurnsPath) commandArgs.push('--speaker-turns-json', speakerTurnsPath);
    if (preparedAudioPath) commandArgs.push('--prepared-audio', preparedAudioPath);
    if (decodeTemp.dir) commandArgs.push('--decode-temp-dir', decodeTemp.dir);
    if (recordedAt) commandArgs.push(`--recorded-at=${recordedAt}`);
    if (startCopy) commandArgs.push('--start-copy-dir', startCopy.dir, '--start-copy-key', startCopy.key);
    try {
      return await new Promise((resolve, reject) => {
        const child = spawnParakeetWithStoreCache(
          getBackendModuleArgs('transcription.parakeet_bootstrap',
            buildParakeetBootstrapArgs({
              backendPath: pythonConfig.backendPath,
              runtimeDir: runtimePath,
              pthFile: resolveEmbeddedPythonPth(executable, fs),
              bundledSitePackages: resolveParakeetBundledSitePackages(request.adapterId),
              commandArgs,
            })),
          { runtimeDir: runtimePath, cwd: pythonConfig.backendPath },
          windowsSystemCudaDirs,
        );
        if (typeof registerProcess === 'function') registerProcess(child);
        const output = collectPythonProcessOutput(child, { jsonResult: true });
        let settled = false;
        let spawnError = null;
        child.on('error', (error) => { spawnError = error; });
        child.on('close', async (code) => {
          if (settled) return;
          settled = true;
          try {
            output.assertStdoutWithinLimit();
            if (spawnError) throw spawnError;
            if (code !== 0) {
              invalidateParakeetProbeCache();
              throw buildParakeetProcessError(output.getStderr(), sanitizeTranscriptionError);
            }
            const result = JSON.parse(output.getStdout());
            const resultLanguage = String(result && result.language || '').trim().toLowerCase();
            const validLanguage = resultLanguage === 'auto'
              || resultLanguage === 'en'
              || PARAKEET_SUPPORTED_LANGUAGES.includes(resultLanguage);
            const validComputeType = result.computeType === expectedComputeType
              || (expectedComputeType === 'bfloat16' && result.computeType === 'float32');
            if (!result || result.engine !== 'parakeet' || result.device !== expectedDevice
                || !validComputeType || !validLanguage
                || result.modelId !== request.modelId
                || result.boundaryPolicy !== request.boundaryPolicy
                || result.adapterId !== request.adapterId
                || result.artifactRevision !== request.artifactRevision
                || result.runtimeLockId !== request.runtimeLockId
                || result.output_file !== candidatePath
                || !Array.isArray(result.segments) || !Number.isFinite(result.duration)
                || result.duration < 0 || typeof result.text !== 'string') {
              const error = new Error('Parakeet returned invalid or mismatched output.');
              error.code = 'PARAKEET_INVALID_OUTPUT';
              throw error;
            }
            let previousStart = -Infinity;
            for (const segment of result.segments) {
              if (!segment || !Number.isFinite(segment.start) || !Number.isFinite(segment.end)
                  || segment.start < 0 || segment.start < previousStart
                  || segment.end < segment.start
                  || segment.end > result.duration + .08 || typeof segment.text !== 'string') {
                const error = new Error('Parakeet returned invalid timestamps.');
                error.code = 'PARAKEET_INVALID_OUTPUT';
                throw error;
              }
              previousStart = segment.start;
            }
            const postCudaFingerprint = await buildCudaProbeFingerprint(expectedDevice, windowsSystemCudaDirs);
            recordVerifiedParakeetProbe({
              runtimePath,
              expectedDevice,
              adapterId: request.adapterId,
              windowsSystemCudaDirs,
              cudaFingerprint: postCudaFingerprint,
              runtimeLockId: request.runtimeLockId,
            });
            resolve(result);
          } catch (error) {
            reject(error);
          }
        });
      });
    } finally {
      await decodeTemp.release();
    }
  }

  function createParakeetError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  async function admitParakeetForAttempt(
    request,
    registerProcess,
    { signal = null, throwIfInterrupted = null, skipStandaloneProbe = false } = {},
  ) {
    const checkInterrupted = () => {
      if (typeof throwIfInterrupted === 'function') {
        throwIfInterrupted();
      } else if (signal && signal.aborted) {
        throw signal.reason || createParakeetError('Parakeet transcription was cancelled.', 'TRANSCRIPTION_CANCELLED');
      }
    };
    checkInterrupted();
    const spec = getAdapterSpec(request.adapterId);
    const userDataDir = app.getPath('userData');
    const status = await getParakeetStatusForJob({
      ...transcriptionTargetOptions(),
      userDataDir,
      adapterId: request.adapterId,
      distributionMode,
      resourcesPath,
      cancelSignal: signal,
    });
    checkInterrupted();
    const runtimePath = status.runtimeDir || resolveEffectiveRuntimeDir({
      userDataDir,
      adapterId: request.adapterId,
      lockDigest: request.runtimeLockId,
      distributionMode,
      resourcesPath,
    });
    if (status.status !== 'ready' || status.runtimeLockId !== request.runtimeLockId
        || status.artifactRevision !== request.artifactRevision) {
      invalidateParakeetStatusCache();
      if (status.runtimeOutdated === true || status.modelOutdated === true) {
        throw createParakeetError('Parakeet needs Repair after the app update.', 'PARAKEET_REPAIR_NEEDED');
      }
      throw createParakeetError(
        'The exact saved Parakeet runtime or model is unavailable.',
        status.code || 'PARAKEET_SELECTION_UNAVAILABLE',
      );
    }

    if (
      requiresStoreParakeetCuda(spec.device)
      && (await getParakeetSystemCudaDirs(spec.device)).length === 0
    ) {
      throw createParakeetError(
        'NVIDIA CUDA 13 Toolkit and cuDNN 9 are required for Parakeet GPU acceleration in Microsoft Store builds.',
        'PARAKEET_GPU_UNAVAILABLE',
      );
    }

    checkInterrupted();
    if (probeParakeetRuntime || !skipStandaloneProbe) {
      const probe = await (probeParakeetRuntime
        ? probeParakeetRuntime(runtimePath, { expectedDevice: spec.device, adapterId: request.adapterId, registerProcess })
        : probeParakeetAtRuntime(runtimePath, spec.device, registerProcess, {
          adapterId: request.adapterId,
          runtimeLockId: request.runtimeLockId,
        }));
      checkInterrupted();
      if (!probe || probe.deviceAvailable !== true || probe.device !== spec.device) {
        throw createParakeetError(
          spec.device === 'cpu'
            ? 'The Parakeet CPU runtime is unavailable for this attempt.'
            : 'The Parakeet GPU is unavailable for this attempt.',
          spec.device === 'cpu' ? 'PARAKEET_RUNTIME_INVALID' : 'PARAKEET_GPU_UNAVAILABLE',
        );
      }
    }

    return {
      spec,
      status,
      runtimePath,
      modelPath: parakeetModelDir(userDataDir, request.artifactRevision, spec.executionPrecision),
      vadPath: spec.lock.vad ? parakeetVadDir(userDataDir, spec.lock.vad.revision) : null,
    };
  }

  function prepareParakeetCandidate({ meeting, jobRequest, parakeetJobState }) {
    const stored = validateStoredRequest(meeting?.transcriptionRequest, transcriptionTargetOptions());
    const exactRequest = stored.ok
      && Object.keys(jobRequest).every((key) => stored.request[key] === jobRequest[key])
      && Object.keys(stored.request).every((key) => jobRequest[key] === stored.request[key]);
    if (!exactRequest) throw createParakeetError('Saved Parakeet selection is unavailable.', 'PARAKEET_SELECTION_UNAVAILABLE');
    const audioFile = assertSafeExistingRecordingAudioPath(meeting.audioPath);
    const parsed = path.parse(audioFile);
    const candidatePath = path.join(parsed.dir, `${parsed.name}.transcript-${jobRequest.attemptId}.md`);
    // A resume that read the library too early can start a saved attempt again. Its file is the transcript now.
    if (path.basename(String(meeting.transcriptPath || '')) === path.basename(candidatePath)) {
      throw createParakeetError('This transcript is already saved.', 'STALE_TRANSCRIPTION_ATTEMPT');
    }
    parakeetJobState.candidatePath = candidatePath;
    parakeetJobState.recordedAt = typeof meeting.date === 'string' ? meeting.date : '';
    if (!isSafeRecordingsMarkdownPath({ filePath: parakeetJobState.candidatePath, recordingsDir: getRecordingsDir() })) {
      throw createParakeetError('Invalid candidate transcript path.', 'PARAKEET_INVALID_OUTPUT');
    }
    return audioFile;
  }

  async function runParakeetAttempt(
    { jobRequest, audioFile, registerProcess, signal, throwIfInterrupted, throwIfBlocked, parakeetJobState },
    speakerTurns = null,
    { preparedAudioPath = null, skipStandaloneProbe = false } = {},
  ) {
    throwIfInterrupted();
    let admitted;
    try {
      admitted = await admitParakeetForAttempt(jobRequest, registerProcess, {
        signal,
        throwIfInterrupted,
        skipStandaloneProbe,
      });
    } catch (error) {
      error.parakeetStage = 'admission';
      throw error;
    }
    throwIfInterrupted();

    let turnsTemp = null;
    let speakerTurnsPath = null;
    try {
      if (speakerTurns) {
        turnsTemp = await acquireParakeetTempDir('avanevis-parakeet-turns-');
        if (!turnsTemp.dir) {
          throw createParakeetError('Could not create speaker-guided turns directory.', 'PARAKEET_GUIDED_TEMP_FAILED');
        }
        speakerTurnsPath = path.join(turnsTemp.dir, 'speaker-turns.json');
        await fs.promises.writeFile(speakerTurnsPath, `${JSON.stringify(speakerTurns)}\n`, 'utf8');
      }
      throwIfInterrupted();
      try {
        const runProcess = runParakeetProcessForJob || runParakeetProcess;
        const { modelStart, ...child } = await startCopies.runWithCopy({
          request: jobRequest,
          signal,
          parakeetJobState,
          throwIfBlocked,
          run: (startCopy) => runProcess({
            audioFile,
            candidatePath: parakeetJobState.candidatePath,
            request: jobRequest,
            runtimePath: admitted.runtimePath,
            modelPath: admitted.modelPath,
            vadPath: admitted.vadPath,
            speakerTurnsPath,
            ...(preparedAudioPath ? { preparedAudioPath } : {}),
            ...(startCopy ? { startCopy } : {}),
            recordedAt: parakeetJobState.recordedAt,
            registerProcess,
            beforeSpawn: throwIfInterrupted,
          }),
        });
        const markdown = await fs.promises.readFile(parakeetJobState.candidatePath, 'utf8');
        if (!markdown.trim() || !markdown.includes('## Transcript')) {
          throw createParakeetError('Parakeet candidate transcript is invalid.', 'PARAKEET_INVALID_OUTPUT');
        }
        throwIfInterrupted();
        startCopies.considerAfter({
          request: jobRequest, runtimePath: admitted.runtimePath, audioFile, result: { modelStart, segments: child.segments },
        });
        return { ...child, transcriptContent: markdown };
      } catch (error) {
        error.parakeetStage = error.parakeetStage || 'child';
        throw error;
      }
    } finally {
      if (turnsTemp) {
        await turnsTemp.release();
      }
    }
  }

  async function runGuidedParakeetPass({
    meetingId, epoch, audioFile, guidedAudioDir, canSkipDirectProbe, registerProcess, signal, throwIfInterrupted,
    runAttempt, speakerState,
  }) {
    const { turns, preparedAudioPath } = await findSpeakers({
      meetingId, epoch, audioFile, preparedAudioDir: guidedAudioDir, registerProcess, signal, throwIfInterrupted, speakerState,
    });
    if (!turns) return { done: false, result: null, preparedAudioPath };
    try {
      const guidedResult = await runAttempt(turns, {
        preparedAudioPath,
        skipStandaloneProbe: canSkipDirectProbe,
      });
      speakerState.guidedDiarizationResult = guidedResult.diarization || null;
      return { done: true, result: guidedResult, preparedAudioPath };
    } catch (error) {
      if (signal?.aborted || error.parakeetStage === 'admission') throw error;
      throwIfJobBlocked(meetingId, epoch);
      speakerState.guidanceError = error;
    }
    return { done: false, result: null, preparedAudioPath };
  }

  async function runParakeetCompute(
    { meetingId, epoch, jobRequest, meeting, audioFile, canRunGuided, parakeetJobState, speakerState },
    registerProcess,
    { signal } = {},
  ) {
    const throwIfInterrupted = () => {
      throwIfJobBlocked(meetingId, epoch);
      if (signal && signal.aborted) {
        throw signal.reason || new Error('Parakeet transcription deadline expired.');
      }
    };

    const runAttempt = (speakerTurns, options) => runParakeetAttempt(
      {
        jobRequest, audioFile, registerProcess, signal, throwIfInterrupted, parakeetJobState,
        throwIfBlocked: () => throwIfJobBlocked(meetingId, epoch),
      },
      speakerTurns,
      options,
    );

    await refuseToReplaceWithPart({ meeting, audioFile, isPartAccepted: parakeetJobState.isPartAccepted, registerProcess, throwIfInterrupted });
    const canSkipDirectProbe = !runParakeetProcessForJob;
    if (!canRunGuided) return runAttempt(null, { skipStandaloneProbe: canSkipDirectProbe });

    // Reject invalid Parakeet content before starting even the speaker pass.
    // runAttempt re-admits afterward in case files changed during that pass.
    try {
      await admitParakeetForAttempt(jobRequest, registerProcess, {
        signal,
        throwIfInterrupted,
      });
    } catch (error) {
      error.parakeetStage = 'admission';
      throw error;
    }

    let guidedAudioTemp = null;
    let guidedAudioDir = null;
    try {
      if (!runParakeetDiarizationProcessForJob && typeof fs?.promises?.mkdtemp === 'function') {
        try {
          guidedAudioTemp = await acquireParakeetTempDir('avanevis-parakeet-guided-audio-');
          guidedAudioDir = guidedAudioTemp.dir;
        } catch (tempError) {
          if (tempError && tempError.code === 'PARAKEET_INVALID_OUTPUT') {
            throw tempError;
          }
          console.warn('Could not allocate guided audio cache directory; continuing without shared decode cache:', tempError?.message || tempError);
          guidedAudioTemp = null;
          guidedAudioDir = null;
        }
      }
      const { done, result, preparedAudioPath } = await runGuidedParakeetPass({
        meetingId, epoch, audioFile, guidedAudioDir, canSkipDirectProbe, registerProcess, signal, throwIfInterrupted,
        runAttempt, speakerState,
      });
      if (done) return result;

      if (speakerState.noSpeakersResult) {
        sendToRenderer('transcription-progress', 'No speakers were found. Transcribing the full recording.\n');
      } else {
        const safeReason = describeSpeakerFailure({ speakerState }) || 'Speaker-guided transcription failed.';
        sendToRenderer(
          'transcription-progress',
          `Speaker-guided transcription failed; retrying with Parakeet on the full recording. ${safeReason}\n`,
        );
      }
      upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.transcribing, percent: null });
      publishTranscriptionQueueState();
      return await runAttempt(null, {
        preparedAudioPath,
        skipStandaloneProbe: canSkipDirectProbe,
      });
    } finally {
      if (guidedAudioTemp) {
        await guidedAudioTemp.release();
      }
    }
  }

  async function commitParakeetAttempt({ meetingId, epoch, jobRequest, audioFile, childResult, parakeetJobState }) {
    upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.persisting });
    publishTranscriptionQueueState();
    parakeetJobState.captionsCandidatePath = await writeAttemptCaptionsSidecar({
      audioFile,
      attemptId: jobRequest.attemptId,
      transcriptMarkdown: childResult.transcriptContent,
      transcriptPath: parakeetJobState.candidatePath,
      transcriptionResult: childResult,
    });
    const committed = await runMeetingManagerAction({
      label: 'Meeting status update', meetingId,
      action: (registerProcess) => {
        throwIfJobBlocked(meetingId, epoch);
        parakeetJobState.commitDispatched = true;
        return commitTranscriptionAttempt(meetingId, {
          attemptId: jobRequest.attemptId, candidatePath: parakeetJobState.candidatePath,
          ...(parakeetJobState.captionsCandidatePath ? { captionsCandidatePath: parakeetJobState.captionsCandidatePath } : {}),
          ...(parakeetJobState.replacementStamp ? { replacementStamp: parakeetJobState.replacementStamp } : {}),
          result: {
            ...jobRequest,
            language: childResult.detectedLanguage
              || (jobRequest.language && jobRequest.language !== 'auto' ? jobRequest.language : childResult.language)
              || 'auto',
            ...(childResult.detectedLanguage ? { detectedLanguage: childResult.detectedLanguage } : {}),
            ...(childResult.languageSource ? { languageSource: childResult.languageSource } : {}),
            device: childResult.device === 'metal' ? 'mps' : childResult.device,
            computeType: childResult.computeType,
            ...parakeetJobState.unreadPart,
          },
          cancelGeneration: getTranscriptionCancelGuardGeneration(transcriptionQueueState, meetingId),
          deleteGeneration: getTranscriptionDeleteGuardGeneration(transcriptionQueueState, meetingId),
        }, registerProcess);
      },
    });
    parakeetJobState.completed = true;
    parakeetJobState.captionsCandidatePath = null;
    return committed;
  }

  async function runQueuedParakeetJob({ meetingId, jobRequest, epoch, parakeetJobState, speakerState }) {
    throwIfJobBlocked(meetingId, epoch);
    setActiveQueueMeeting(transcriptionQueueState, meetingId);
    upsertQueueJob(transcriptionQueueState, {
      meetingId, status: QUEUE_JOB_STATUSES.active, phase: QUEUE_JOB_PHASES.waiting_resource,
    });
    publishTranscriptionQueueState();
    const meeting = await lookupMeetingById(meetingId, { withReplacement: true });
    throwIfJobBlocked(meetingId, epoch);
    const audioFile = prepareParakeetCandidate({ meeting, jobRequest, parakeetJobState });
    await resolveSpeakerStatus({ meetingId, epoch, speakerState });

    const canRunGuided = canFindSpeakers({ speakerState });
    if (canRunGuided) {
      upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.identifying_speakers });
    } else {
      upsertQueueJob(transcriptionQueueState, { meetingId, phase: QUEUE_JOB_PHASES.transcribing });
    }
    publishTranscriptionQueueState();

    const childResult = await runWallClockComputeAction({
      timeoutMs: resolveTranscriptionTimeoutMs(canRunGuided
        ? AI_COMPUTE_TIMEOUT_MS.guidedParakeetTranscription
        : AI_COMPUTE_TIMEOUT_MS.parakeetTranscription, resolveMeetingDurationSeconds(meeting)),
      label: canRunGuided ? 'Speaker-guided transcription' : 'Transcription',
      meetingId,
      terminateProcess: terminateProcessBestEffort,
      action: async (registerProcess, options) => {
        const result = await runParakeetCompute(
          { meetingId, epoch, jobRequest, meeting, audioFile, canRunGuided, parakeetJobState, speakerState },
          registerProcess,
          options,
        );
        parakeetJobState.unreadPart = await describeUnreadPart({ meeting, audioFile, isPartAccepted: parakeetJobState.isPartAccepted, registerProcess });
        return result;
      },
    });

    throwIfJobBlocked(meetingId, epoch);
    const committed = await commitParakeetAttempt({ meetingId, epoch, jobRequest, audioFile, childResult, parakeetJobState });

    const diarizationError = await saveSpeakerOutcome({ meetingId, epoch, committed, audioFile, childResult, speakerState });
    // Sidecar persistence can outlive cancellation or deletion even though
    // the transcript commit succeeded. Recheck before publishing Ready.
    throwIfJobBlocked(meetingId, epoch);
    const doubted = await checkLanguage({ meetingId, epoch, jobRequest, meeting, audioFile, committed });
    return {
      ...childResult,
      output_file: parakeetJobState.candidatePath,
      meeting: doubted || speakerState.updatedMeeting || committed,
      diarization: speakerState.guidedDiarizationResult,
      diarizationStatus: speakerState.guidedDiarizationStatus,
      diarizationError,
    };
  }

  /** Clean up after a failed job, save why and update its row. Returns the error to throw. */
  async function settleFailedParakeetJob({ error, meetingId, jobRequest, epoch, attemptToken, parakeetJobState, speakerState }) {
    // Once the commit was sent, Python may have saved this transcript and deleted the old one,
    // even if its reply was lost. Then only a recorded failure proves that nothing was saved.
    if (!parakeetJobState.commitDispatched) {
      await removeAttemptFiles({ fs, cleanupAttemptCaptionsSidecar, candidatePath: parakeetJobState.candidatePath,
        captionsCandidatePath: parakeetJobState.captionsCandidatePath, commitDispatched: false });
    }
    const deleted = error?.code === 'TRANSCRIPTION_DELETED'
      || isTranscriptionJobDeleted(transcriptionQueueState, meetingId);
    const currentAttemptToken = inFlightAttemptTokenByMeetingId.get(meetingId);
    const superseded = Boolean(attemptToken && currentAttemptToken && currentAttemptToken !== attemptToken);
    if (transcriptionQueueState.activeMeetingId === meetingId && !superseded) {
      setActiveQueueMeeting(transcriptionQueueState, null);
    }
    // A user cancel terminates the child through the shared wall-clock job, whose
    // rejection text is quit-oriented; record it as a cancel, like the Whisper job.
    const userCancelled = !parakeetJobState.completed && !isQuitCommitted()
      && !deleted
      && (error?.code === 'TRANSCRIPTION_CANCELLED'
        || isTranscriptionJobCancelled(transcriptionQueueState, meetingId)
        || getJobEpoch(meetingId) !== epoch);
    // Deleting the recording removes only the files it refers to, so a commit that did not
    // happen must be proved for a deleted recording too, or its transcript would stay on disk.
    if (!parakeetJobState.completed && !isQuitCommitted() && (!deleted || parakeetJobState.commitDispatched)
        && error?.code !== 'TRANSCRIPTION_QUIT_SKIPPED' && typeof failTranscriptionAttempt === 'function') {
      try {
        const failed = await failTranscriptionAttempt(meetingId, jobRequest.attemptId,
          userCancelled || deleted ? USER_CANCELLED_TRANSCRIPTION_ERROR
            : sanitizeTranscriptionError(error.code === 'PARAKEET_OUT_OF_MEMORY' || error.code === TRANSCRIPT_CHANGED
              ? error.message : error.code || error.message));
        if (parakeetJobState.commitDispatched && failed?.transcriptionStatus === 'failed') {
          await removeAttemptFiles({ fs, cleanupAttemptCaptionsSidecar, candidatePath: parakeetJobState.candidatePath,
            captionsCandidatePath: parakeetJobState.captionsCandidatePath, commitDispatched: parakeetJobState.commitDispatched });
        }
      } catch (_) { /* Already saved, stale or deleted attempt, or no answer: keep the files. */ }
    }
    if (userCancelled) {
      if (!superseded) {
        clearTranscriptionJobCancelFlag(transcriptionQueueState, meetingId);
        upsertQueueJob(transcriptionQueueState, { meetingId, status: QUEUE_JOB_STATUSES.failed,
          phase: QUEUE_JOB_PHASES.cancelled });
        publishTranscriptionQueueState();
      }
      const cancelError = new Error(USER_CANCELLED_TRANSCRIPTION_ERROR);
      cancelError.code = 'TRANSCRIPTION_CANCELLED';
      return cancelError;
    }
    if (!superseded) {
      if (deleted) {
        removeQueueJob(transcriptionQueueState, meetingId, { clearCancelFlag: false });
      } else if (parakeetJobState.completed) {
        if (!isQuitCommitted()) {
          upsertQueueJob(transcriptionQueueState, { meetingId, status: QUEUE_JOB_STATUSES.ready,
            phase: QUEUE_JOB_PHASES.completed, noSpeech: false,
            speakerCount: speakerState.updatedMeeting?.ai?.diarization?.speakerCount || 0 });
        } else {
          removeQueueJob(transcriptionQueueState, meetingId);
        }
      } else if (!isQuitCommitted()) {
        upsertQueueJob(transcriptionQueueState, { meetingId, status: QUEUE_JOB_STATUSES.failed,
          phase: QUEUE_JOB_PHASES.failed });
      } else {
        removeQueueJob(transcriptionQueueState, meetingId);
      }
      publishTranscriptionQueueState();
    }
    return error;
  }

  async function runParakeetMeetingJob({
    meetingId,
    request,
    epoch = getJobEpoch(meetingId),
    attemptToken = null,
    replacementStamp = null,
    isPartAccepted = false,
  }) {
    const jobRequest = Object.freeze({ ...request });
    const parakeetJobState = {
      replacementStamp,
      isPartAccepted,
      candidatePath: null,
      avoidsStartCopy: false,
      recordedAt: '',
      captionsCandidatePath: null,
      commitDispatched: false,
      completed: false,
    };
    const speakerState = createSpeakerState();
    try {
      const result = await enqueueAiComputeAction(() => (
        runQueuedParakeetJob({ meetingId, jobRequest, epoch, parakeetJobState, speakerState })
      ));
      setActiveQueueMeeting(transcriptionQueueState, null);
      // Speakers without text, or a speaker step that failed, leave open whether somebody spoke.
      const speechInDoubt = result.diarization || result.diarizationError || speakerState.guidanceError;
      upsertQueueJob(transcriptionQueueState, { meetingId, status: QUEUE_JOB_STATUSES.ready,
        phase: QUEUE_JOB_PHASES.completed, speakerCount: result.meeting?.ai?.diarization?.speakerCount || 0,
        noSpeech: !speechInDoubt && isTranscriptWithoutSpeech(result.transcriptContent) });
      publishTranscriptionQueueState();
      return result;
    } catch (error) {
      throw await settleFailedParakeetJob({ error, meetingId, jobRequest, epoch, attemptToken, parakeetJobState, speakerState });
    }
  }

  return {
    resolveParakeetBundledSitePackages, runParakeetMeetingJob,
  };
}

module.exports = { createParakeetJob };
