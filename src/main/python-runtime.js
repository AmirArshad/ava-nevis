'use strict';

/**
 * Python runtime service for the AvaNevis main process.
 *
 * Owns the single shared `activeProcesses` tracking array plus the Python
 * executable/backend resolution and spawn helpers. The factory keeps behavior
 * identical to the previous inline definitions in `src/main.js`; only the
 * `__dirname` dependency is injected (as `dirname`) so this module stays
 * relocatable.
 */

const {
  STARTUP_ISOLATION_FLAGS,
  buildParakeetChildEnv,
  parakeetCudaLibraryDirs,
  parakeetInterpreterCacheRoot,
  resolveParakeetPythonExecutable,
} = require('./parakeet-runtime');
const { mergeCaseInsensitiveEnv } = require('../main-process/path-safety-helpers');
const { buildClearedHuggingFaceTokenEnv, withoutHuggingFaceEnv } = require('../main-process/transcription-runtime-helpers');

/**
 * Node reads and writes UTF-8. Python takes the encoding of its pipes from the system or from the user's own
 * environment, which corrupts or rejects other text. PYTHONUTF8 would also change how Python opens files and
 * decodes FFmpeg output.
 */
const PYTHON_PIPE_ENCODING = 'utf-8';

/**
 * Infer a virtualenv root from a resolved interpreter path (…/bin/python3 or
 * …/Scripts/python.exe) when pyvenv.cfg is present.
 */
function resolveVirtualEnvFromPythonExe(pythonExe, { path, fs }) {
  if (!pythonExe || typeof pythonExe !== 'string') {
    return null;
  }
  if (pythonExe === 'python' || pythonExe === 'python3' || !path.isAbsolute(pythonExe)) {
    return null;
  }
  const exeDir = path.dirname(pythonExe);
  const baseName = path.basename(exeDir).toLowerCase();
  if (baseName !== 'bin' && baseName !== 'scripts') {
    return null;
  }
  const venvRoot = path.dirname(exeDir);
  if (fs.existsSync(path.join(venvRoot, 'pyvenv.cfg'))) {
    return venvRoot;
  }
  return null;
}

/**
 * Layout for the bundled / venv Python interpreter. Windows is the special
 * case; macOS and Linux both use POSIX `bin/python3` (python-build-standalone).
 */
function resolvePythonRuntimeLayout(platform = process.platform) {
  if (platform === 'win32') {
    return {
      family: 'windows',
      venvBinDir: 'Scripts',
      pythonFileName: 'python.exe',
      systemPython: 'python',
      packagedPythonSegments: ['python', 'python.exe'],
      packagedFfmpegSegments: ['ffmpeg', 'ffmpeg.exe'],
    };
  }
  if (platform === 'darwin' || platform === 'linux') {
    return {
      family: 'posix',
      venvBinDir: 'bin',
      pythonFileName: 'python3',
      systemPython: 'python3',
      packagedPythonSegments: ['python', 'bin', 'python3'],
      packagedFfmpegSegments: ['ffmpeg', 'ffmpeg'],
    };
  }
  throw new Error(`Unsupported Python runtime platform: ${platform}`);
}

/**
 * Dev ffmpeg: an explicit AVANEVIS_FFMPEG override, otherwise the prepared
 * native binary under build/resources/ffmpeg when present, otherwise PATH
 * `ffmpeg`. Packaged builds do not use this resolver.
 */
function resolveDevFfmpegPath({
  dirname,
  path,
  fs,
  platform = process.platform,
  env = process.env,
}) {
  const override = typeof env?.AVANEVIS_FFMPEG === 'string' ? env.AVANEVIS_FFMPEG.trim() : '';
  if (override) {
    return override;
  }
  const layout = resolvePythonRuntimeLayout(platform);
  const ffmpegName = layout.packagedFfmpegSegments[layout.packagedFfmpegSegments.length - 1];
  const candidate = path.join(dirname, '..', 'build', 'resources', 'ffmpeg', ffmpegName);
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  return 'ffmpeg';
}

/**
 * Create a Python runtime bound to injected Electron/Node primitives.
 *
 * @param {object} deps
 * @param {import('electron').App} deps.app
 * @param {typeof import('child_process').spawn} deps.spawn
 * @param {typeof import('path')} deps.path
 * @param {typeof import('fs')} deps.fs
 * @param {string} deps.dirname - Value of `__dirname` from the main entrypoint.
 * @param {object} [deps.modelJobs] - From `createModelJobs`: marks children with `modelJob: true`.
 */
function createPythonRuntime({ app, spawn, path, fs, dirname, platform = process.platform, modelJobs = null }) {
  // Single source of truth for spawned Python processes. Never copy this array;
  // callers must mutate the same reference (via spawnTrackedPython or drain).
  const activeProcesses = [];

  /**
   * Determine the correct Python executable and backend path based on environment.
   * In production (packaged app), use bundled Python.
   * In development, use system Python.
   */
  function getPythonConfig() {
    const isDev = !app.isPackaged;
    const layout = resolvePythonRuntimeLayout(platform);

    if (isDev) {
      const explicitPython = process.env.AVANEVIS_PYTHON || null;
      const venvPythonCandidate = process.env.VIRTUAL_ENV
        ? path.join(process.env.VIRTUAL_ENV, layout.venvBinDir, layout.pythonFileName)
        : null;
      // Stale VIRTUAL_ENV must not win over a working repo .venv (ENOENT on every spawn).
      const venvPython = venvPythonCandidate && fs.existsSync(venvPythonCandidate)
        ? venvPythonCandidate
        : null;
      const repoVenvPython = path.join(dirname, '..', '.venv', layout.venvBinDir, layout.pythonFileName);
      const repoVenvExists = fs.existsSync(repoVenvPython);
      const systemPython = layout.systemPython;

      let pythonExe;
      let pythonSource;
      if (explicitPython) {
        pythonExe = explicitPython;
        pythonSource = 'AVANEVIS_PYTHON';
      } else if (venvPython) {
        pythonExe = venvPython;
        pythonSource = 'VIRTUAL_ENV';
      } else if (repoVenvExists) {
        pythonExe = repoVenvPython;
        pythonSource = '.venv';
      } else {
        pythonExe = systemPython;
        pythonSource = 'system';
      }

      // Only attach a virtualEnv that belongs to the chosen interpreter. Do not
      // inherit process.env.VIRTUAL_ENV when AVANEVIS_PYTHON selected a different exe.
      let virtualEnv = resolveVirtualEnvFromPythonExe(pythonExe, { path, fs });
      if (!virtualEnv) {
        if (pythonSource === 'VIRTUAL_ENV' && process.env.VIRTUAL_ENV) {
          virtualEnv = process.env.VIRTUAL_ENV;
        } else if (pythonSource === '.venv' && repoVenvExists) {
          virtualEnv = path.join(dirname, '..', '.venv');
        }
      }

      return {
        pythonExe,
        pythonSource,
        virtualEnv,
        pythonArgsPrefix: [],
        backendPath: path.join(dirname, '../backend'),
        // Honor AVANEVIS_FFMPEG, then a prepared native binary. PATH ffmpeg may
        // be a translated build the override is avoiding.
        ffmpegPath: resolveDevFfmpegPath({
          dirname,
          path,
          fs,
          platform,
          env: process.env,
        }),
      };
    } else {
      // Production mode - use bundled Python
      const resourcesPath = process.resourcesPath;
      return {
        pythonExe: path.join(resourcesPath, ...layout.packagedPythonSegments),
        pythonSource: 'packaged',
        virtualEnv: null,
        pythonArgsPrefix: [],
        backendPath: path.join(resourcesPath, 'backend'),
        ffmpegPath: path.join(resourcesPath, ...layout.packagedFfmpegSegments),
      };
    }
  }

  const pythonConfig = getPythonConfig();

  function buildPythonProcessArgs(args = []) {
    return [...(pythonConfig.pythonArgsPrefix || []), ...args];
  }

  function getCaseInsensitiveEnvValue(source, targetKey) {
    if (!source || typeof source !== 'object') {
      return undefined;
    }
    const lowerTarget = targetKey.toLowerCase();
    let matched;
    for (const [key, value] of Object.entries(source)) {
      if (key.toLowerCase() === lowerTarget) {
        matched = value;
      }
    }
    return matched;
  }

  function buildPythonEnv(extra = {}) {
    const isWindows = platform === 'win32';
    const separator = isWindows ? ';' : ':';
    const { PYTHONPATH: extraPythonPathDirect, ...restExtraDirect } = extra || {};
    let extraPythonPath = extraPythonPathDirect;
    let restExtra = restExtraDirect;
    if (isWindows && extra && typeof extra === 'object') {
      restExtra = {};
      for (const [key, value] of Object.entries(extra)) {
        if (key.toLowerCase() === 'pythonpath') {
          extraPythonPath = value;
        } else {
          restExtra[key] = value;
        }
      }
    }
    // Packaged children must not inherit a developer or attacker PYTHONPATH —
    // python-build-standalone honors it and would import pulsectl/numpy from
    // outside the bundle. Dev still concatenates ambient PYTHONPATH.
    const ambientPythonPath = app.isPackaged
      ? ''
      : (isWindows ? (getCaseInsensitiveEnvValue(process.env, 'PYTHONPATH') || '') : (process.env.PYTHONPATH || ''));
    const basePythonPath = pythonConfig.backendPath
      + (ambientPythonPath ? separator + ambientPythonPath : '');
    const finalPythonPath = extraPythonPath ? `${extraPythonPath}${separator}${basePythonPath}` : basePythonPath;

    if (isWindows) {
      const overrides = {
        ...buildClearedHuggingFaceTokenEnv(),
        ...restExtra,
        PYTHONPATH: finalPythonPath,
        PYTHONIOENCODING: PYTHON_PIPE_ENCODING,
        // Suppress ONNX's uploader/device identifier before native initialization.
        // The Python disable API can run after an initialization event was emitted.
        ORT_DISABLE_TELEMETRY: '1',
        // Pinned ORT 1.32's legacy Windows provider ignores the public opt-out.
        // This telemetry-only internal switch skips ETW registration entirely;
        // native Windows CI tests it with a collecting trace and positive control.
        ORT_RUNNING_UNIT_TESTS: '1',
        // hf-xet has a separate native TLS stack. Until its incident fix is
        // qualified, use huggingface_hub's HTTP path with bundled patched certifi.
        HF_HUB_DISABLE_XET: '1',
      };
      // Packaged children always see AVANEVIS_PACKAGED=1; callers cannot override it.
      if (app.isPackaged) {
        overrides.AVANEVIS_PACKAGED = '1';
        overrides.PYTHONNOUSERSITE = '1';
        overrides.PYTHONDONTWRITEBYTECODE = '1';
        overrides.PYTHONHOME = undefined;
        overrides.PYTHONUSERBASE = undefined;
      }
      return mergeCaseInsensitiveEnv(withoutHuggingFaceEnv(process.env), overrides);
    }

    // Caller keys set to `undefined` are explicit unsets and must not inherit
    // from process.env after the merge (Speakrs must not see ambient HF caches).
    const env = {
      ...withoutHuggingFaceEnv(process.env),
      ...buildClearedHuggingFaceTokenEnv(),
      ...restExtra,
      PYTHONPATH: finalPythonPath,
      PYTHONIOENCODING: PYTHON_PIPE_ENCODING,
    };
    for (const [key, value] of Object.entries(restExtra)) {
      if (value === undefined) {
        delete env[key];
      }
    }
    // Suppress ONNX's uploader/device identifier before native initialization.
    // The Python disable API can run after an initialization event was emitted.
    env.ORT_DISABLE_TELEMETRY = '1';
    // Pinned ORT 1.32's legacy Windows provider ignores the public opt-out.
    // This telemetry-only internal switch skips ETW registration entirely;
    // native Windows CI tests it with a collecting trace and positive control.
    env.ORT_RUNNING_UNIT_TESTS = '1';
    // hf-xet has a separate native TLS stack. Until its incident fix is
    // qualified, use huggingface_hub's HTTP path with bundled patched certifi.
    env.HF_HUB_DISABLE_XET = '1';
    // Packaged children always see AVANEVIS_PACKAGED=1; callers cannot override it.
    if (app.isPackaged) {
      env.AVANEVIS_PACKAGED = '1';
      env.PYTHONNOUSERSITE = '1';
      env.PYTHONDONTWRITEBYTECODE = '1';
      delete env.PYTHONHOME;
      delete env.PYTHONUSERBASE;
    }

    return env;
  }

  /**
   * Helper to spawn and track Python processes for cleanup.
   *
   * Dev: PYTHONPATH includes the repo backend (plus ambient PYTHONPATH).
   * Packaged: buildPythonEnv uses only bundled paths, ignores ambient
   * PYTHONPATH/HOME/USERBASE, disables user site and bytecode writes. Windows standalone
   * Python is also isolated via an authored python314._pth containing backend and stdlib.
   *
   * `modelJob: true` is for a child that runs a model. It ends with the app, or at the next start.
   * Never set it for a recorder or a library command: those finish their work without the app.
   */
  function isolatedPythonEnv(env) {
    if (platform === 'win32') {
      const forced = {
        ...buildClearedHuggingFaceTokenEnv(),
        PYTHONIOENCODING: PYTHON_PIPE_ENCODING,
        ORT_DISABLE_TELEMETRY: '1',
        ORT_RUNNING_UNIT_TESTS: '1',
        HF_HUB_DISABLE_XET: '1',
      };
      if (app.isPackaged) {
        forced.AVANEVIS_PACKAGED = '1';
        forced.PYTHONNOUSERSITE = '1';
        forced.PYTHONDONTWRITEBYTECODE = '1';
        forced.PYTHONHOME = undefined;
        forced.PYTHONUSERBASE = undefined;
      }
      return mergeCaseInsensitiveEnv(env || {}, forced);
    }
    const isolated = buildClearedHuggingFaceTokenEnv(env || {});
    isolated.PYTHONIOENCODING = PYTHON_PIPE_ENCODING;
    isolated.ORT_DISABLE_TELEMETRY = '1';
    isolated.ORT_RUNNING_UNIT_TESTS = '1';
    isolated.HF_HUB_DISABLE_XET = '1';
    if (app.isPackaged) {
      isolated.AVANEVIS_PACKAGED = '1';
      isolated.PYTHONNOUSERSITE = '1';
      isolated.PYTHONDONTWRITEBYTECODE = '1';
      delete isolated.PYTHONHOME;
      delete isolated.PYTHONUSERBASE;
    }
    return isolated;
  }

  function spawnTrackedPython(args, options = {}) {
    const usePosixProcessGroup = platform !== 'win32' && options.detached !== false;
    const isolatedPythonPath = options.isolatedPythonPath === true;
    const executable = options.pythonExe || pythonConfig.pythonExe;
    const spawnOptions = { ...options };
    delete spawnOptions.isolatedPythonPath;
    delete spawnOptions.pythonExe;
    delete spawnOptions.modelJob;
    const job = options.modelJob === true && modelJobs ? modelJobs.open() : null;
    // Merge our environment with any options.env provided by caller.
    // Packaged POSIX Python honors PYTHONPATH; buildPythonEnv strips ambient
    // import paths. Windows standalone Python also uses an authored python314._pth.
    // isolatedPythonPath keeps a caller-built PYTHONPATH exactly, so a Parakeet
    // child cannot inherit developer, Whisper, or Speakrs import roots.
    const mergedOptions = {
      ...spawnOptions,
      detached: usePosixProcessGroup,
      env: isolatedPythonPath ? isolatedPythonEnv(options.env || {}) : buildPythonEnv(options.env || {}),
    };

    const proc = spawn(executable, buildPythonProcessArgs([...(job ? job.args : []), ...args]), mergedOptions);
    job?.remember(proc);
    // A letter of several bytes can be cut between two pieces of output. The stream puts it together again,
    // also when its readers change.
    proc.stdout?.setEncoding?.('utf8');
    proc.stderr?.setEncoding?.('utf8');
    proc.avanevisProcessGroup = usePosixProcessGroup;
    activeProcesses.push(proc);

    const forget = () => {
      job?.forget();
      const index = activeProcesses.indexOf(proc);
      if (index > -1) {
        activeProcesses.splice(index, 1);
      }
    };
    // Auto-remove from tracking when process exits
    proc.on('close', forget);
    // A caller may listen too late: without any listener this event ends in an error window.
    proc.on('error', (error) => {
      console.warn('A Python process reported an error:', error?.message || error);
      // It never ran, so it may never close.
      if (!proc.pid) forget();
    });

    return proc;
  }

  function spawnParakeetPython(args, options = {}) {
    const {
      runtimeDir,
      cudaLibraryDirs,
      windowsSystemCudaDirs,
      storeMode,
      numbaCacheDir,
      cwd,
      ...spawnOptions
    } = options || {};
    const env = buildParakeetChildEnv({
      backendPath: pythonConfig.backendPath,
      runtimeDir,
      platform,
      packaged: Boolean(app.isPackaged),
      storeMode,
      cudaLibraryDirs: Array.isArray(cudaLibraryDirs)
        ? cudaLibraryDirs
        : parakeetCudaLibraryDirs(runtimeDir, fs),
      windowsSystemCudaDirs: Array.isArray(windowsSystemCudaDirs) ? windowsSystemCudaDirs : [],
      ...(numbaCacheDir ? { numbaCacheDir } : {}),
      baseEnv: process.env,
    });
    let cacheRoot = null;
    try {
      if (app && typeof app.getPath === 'function') {
        cacheRoot = parakeetInterpreterCacheRoot(app.getPath('userData'), path);
      }
    } catch (error) {
      cacheRoot = null;
    }
    const pythonExe = resolveParakeetPythonExecutable({
      pythonExe: spawnOptions.pythonExe || pythonConfig.pythonExe,
      backendPath: pythonConfig.backendPath,
      runtimeDir,
      cacheRoot,
      fsModule: fs,
      pathModule: path,
    });
    delete spawnOptions.pythonExe;
    return spawnTrackedPython([...STARTUP_ISOLATION_FLAGS, ...(args || [])], {
      ...spawnOptions,
      modelJob: true,
      pythonExe,
      cwd: cwd || pythonConfig.backendPath,
      env,
      isolatedPythonPath: true,
    });
  }

  // Return the same array reference so callers (e.g. before-quit cleanup) can
  // iterate the live tracking list. Do not copy this array.
  function getActiveProcesses() {
    return activeProcesses;
  }

  // Clear tracking (mutates the shared array in place; keeps the reference stable).
  function drainActiveProcesses() {
    activeProcesses.length = 0;
  }

  return {
    getPythonConfig,
    // Design-doc alias; actual name stays getPythonConfig.
    resolvePythonPath: getPythonConfig,
    pythonConfig,
    buildPythonProcessArgs,
    buildPythonEnv,
    buildParakeetChildEnv,
    spawnTrackedPython,
    spawnParakeetPython,
    getActiveProcesses,
    drainActiveProcesses,
  };
}

module.exports = {
  createPythonRuntime,
  resolveVirtualEnvFromPythonExe,
  resolvePythonRuntimeLayout,
  resolveDevFfmpegPath,
};
