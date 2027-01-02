'use strict';

// Chat model eligibility and the resident llama-server: start, stop, unload and shutdown.

const crypto = require('crypto');
const {
  buildClearedHuggingFaceTokenEnv,
  buildHuggingFaceOfflineEnv,
  splitBufferedLines,
} = require('../../main-process-helpers');
const {
  SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE,
  sanitizeSummaryErrorDetails,
  extractSummaryRuntimeBuild,
  isSummaryRuntimeRepairRequired,
} = require('../../main-process/ai-progress-helpers');
const { withoutHuggingFaceEnv } = require('../../main-process/transcription-runtime-helpers');
const { signalProcessTree } = require('../../main-process/quit-lifecycle-helpers');
const { getSummaryRuntimeCudaMajor } = require('../../ai-addon-state');
const { getSummaryKvCacheType } = require('../../ai-addon/summary-kv-cache');
const { mergeCaseInsensitiveEnv } = require('../../main-process/path-safety-helpers');
const { redactSensitiveText } = require('../../ai-progress-sanitizer');
const { createLeftoverServer } = require('./leftover-server');
const { createQaCancelError, waitAbortableMs, awaitAbortable } = require('./llama-server-binary');

function createLlamaServerLifecycle(context) {
  const {
    qaState, emitModelState, clearIdleTimer, app, path, fs, platform, arch, distributionMode, resourcesPath,
    baseEnv, getAiAddonRuntimeOptions, checkAiAddonSetupStatus, getSummaryArtifactForPlatform,
    getSummaryRuntimeArtifactForPlatform, getModelById, getRetiredSummaryModelById, buildSummaryRuntimeEnv,
    getSystemCudaDllDirs, verifyLlamaCudaMaps, spawnServerProcess, allocateLoopbackPort, probeServerHealth,
    serverStartupTimeoutMs, serverStopTimeoutMs, terminateProcessBestEffort, ensureSummaryProcessExited,
    getOutstandingSummaryProcess, hasActiveSummaryGeneration, hasInFlightAiAddonSetup, isQuitCommitted,
  } = context;
  const leftoverServer = createLeftoverServer({
    fs, platform, getRecordPath: () => path.join(app.getPath('userData'), 'llama-server-process.json'),
  });

  async function resolveEligibility({
    verifyChecksums = false,
    verifyChecksumsIfChanged = true,
    summaryModelId = null,
    deviceMemory,
    cudaStatus,
    summaryCudaStatus,
    checkFit = false,
    fallbackToUsableLibraryModel = false,
  } = {}) {
    const status = await checkAiAddonSetupStatus(
      getAiAddonRuntimeOptions({
        verifySelectedSummaryOnly: true, reuseSpeakrsCliHashes: true,
        verifyChecksums,
        verifyChecksumsIfChanged,
        ...(summaryModelId ? { summaryModelId } : {}),
        ...(deviceMemory !== undefined ? { deviceMemory } : {}),
        ...(cudaStatus !== undefined ? { cudaStatus } : {}),
        ...(summaryCudaStatus !== undefined ? { summaryCudaStatus } : {}),
      }),
    );
    const evaluateStatus = (targetStatus) => {
      const summaryStatus = targetStatus && targetStatus.features && targetStatus.features.summary;
      if (!summaryStatus) {
        return {
          eligible: false,
          reason: 'Chat uses the Summaries & Chat add-on, which is not set up.',
          setupTarget: 'ai-addons',
          modelId: null,
          modelName: null,
          artifactId: null,
          modelInstalled: false,
        };
      }

      const modelId = summaryStatus.modelId || null;
      const libraryItem = modelId
        ? targetStatus.summaryLibrary?.models?.find((item) => item.modelId === modelId)
        : null;
      const modelInstalled = Boolean(
        (summaryStatus.cache?.installed || summaryStatus.cache?.valid || libraryItem?.installed)
        && !libraryItem?.removalPending,
      );
      const modelFit = summaryStatus.fit || libraryItem?.fit;
      if (checkFit && modelFit?.blocked === true) {
        return { eligible: false, reason: modelFit.reason || 'This model cannot run safely on this computer.', setupTarget: 'ai-addons', modelId, modelInstalled };
      }
      const modelMeta = modelId ? (getModelById('summary', modelId) || getRetiredSummaryModelById(modelId)) : null;
      const modelName = (modelMeta && (modelMeta.label || modelMeta.name)) || modelId || null;
      const artifact = modelId ? getSummaryArtifactForPlatform(modelId, platform, arch) : null;
      const runtimeArtifact = summaryStatus.runtimeCache?.runtimeArtifact || getSummaryRuntimeArtifactForPlatform(platform, arch, undefined, modelId);
      const runtimeDir = summaryStatus.runtimeCache?.runtimeDir || null;
      const repairBlockedResult = () => {
        const runtimeBuild = extractSummaryRuntimeBuild(runtimeArtifact);
        const errorDetails = sanitizeSummaryErrorDetails({
          ...(modelId ? { modelId } : {}),
          ...(runtimeBuild ? { runtimeBuild } : {}),
        });
        return {
          eligible: false,
          reason: SUMMARY_RUNTIME_REPAIR_REQUIRED_MESSAGE,
          errorCode: 'SUMMARY_RUNTIME_REPAIR_REQUIRED',
          ...(errorDetails ? { errorDetails } : {}),
          setupTarget: 'ai-addons',
          modelId,
          modelName,
          artifactId: artifact ? (artifact.artifactId || artifact.id) : null,
          modelInstalled,
        };
      };

      if (platform === 'linux') {
        if (isSummaryRuntimeRepairRequired(summaryStatus, libraryItem)) {
          return repairBlockedResult();
        }
        // CUDA 13 installs need nothing from the managed CUDA 12 tree; a legacy
        // CUDA 12 install (before H-6) still does until Repair.
        const legacyCuda12Runtime = getSummaryRuntimeCudaMajor(runtimeArtifact) === 12;
        const managedRuntimePath = path.join(app.getPath('userData'), 'ai-addons', 'cuda', 'python');
        if (legacyCuda12Runtime && !fs.existsSync(managedRuntimePath)) {
          return {
            eligible: false,
            reason: 'This Chat model uses the older CUDA 12 runtime, which needs the CUDA 12 runtime in GPU Acceleration. Run Repair in Settings to move it to CUDA 13.',
            setupTarget: 'ai-addons',
            modelId,
            modelName,
            artifactId: artifact ? (artifact.artifactId || artifact.id) : null,
            modelInstalled,
          };
        }
        const cacheReady = summaryStatus.cache?.valid === true && summaryStatus.runtimeCache?.valid === true;
        if (!cacheReady || !artifact || !runtimeArtifact) {
          return {
            eligible: false,
            reason: 'Install or repair the Summaries & Chat add-on in Settings before using Chat.',
            setupTarget: 'ai-addons',
            modelId,
            modelName,
            artifactId: artifact ? (artifact.artifactId || artifact.id) : null,
            modelInstalled,
          };
        }
        return {
          eligible: true,
          reason: null,
          setupTarget: null,
          modelId,
          modelName,
          artifactId: artifact.artifactId || artifact.id,
          artifact,
          runtimeArtifact,
          runtimeDir,
          modelInstalled,
        };
      }

      if (summaryStatus.status === 'unsupported' || summaryStatus.availability?.supported === false) {
        return {
          eligible: false,
          reason: (summaryStatus.availability && summaryStatus.availability.reason)
            || summaryStatus.error
            || 'Chat is not supported on this platform.',
          setupTarget: 'ai-addons',
          modelId,
          modelName,
          artifactId: artifact ? (artifact.artifactId || artifact.id) : null,
          modelInstalled,
        };
      }

      if (isSummaryRuntimeRepairRequired(summaryStatus, libraryItem)) {
        return repairBlockedResult();
      }

      if (summaryStatus.status !== 'ready' || !summaryStatus.setupComplete || !artifact) {
        return {
          eligible: false,
          reason: 'Enable the Summaries & Chat add-on in Settings to use Chat.',
          setupTarget: 'ai-addons',
          modelId,
          modelName,
          artifactId: artifact ? (artifact.artifactId || artifact.id) : null,
          modelInstalled,
        };
      }

      return {
        eligible: true,
        reason: null,
        setupTarget: null,
        modelId,
        modelName,
        artifactId: artifact.artifactId || artifact.id,
        artifact,
        runtimeArtifact,
        runtimeDir,
        modelInstalled,
      };
    };

    const primary = evaluateStatus(status);
    if (!primary.eligible && !summaryModelId && fallbackToUsableLibraryModel) {
      const candidates = (status?.summaryLibrary?.models || []).filter(
        (item) => item.installed && item.setupComplete && item.status === 'ready' && item.fit?.blocked !== true
          && !(item.runtimeOutdated === true && item.retired !== true && item.repairAvailable !== false),
      );
      for (const candidate of candidates) {
        const candidateStatus = await checkAiAddonSetupStatus(
          getAiAddonRuntimeOptions({
            verifySelectedSummaryOnly: true, reuseSpeakrsCliHashes: true,
            verifyChecksums,
            verifyChecksumsIfChanged,
            summaryModelId: candidate.modelId,
            ...(deviceMemory !== undefined ? { deviceMemory } : {}),
            ...(cudaStatus !== undefined ? { cudaStatus } : {}),
            ...(summaryCudaStatus !== undefined ? { summaryCudaStatus } : {}),
          }),
        );
        const evaluated = evaluateStatus(candidateStatus);
        if (evaluated.eligible) {
          return evaluated;
        }
      }
    }
    return primary;
  }

  async function resolveRetiredReplacementEligibility(requestedModelId, options = {}, { allowMigration = true } = {}) {
    const primary = await resolveEligibility({ ...options, summaryModelId: requestedModelId });
    const retired = requestedModelId ? getRetiredSummaryModelById(requestedModelId) : null;
    if (!allowMigration || primary.eligible || primary.modelInstalled || !retired?.replacedByModelId) {
      return { eligibility: primary, migratedFromModelId: null };
    }
    const replacement = await resolveEligibility({ ...options, summaryModelId: retired.replacedByModelId });
    if (replacement.eligible) {
      return { eligibility: replacement, migratedFromModelId: requestedModelId };
    }
    return { eligibility: primary, migratedFromModelId: null };
  }

  function sanitizeEligibilityResponse(full) {
    return {
      eligible: Boolean(full.eligible),
      reason: full.reason || null,
      setupTarget: full.setupTarget || null,
      modelId: full.modelId || null,
      modelName: full.modelName || null,
      artifactId: full.artifactId || null,
      ...(full.errorCode ? { errorCode: full.errorCode } : {}),
      ...(full.errorDetails ? { errorDetails: full.errorDetails } : {}),
    };
  }

  function cancelActiveQuestion(reason = 'Response generation was stopped.') {
    if (!qaState.activeQaRequest) {
      return { canceled: false };
    }
    const req = qaState.activeQaRequest;
    if (!req.controller.signal.aborted) {
      req.controller.abort(createQaCancelError(reason));
    }
    if (req.process) {
      void Promise.resolve(terminateProcessBestEffort(req.process)).catch(() => {});
    }
    return { canceled: true, threadId: req.threadId || null };
  }

  async function stopServer(server) {
    void Promise.resolve().then(() => terminateProcessBestEffort(server.proc)).catch(() => {});
    let timer;
    try {
      await Promise.race([
        server.exitPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Local Q&A model server did not stop; please retry.')), serverStopTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function reportUnloaded(reason) {
    emitModelState({ status: 'unloaded', modelId: null, modelName: null, backend: null, loadedAt: null, reason });
  }

  async function confirmSummaryProcessExit() {
    const modelId = qaState.modelState.modelId;
    try {
      await ensureSummaryProcessExited();
    } catch (error) {
      emitModelState({ status: 'release_error', modelId: qaState.modelState.modelId || modelId, reason: 'exit_unconfirmed' });
      throw error;
    }
  }

  async function unloadModel(reason = 'manual', { cancelActive = true } = {}) {
    if (qaState.activeUnloadPromise) {
      return qaState.activeUnloadPromise;
    }

    const isSoftUnload = reason === 'manual' || reason === 'idle_timeout';
    const currentServer = qaState.residentServer;
    // Check active summary borrow BEFORE cancelling queued Chat or claiming
    // unloaded: record a deferred unload so the server unloads immediately once
    // the final borrower releases, without falsely reporting unloaded:true (M2).
    if (currentServer && qaState.summaryBorrowCount > 0 && isSoftUnload) {
      if (qaState.deferredUnloadReason !== 'manual') {
        qaState.deferredUnloadReason = reason;
      }
      return {
        unloaded: false,
        alreadyUnloaded: false,
        deferred: true,
        busy: true,
        reason: 'summary_active',
      };
    }
    if (!currentServer && isSoftUnload) {
      const outstanding = getOutstandingSummaryProcess();
      if (outstanding && (hasActiveSummaryGeneration(outstanding) || hasInFlightAiAddonSetup())) {
        return {
          unloaded: false,
          alreadyUnloaded: false,
          deferred: false,
          busy: true,
          reason: 'summary_active',
        };
      }
    }

    qaState.deferredUnloadReason = null;
    const lastModelId = qaState.modelState.modelId;
    qaState.activeUnloadPromise = (async () => {
      clearIdleTimer();
      if (cancelActive) {
        cancelActiveQuestion('Response generation stopped because the local model is unloading.');
      }

      const server = qaState.residentServer;
      if (server && qaState.summaryBorrowCount > 0 && isSoftUnload) {
        if (qaState.deferredUnloadReason !== 'manual') {
          qaState.deferredUnloadReason = reason;
        }
        return {
          unloaded: false,
          alreadyUnloaded: false,
          deferred: true,
          busy: true,
          reason: 'summary_active',
        };
      }
      if (!server) {
        const outstanding = getOutstandingSummaryProcess();
        if (outstanding && (hasActiveSummaryGeneration(outstanding) || hasInFlightAiAddonSetup())) {
          return { unloaded: true, alreadyUnloaded: true };
        }
        if (outstanding) await terminateProcessBestEffort(outstanding);
        await ensureSummaryProcessExited();
        if (qaState.modelState.status !== 'unloaded') reportUnloaded(reason);
        return { unloaded: true, alreadyUnloaded: !outstanding };
      }

      emitModelState({ status: 'unloading', reason });
      server.unloading = true;
      server.token = null;

      await stopServer(server);
      await ensureSummaryProcessExited();
      reportUnloaded(reason);

      return { unloaded: true, alreadyUnloaded: false };
    })().catch((error) => {
      emitModelState({ status: 'release_error', modelId: qaState.modelState.modelId || lastModelId, reason: 'exit_unconfirmed' });
      throw error;
    }).finally(() => {
      qaState.activeUnloadPromise = null;
    });

    return qaState.activeUnloadPromise;
  }

  async function ensureUnloadedForCompetingWork(reason = 'competing_gpu_work') {
    if (!qaState.residentServer && qaState.modelState.status === 'unloaded') {
      return { unloaded: true, alreadyUnloaded: true };
    }
    return unloadModel(reason);
  }

  async function abortActiveAndUnloadForQuit() {
    cancelActiveQuestion('Local Q&A cancelled because the app is quitting.');
    return unloadModel('app_quit');
  }

  function forceKillOnShutdown() {
    clearIdleTimer();
    if (qaState.activeQaRequest) {
      try {
        qaState.activeQaRequest.controller.abort(createQaCancelError('App is quitting.'));
      } catch (_error) {
        // Ignore abort error during shutdown.
      }
      if (qaState.activeQaRequest.process) {
        try {
          signalProcessTree(qaState.activeQaRequest.process, 'SIGKILL');
        } catch (_error) {
          // Best-effort force kill.
        }
      }
    }
    if (qaState.residentServer && qaState.residentServer.proc) {
      try {
        signalProcessTree(qaState.residentServer.proc, 'SIGKILL');
      } catch (_error) {
        try {
          qaState.residentServer.proc.kill('SIGKILL');
        } catch (_innerErr) {
          // Best-effort force kill.
        }
      }
      qaState.residentServer.token = null;
    }
  }

  async function buildRuntimeSpawnEnv({ userDataDir, artifact, runtimeArtifact, runtimeDir, serverToken = null }) {
    let runtimeEnv = {};
    if (platform === 'linux' || platform === 'win32') {
      runtimeEnv = buildSummaryRuntimeEnv({
        userDataDir,
        artifact,
        runtimeArtifact,
        runtimeDir,
        platform,
        arch,
        distributionMode,
        windowsSystemCudaDirs: typeof getSystemCudaDllDirs === 'function'
          ? await getSystemCudaDllDirs('llamaCpp')
          : [],
        baseEnv,
        resourcesPath,
      });
    }
    const overrides = {
      ...buildHuggingFaceOfflineEnv(),
      ...runtimeEnv,
      ...(serverToken ? { LLAMA_API_KEY: serverToken } : {}),
    };
    const ofTheUser = withoutHuggingFaceEnv(baseEnv);
    const combined = platform === 'win32'
      ? mergeCaseInsensitiveEnv(ofTheUser, overrides)
      : { ...ofTheUser, ...overrides };
    return buildClearedHuggingFaceTokenEnv(combined);
  }

  function createSetupInProgressError() {
    return new Error('Local AI setup is in progress; please retry.');
  }

  function assertServerCanStart(cancelSignal) {
    if (cancelSignal?.aborted || isQuitCommitted()) throw cancelSignal?.reason || createQaCancelError();
    // Not a cancellation: the user never stopped this request.
    if (hasInFlightAiAddonSetup()) throw createSetupInProgressError();
  }

  async function ensureServerRunning({
    modelId,
    modelName,
    modelPath,
    runtimeDir,
    artifact,
    runtimeArtifact,
    binaryInfo,
    cancelSignal,
    checkLiveAdmission,
  }) {
    if (
      qaState.residentServer
      && qaState.residentServer.modelId === modelId
      && qaState.residentServer.artifactIdentity === JSON.stringify([artifact, runtimeArtifact])
      && qaState.residentServer.modelPath === modelPath
      && qaState.residentServer.runtimeDir === runtimeDir
      && !qaState.residentServer.exited
      && !qaState.residentServer.unloading
    ) {
      return qaState.residentServer;
    }

    if (qaState.residentServer) {
      await unloadModel('model_changed', { cancelActive: false });
    }

    if (cancelSignal && cancelSignal.aborted) {
      throw cancelSignal.reason instanceof Error ? cancelSignal.reason : createQaCancelError();
    }

    // It may still hold the memory this model needs.
    await awaitAbortable(leftoverServer.endLeftover(), cancelSignal);
    await confirmSummaryProcessExit();
    await checkLiveAdmission();
    if (cancelSignal?.aborted || isQuitCommitted()) throw cancelSignal?.reason || createQaCancelError();
    const userDataDir = app.getPath('userData');
    const token = crypto.randomBytes(32).toString('hex');
    const port = await awaitAbortable(allocateLoopbackPort(), cancelSignal);
    assertServerCanStart(cancelSignal);
    const runtimeId = String(runtimeArtifact?.id || '');
    const llamaBuildMatch = /^llama-cpp-b(\d+)-/.exec(runtimeId);
    const supportsModernServerFlags = Boolean(
      runtimeArtifact?.bundledRuntime
      || (llamaBuildMatch && Number(llamaBuildMatch[1]) >= 13023),
    );
    const kvCacheType = getSummaryKvCacheType({ artifact, runtimeArtifact, distributionMode });
    const args = [
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--model',
      modelPath,
      '--ctx-size',
      String(artifact.inference?.contextTokens || 32768),
      '--n-gpu-layers',
      artifact.inference?.singleTurnOnly ? '999' : '-1',
      '--parallel',
      '1',
      '--no-webui',
      ...(supportsModernServerFlags ? ['--no-warmup', '--flash-attn', 'auto', '--cache-ram', '1024'] : []),
      ...(kvCacheType ? ['--cache-type-k', kvCacheType, '--cache-type-v', kvCacheType] : []),
      '--reasoning',
      artifact.inference?.disableThinking === false ? 'auto' : 'off',
    ];
    if (typeof artifact.inference?.reasoningEffort === 'string' && ['none', 'minimal', 'low', 'medium', 'high'].includes(artifact.inference.reasoningEffort)) {
      args.push('--reasoning-effort', artifact.inference.reasoningEffort);
    }
    if (Number.isInteger(artifact.inference?.reasoningBudget)) {
      args.push('--reasoning-budget', String(artifact.inference.reasoningBudget));
    }
    if (typeof artifact.inference?.lazyMode === 'string' && ['auto', 'on', 'off'].includes(artifact.inference.lazyMode)) {
      args.push('--lazy-mode', artifact.inference.lazyMode);
    }
    if (artifact.inference?.singleTurnOnly) args.push('--fit', 'off');
    const spawnEnv = await buildRuntimeSpawnEnv({
      userDataDir,
      artifact,
      runtimeArtifact,
      runtimeDir,
      serverToken: token,
    });
    assertServerCanStart(cancelSignal);

    emitModelState({
      status: 'loading',
      modelId,
      modelName,
      backend: 'llama-server',
      loadedAt: null,
      reason: 'lazy_start',
    });

    const spawnedFromMs = Date.now();
    let proc;
    try {
      proc = spawnServerProcess(binaryInfo.executablePath, args, {
        cwd: binaryInfo.workingDir,
        env: spawnEnv,
      });
    } catch (error) {
      reportUnloaded('spawn_failed');
      throw error;
    }
    leftoverServer.remember(proc, binaryInfo.executablePath, spawnedFromMs);

    let exited = false;
    let exitCode = null;
    const recentStderr = [];
    if (proc.stderr && typeof proc.stderr.on === 'function') {
      let buf = '';
      proc.stderr.on('data', (chunk) => {
        const split = splitBufferedLines(String(chunk), buf);
        buf = split.remainder;
        for (const line of split.lines) {
          const safe = redactSensitiveText(line).replaceAll(token, '<redacted>').trim();
          if (safe) {
            recentStderr.push(safe);
            if (recentStderr.length > 25) {
              recentStderr.shift();
            }
          }
        }
      });
    }
    if (proc.stdout && typeof proc.stdout.on === 'function') {
      proc.stdout.on('data', () => {});
    }

    let resolveExit;
    const exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });

    const serverEntry = {
      proc,
      port,
      url: `http://127.0.0.1:${port}`,
      token,
      modelId,
      modelName,
      modelPath,
      runtimeDir,
      artifactIdentity: JSON.stringify([artifact, runtimeArtifact]),
      exited: false,
      unloading: false,
      exitPromise,
    };

    qaState.deferredUnloadReason = null;
    qaState.residentServer = serverEntry;
    proc.on('error', (err) => {
      exited = true;
      serverEntry.exited = true;
      serverEntry.token = null;
      if (qaState.residentServer === serverEntry) {
        qaState.residentServer = null;
        qaState.deferredUnloadReason = null;
        clearIdleTimer();
        if (!serverEntry.unloading) reportUnloaded(`server_error:${err?.message || 'spawn_failed'}`);
      }
      resolveExit();
    });

    proc.on('close', (code) => {
      leftoverServer.forget();
      exited = true;
      exitCode = code;
      serverEntry.exited = true;
      serverEntry.token = null;
      if (qaState.residentServer === serverEntry) {
        qaState.residentServer = null;
        qaState.deferredUnloadReason = null;
        clearIdleTimer();
        if (!serverEntry.unloading) reportUnloaded(`process_exited_${code}`);
      }
      resolveExit();
    });

    try {
      const deadline = Date.now() + serverStartupTimeoutMs;
      while (Date.now() < deadline) {
        if (cancelSignal && cancelSignal.aborted) {
          throw cancelSignal.reason instanceof Error ? cancelSignal.reason : createQaCancelError();
        }
        if (exited) {
          const detail = recentStderr.slice(-3).join(' | ');
          throw new Error(
            detail
              ? `Local Q&A model server exited before becoming ready (code ${exitCode}): ${detail}`
              : `Local Q&A model server exited before becoming ready (code ${exitCode}).`,
          );
        }
        const healthy = await awaitAbortable(probeServerHealth({ port, token }), cancelSignal);
        if (cancelSignal?.aborted || serverEntry.unloading || isQuitCommitted()) throw cancelSignal?.reason || createQaCancelError();
        if (exited || qaState.residentServer !== serverEntry) throw new Error('Local Q&A model server exited during startup.');
        if (healthy) {
          if (platform === 'linux' && getSummaryRuntimeCudaMajor(runtimeArtifact) === 13) {
            // One CUDA source (H-6): the loaded server must map the CUDA 13
            // runtime, and only from its own pinned runtime tree.
            await verifyLlamaCudaMaps({
              pid: proc.pid,
              allowedRoot: spawnEnv.AVANEVIS_LLAMA_CUDA_LIBRARY_ROOT,
              expectedMajor: 13,
            });
          }
          emitModelState({
            status: 'loaded',
            modelId,
            modelName,
            backend: 'llama-server',
            loadedAt: new Date().toISOString(),
            reason: 'ready',
          });
          return serverEntry;
        }
        await waitAbortableMs(120, cancelSignal);
      }
      throw new Error('Timed out waiting for local Q&A model server to finish loading.');
    } catch (error) {
      try {
        await unloadModel('startup_aborted', { cancelActive: false });
      } catch (_stopError) {
        // Keep ownership until the child actually exits; later unloads can retry.
      }
      throw error;
    }
  }

  return {
    resolveEligibility, resolveRetiredReplacementEligibility, sanitizeEligibilityResponse,
    cancelActiveQuestion, reportUnloaded, confirmSummaryProcessExit, unloadModel,
    ensureUnloadedForCompetingWork, abortActiveAndUnloadForQuit, forceKillOnShutdown, buildRuntimeSpawnEnv,
    createSetupInProgressError, ensureServerRunning, endLeftoverServer: leftoverServer.endLeftover,
  };
}

module.exports = { createLlamaServerLifecycle };
