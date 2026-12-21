'use strict';

// Store-mode checks, and the arguments and environment of Python and speaker identification children.

const { buildClearedHuggingFaceTokenEnv } = require('../../main-process-helpers');
const { normalizeDistributionCapabilities } = require('../distribution-mode');
const { SPEAKRS_DIARIZATION_MODEL_ID } = require('../../ai-addon-state');
const {
  buildSpeakrsSpawnEnv,
  getPackagedSpeakrsCliPreflightError,
  resolveSpawnDiarizationEngine,
  assertSpeakrsOnlyEngine,
} = require('../../ai-addon/manifest-store');

function createSpawnArgs(context) {
  const {
    app, path, fs, pythonConfig, getBackendModuleArgs, buildCudaRuntimeEnv, spawnParakeetPython,
    resolveSpeakrsCliPath, resourcesPath, distributionMode, getSystemCudaDllDirs,
  } = context;

  function isStoreDistributionMode() {
    return !normalizeDistributionCapabilities(distributionMode).allowsRuntimeCodeDownload;
  }

  function getParakeetNumbaCacheDir() {
    // Always keep Numba JIT caches under userData so bundled base runtimes in
    // direct builds and Store builds never write inside read-only/signed resourcesPath.
    return path.join(app.getPath('userData'), 'ai-addons', 'cache', 'parakeet-numba');
  }

  function requiresStoreParakeetCuda(device) {
    return device === 'cuda' && process.platform === 'win32' && isStoreDistributionMode();
  }

  async function getParakeetSystemCudaDirs(device) {
    return requiresStoreParakeetCuda(device) && typeof getSystemCudaDllDirs === 'function'
      ? getSystemCudaDllDirs('parakeetGpu')
      : [];
  }

  function spawnParakeetWithStoreCache(args, options, windowsSystemCudaDirs) {
    const storeMode = isStoreDistributionMode();
    const numbaCacheDir = getParakeetNumbaCacheDir();
    return spawnParakeetPython(args, {
      ...options,
      ...(storeMode ? { storeMode: true } : {}),
      ...(numbaCacheDir ? { numbaCacheDir } : {}),
      ...(windowsSystemCudaDirs.length > 0 ? { windowsSystemCudaDirs } : {}),
    });
  }

  function buildScopedCudaRuntimeEnv(extra = {}) {
    return buildCudaRuntimeEnv({
      AVANEVIS_LINUX_CUDA_REQUIRED: undefined,
      ...extra,
    });
  }

  function buildManagedModuleShim() {
    return 'import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = [sys.argv[2]] + sys.argv[3:]; runpy.run_module(sys.argv[0], run_name="__main__", alter_sys=False)';
  }

  function buildManagedPythonModuleArgs(moduleName, extraArgs = [], managedSitePackagesPath = null) {
    if (!managedSitePackagesPath) {
      return getBackendModuleArgs(moduleName, extraArgs);
    }

    return [
      '-c',
      buildManagedModuleShim(),
      managedSitePackagesPath,
      moduleName,
      ...extraArgs,
    ];
  }

  function appendDiarizationEngineArg(args, engine) {
    const resolvedEngine = resolveSpawnDiarizationEngine(engine);
    if (resolvedEngine) {
      args.push('--engine', resolvedEngine);
    }
    return resolvedEngine;
  }

  function throwIfPackagedSpeakrsCliMissing(engine) {
    const preflightError = getPackagedSpeakrsCliPreflightError({
      engine,
      env: process.env,
      platform: process.platform,
      resourcesPath,
      fsModule: fs,
    });
    if (preflightError) {
      throw preflightError;
    }
  }

  function buildDiarizationChildEnv({
    engine = 'speakrs',
    requiredDevice,
  } = {}) {
    const resolvedEngine = resolveSpawnDiarizationEngine(engine);
    assertSpeakrsOnlyEngine(resolvedEngine);
    const preflightError = getPackagedSpeakrsCliPreflightError({
      engine: resolvedEngine,
      env: process.env,
      platform: process.platform,
      resourcesPath,
      fsModule: fs,
    });
    if (preflightError) {
      throw preflightError;
    }
    const clearedTokens = buildClearedHuggingFaceTokenEnv();
    // Linux Speakrs is driver-only (H-7); buildSpeakrsSpawnEnv clears
    // LD_LIBRARY_PATH so no managed CUDA 12 directory reaches the child.
    const baseEnv = buildScopedCudaRuntimeEnv();
    return {
      ...buildSpeakrsSpawnEnv({
        userDataDir: app.getPath('userData'),
        requiredDevice,
        extra: baseEnv,
        cliPath: typeof resolveSpeakrsCliPath === 'function' ? resolveSpeakrsCliPath() : null,
      }),
      ...clearedTokens,
    };
  }

  function buildManagedDiarizationArgs({ audioPath, segmentsJsonPath, outputPath, modelRef, requiredDevice, engine = 'speakrs' }) {
    const args = [
      '--audio', audioPath,
      '--segments-json', segmentsJsonPath,
      '--output-json', outputPath,
      '--model-ref', modelRef || SPEAKRS_DIARIZATION_MODEL_ID,
      '--ffmpeg', pythonConfig.ffmpegPath,
    ];

    if (requiredDevice) {
      args.push('--require-device', requiredDevice);
    }

    appendDiarizationEngineArg(args, engine);
    return buildManagedPythonModuleArgs('diarization.diarization_pipeline', args);
  }

  // Speakrs stage for Parakeet speaker-guided transcription. The guided module
  // runs only in --diarization-only mode since Whisper left in H-3.
  function buildManagedDiarizationGuidedTranscriptionArgs({
    audioPath,
    modelRef,
    requiredDevice,
    engine = 'speakrs',
    preparedAudioDir = null,
  }) {
    const args = [
      '--audio', audioPath,
      '--model-ref', modelRef || SPEAKRS_DIARIZATION_MODEL_ID,
      '--ffmpeg', pythonConfig.ffmpegPath,
      '--diarization-only',
    ];

    if (requiredDevice) {
      args.push('--require-device', requiredDevice);
    }
    if (preparedAudioDir) {
      args.push('--prepared-audio-dir', preparedAudioDir);
    }

    appendDiarizationEngineArg(args, engine);
    return buildManagedPythonModuleArgs('diarization.guided_transcription', args);
  }

  return {
    isStoreDistributionMode, requiresStoreParakeetCuda, getParakeetSystemCudaDirs,
    spawnParakeetWithStoreCache, buildManagedModuleShim, buildManagedPythonModuleArgs,
    throwIfPackagedSpeakrsCliMissing, buildDiarizationChildEnv, buildManagedDiarizationArgs,
    buildManagedDiarizationGuidedTranscriptionArgs,
  };
}

module.exports = { createSpawnArgs };
