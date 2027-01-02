'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  ADAPTERS,
} = require('./transcription-engine-catalog');
const {
  getCaseInsensitiveEnvValue,
  isPathInsideDirectory,
  mergeCaseInsensitiveEnv,
} = require('../main-process/path-safety-helpers');
const {
  BUNDLED_BASE_RUNTIME_SEGMENTS,
  expectedRuntimeFiles,
  fail,
  getBundledBaseParakeetRuntimeDir,
  getBundledParakeetRuntimeDir,
  hashFileSha256,
  isLibraryName,
  verifyBundledParakeetRuntimeDir,
  verifyRuntimeHashes,
  verifyRuntimeTree,
} = require('../../build/shared/parakeet-runtime-files');
const { withoutHuggingFaceEnv } = require('../main-process/transcription-runtime-helpers');
const { signalProcessTree, signalOwnedProcessGroup } = require('../main-process/quit-lifecycle-helpers');
const {
  SPAWN_JSON_RESULT_BUFFER_MAX_CHARS,
  SPAWN_LOG_BUFFER_MAX_CHARS,
  appendCappedSpawnLogBuffer,
  appendSpawnJsonResultBuffer,
} = require('../main-process/recorder-output-helpers');

const DEFAULT_CHILD_CANCEL_GRACE_MS = 1500;
// -S skips site import for a normal interpreter, and -P omits the process cwd.
// Neither flag wins when a ._pth file contains "import site": CPython applies
// that line while building the path and command-line options cannot override it.
// The Windows embeddable DLL is searched before the executable, so the app's
// shared python314._pth still starts sitecustomize. Parakeet then uses a private
// interpreter directory whose own ._pth files do not contain that line.
const STARTUP_ISOLATION_FLAGS = ['-S', '-P'];

// Classify the complete captured diagnostic before the display sanitizer truncates
// startup warnings. ORT allocation errors do not always say "out of memory".
function buildParakeetProcessError(stderr, sanitizeError) {
  const diagnostic = String(stderr || '');
  const reportedCode = diagnostic.match(/\b(PARAKEET_[A-Z0-9_]+)\b/);
  const invalidOutput = /\bInvalidParakeetOutput\b/.test(diagnostic);
  const memoryFailure = /out of memory|failed to allocate memory|cannot allocate memory|std::bad_alloc|\bMemoryError\b/i.test(diagnostic);
  const code = reportedCode ? reportedCode[1]
    : (memoryFailure ? 'PARAKEET_OUT_OF_MEMORY'
      : (invalidOutput ? 'PARAKEET_INVALID_OUTPUT' : 'PARAKEET_RUNTIME_INVALID'));
  const message = code === 'PARAKEET_OUT_OF_MEMORY'
    ? 'Parakeet ran out of memory. Close other applications and retry. Your recording and previous transcript are preserved.'
    : sanitizeError(diagnostic) || 'Parakeet failed.';
  const error = new Error(message);
  error.code = code;
  return error;
}

function buildParakeetChildEnv({
  backendPath,
  runtimeDir,
  platform = process.platform,
  packaged = false,
  cudaLibraryDirs = [],
  windowsSystemCudaDirs = [],
  storeMode = false,
  baseEnv = process.env,
  numbaCacheDir = null,
} = {}) {
  const separator = platform === 'win32' ? ';' : ':';
  const pythonPath = [runtimeDir, backendPath].filter(Boolean).join(separator);
  const commonOverrides = {
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONPATH: pythonPath,
    HF_TOKEN: '',
    HUGGINGFACE_HUB_TOKEN: '',
    HUGGING_FACE_HUB_TOKEN: '',
    HF_TOKEN_PATH: os.devNull,
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
    ORT_DISABLE_TELEMETRY: '1',
    ORT_RUNNING_UNIT_TESTS: '1',
    // Librosa uses Numba's on-disk JIT cache. Keep it beside the immutable
    // pinned runtime so inference never makes the install fail its tree check.
    NUMBA_CACHE_DIR: numbaCacheDir || (runtimeDir ? `${runtimeDir}-numba-cache` : ''),
  };
  if (platform === 'win32') {
    const allowedWinDirs = (Array.isArray(windowsSystemCudaDirs) ? windowsSystemCudaDirs : [])
      .map((entry) => String(entry || '').trim())
      .filter(Boolean);
    const systemRoot = getCaseInsensitiveEnvValue(baseEnv, 'SystemRoot').trim() || 'C:\\Windows';
    const joinWin = path.win32 && /^[A-Za-z]:[\\/]/.test(systemRoot) ? path.win32.join : path.join;
    const winOverrides = {
      ...commonOverrides,
      PYTHONHOME: undefined,
      PYTHONUSERBASE: undefined,
      // Lock Windows DLL search off ambient PATH for both direct and Store builds
      // so lazily loaded CUDA/cuDNN libraries cannot mix with a second install.
      PATH: joinWin(systemRoot, 'System32'),
      AVANEVIS_WINDOWS_SYSTEM_CUDA_DIRS: allowedWinDirs.length > 0 ? allowedWinDirs.join(';') : undefined,
      ...(packaged ? { AVANEVIS_PACKAGED: '1' } : {}),
    };
    if (storeMode) {
      winOverrides.AVANEVIS_WINDOWS_STORE_MODE = '1';
    }
    return mergeCaseInsensitiveEnv(withoutHuggingFaceEnv(baseEnv), winOverrides);
  }
  const env = {
    ...withoutHuggingFaceEnv(baseEnv),
    ...commonOverrides,
  };
  delete env.PYTHONHOME;
  delete env.PYTHONUSERBASE;
  if (platform === 'linux') {
    const allowed = (Array.isArray(cudaLibraryDirs) ? cudaLibraryDirs : [])
      .map((entry) => String(entry || '').trim())
      .filter(Boolean);
    if (allowed.length > 0) {
      env.LD_LIBRARY_PATH = allowed.join(':');
    } else {
      delete env.LD_LIBRARY_PATH;
    }
  }
  if (packaged) {
    env.AVANEVIS_PACKAGED = '1';
  }
  return env;
}

function pthLineEnablesSite(line) {
  const stripped = String(line || '').split('#')[0].trim();
  return stripped === 'import site';
}

function fileEnablesSiteImport(filePath, fsModule) {
  try {
    return fsModule.readFileSync(filePath, 'utf8').split(/\r?\n/).some(pthLineEnablesSite);
  } catch (error) {
    return false;
  }
}

function interpreterDirs(pythonExe, fsModule, pathModule) {
  if (!pythonExe || !pathModule.isAbsolute(pythonExe)) {
    return [];
  }
  const dirs = [pathModule.dirname(pythonExe)];
  try {
    if (fsModule.existsSync(pythonExe)) {
      dirs.push(pathModule.dirname(fsModule.realpathSync(pythonExe)));
    }
  } catch (error) {
    // The spawn path is enough when the binary cannot be resolved.
  }
  return [...new Set(dirs)];
}

function sharedPthEnablesSite(pythonExe, fsModule, pathModule) {
  for (const dir of interpreterDirs(pythonExe, fsModule, pathModule)) {
    let names = [];
    try {
      names = fsModule.readdirSync(dir);
    } catch (error) {
      continue;
    }
    for (const name of names) {
      if (!String(name).toLowerCase().endsWith('._pth')) {
        continue;
      }
      if (fileEnablesSiteImport(pathModule.join(dir, name), fsModule)) {
        return true;
      }
    }
  }
  return false;
}

function addExistingStdlib(entries, seen, candidate, fsModule, pathModule) {
  if (!candidate || seen.has(candidate) || !fsModule.existsSync(candidate)) {
    return;
  }
  const isZip = candidate.toLowerCase().endsWith('.zip');
  if (!isZip && !fsModule.existsSync(pathModule.join(candidate, 'encodings'))) {
    return;
  }
  seen.add(candidate);
  entries.push(candidate);
  if (!isZip) {
    const dynload = pathModule.join(candidate, 'lib-dynload');
    if (!seen.has(dynload) && fsModule.existsSync(dynload)) {
      seen.add(dynload);
      entries.push(dynload);
    }
    const dlls = pathModule.join(pathModule.dirname(candidate), 'DLLs');
    if (!seen.has(dlls) && fsModule.existsSync(pathModule.join(dlls, '_ctypes.pyd'))) {
      seen.add(dlls);
      entries.push(dlls);
    }
  }
}

function stdlibCandidatesFromPyvenv(cfgPath, fsModule, pathModule) {
  let text = '';
  try {
    text = fsModule.readFileSync(cfgPath, 'utf8');
  } catch (error) {
    return [];
  }
  const homeMatch = /^home\s*=\s*(.+)$/m.exec(text);
  const versionMatch = /^version\s*=\s*(\d+\.\d+)/m.exec(text);
  if (!homeMatch) {
    return [];
  }
  const homeDir = homeMatch[1].trim();
  const version = versionMatch ? versionMatch[1] : '3.14';
  const parent = pathModule.dirname(homeDir);
  return [
    pathModule.join(homeDir, 'Lib'),
    pathModule.join(homeDir, 'lib', `python${version}`),
    pathModule.join(parent, 'lib', `python${version}`),
    pathModule.join(parent, 'Lib'),
  ];
}

function discoverStdlibEntries(realExe, spawnExe, fsModule, pathModule) {
  const entries = [];
  const seen = new Set();
  const exeDirs = new Set([
    pathModule.dirname(realExe),
    pathModule.dirname(spawnExe),
  ]);
  for (const exeDir of exeDirs) {
    const prefix = pathModule.dirname(exeDir);
    addExistingStdlib(entries, seen, pathModule.join(prefix, 'lib', 'python3.14'), fsModule, pathModule);
    addExistingStdlib(entries, seen, pathModule.join(prefix, 'lib', 'python3.11'), fsModule, pathModule);
    addExistingStdlib(entries, seen, pathModule.join(prefix, 'Lib'), fsModule, pathModule);
    addExistingStdlib(entries, seen, pathModule.join(exeDir, 'Lib'), fsModule, pathModule);
    addExistingStdlib(entries, seen, pathModule.join(exeDir, 'python314.zip'), fsModule, pathModule);
    addExistingStdlib(entries, seen, pathModule.join(exeDir, 'python3.14.zip'), fsModule, pathModule);
    addExistingStdlib(entries, seen, pathModule.join(exeDir, 'python311.zip'), fsModule, pathModule);
    addExistingStdlib(entries, seen, pathModule.join(exeDir, 'python3.11.zip'), fsModule, pathModule);
    // Windows standalone Python keeps stdlib extensions under DLLs/ (added above)
    // and legacy embeddable layouts kept them beside python.exe.
    // The private launcher copies DLLs, but loads .pyd modules from
    // their original stdlib directory without enabling site-packages.
    if (!seen.has(exeDir) && (
      fsModule.existsSync(pathModule.join(exeDir, '_ctypes.pyd'))
      || fsModule.existsSync(pathModule.join(exeDir, 'DLLs', '_ctypes.pyd'))
    )) {
      seen.add(exeDir);
      entries.push(exeDir);
    }
    for (const cfg of [
      pathModule.join(exeDir, 'pyvenv.cfg'),
      pathModule.join(prefix, 'pyvenv.cfg'),
    ]) {
      for (const candidate of stdlibCandidatesFromPyvenv(cfg, fsModule, pathModule)) {
        addExistingStdlib(entries, seen, candidate, fsModule, pathModule);
      }
    }
  }
  return entries;
}

function isolatedPthNames(executableName, siblingNames) {
  const names = new Set(['python3.14._pth', 'python314._pth', 'python._pth']);
  const stem = String(executableName || '').toLowerCase().endsWith('.exe')
    ? executableName.slice(0, -4)
    : executableName;
  if (stem) {
    names.add(`${stem}._pth`);
  }
  for (const sibling of siblingNames) {
    const lower = String(sibling).toLowerCase();
    if (lower.endsWith('.dll') || lower.endsWith('.exe')) {
      names.add(`${sibling.slice(0, -4)}._pth`);
    }
  }
  return [...names];
}

function isNativeLoaderName(name) {
  const lower = String(name || '').toLowerCase();
  return lower.endsWith('.dll') || lower.endsWith('.so') || lower.endsWith('.dylib');
}

function linkOrCopy(source, destination, fsModule) {
  // A copy that stopped half way has another size, and is replaced.
  if (fsModule.existsSync(destination)
      && fsModule.statSync(destination).size === fsModule.statSync(source).size) {
    return;
  }
  const partial = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    try {
      fsModule.linkSync(source, partial);
    } catch (_error) {
      fsModule.copyFileSync(source, partial);
    }
    fsModule.renameSync(partial, destination);
  } catch (error) {
    try {
      fsModule.rmSync(partial, { force: true });
    } catch (_cleanupError) {
      // The first error says what went wrong.
    }
    throw error;
  }
}

function isPackagedParakeetRuntimeDir(runtimeDir, exeDir, pythonExe, fsModule, pathModule) {
  if (!runtimeDir) {
    return false;
  }
  const resolvedRuntime = pathModule.resolve(runtimeDir);
  const expectedCanonical = pathModule.resolve(exeDir, '..', 'runtimes', 'parakeet');
  const expectedLogical = pathModule.resolve(
    pathModule.dirname(pathModule.resolve(pythonExe)),
    '..',
    'runtimes',
    'parakeet',
  );
  if (resolvedRuntime === expectedCanonical || resolvedRuntime === expectedLogical) {
    return true;
  }
  if (typeof fsModule.realpathSync === 'function') {
    try {
      return fsModule.realpathSync(resolvedRuntime) === expectedCanonical;
    } catch (_error) {
      return false;
    }
  }
  return false;
}

function resolveParakeetPythonExecutable({
  pythonExe,
  backendPath,
  runtimeDir = '',
  cacheRoot,
  fsModule = fs,
  pathModule = path,
} = {}) {
  if (!pythonExe || !sharedPthEnablesSite(pythonExe, fsModule, pathModule)) {
    return pythonExe;
  }
  let realExe = pythonExe;
  try {
    realExe = fsModule.realpathSync(pythonExe);
  } catch (error) {
    throw fail('PARAKEET_RUNTIME_INVALID', 'Parakeet could not resolve its Python interpreter.');
  }
  const stdlibEntries = discoverStdlibEntries(realExe, pythonExe, fsModule, pathModule);
  if (stdlibEntries.length === 0) {
    throw fail(
      'PARAKEET_RUNTIME_INVALID',
      'Parakeet could not find the standard library for an isolated interpreter.',
    );
  }
  const exeDir = pathModule.dirname(realExe);
  // Store builds carry a second, no-site interpreter inside WindowsApps.
  // Launching a user-cache copy loses access to packaged .pyd files.
  const packaged = pathModule.join(exeDir, 'parakeet', 'python.exe');
  if (pathModule.basename(realExe).toLowerCase() === 'python.exe'
      && isPackagedParakeetRuntimeDir(runtimeDir, exeDir, pythonExe, fsModule, pathModule)
      && fsModule.existsSync(packaged)) {
    if (!resolveEmbeddedPythonPth(packaged, fsModule, pathModule)) {
      throw fail('PARAKEET_RUNTIME_INVALID', 'Store Parakeet requires an isolated Python path.');
    }
    return packaged;
  }
  let siblingNames = [];
  try {
    siblingNames = fsModule.readdirSync(exeDir);
  } catch (error) {
    siblingNames = [];
  }
  const launchName = pathModule.basename(realExe);
  const pthBody = [...stdlibEntries, backendPath, runtimeDir]
    .filter((entry) => entry && !pthLineEnablesSite(entry))
    .join('\n')
    .concat('\n');
  let exeStamp = { size: 0, mtimeMs: 0 };
  try {
    const stat = fsModule.statSync(realExe);
    exeStamp = { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (error) {
    exeStamp = { size: 0, mtimeMs: 0 };
  }
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify({
    realExe,
    launchName,
    exeStamp,
    pthBody,
  })).digest('hex').slice(0, 24);
  const root = cacheRoot || pathModule.join(os.tmpdir(), 'avanevis-parakeet-python');
  const home = pathModule.join(root, fingerprint);
  fsModule.mkdirSync(home, { recursive: true });
  linkOrCopy(realExe, pathModule.join(home, launchName), fsModule);
  for (const name of siblingNames) {
    if (!isNativeLoaderName(name)) {
      continue;
    }
    const source = pathModule.join(exeDir, name);
    try {
      if (!fsModule.statSync(source).isFile()) {
        continue;
      }
    } catch (error) {
      continue;
    }
    linkOrCopy(source, pathModule.join(home, name), fsModule);
  }
  for (const name of isolatedPthNames(launchName, siblingNames)) {
    const pthFile = pathModule.join(home, name);
    let current = null;
    try {
      current = fsModule.readFileSync(pthFile, 'utf8');
    } catch (error) {
      current = null;
    }
    if (current !== pthBody) {
      fsModule.writeFileSync(pthFile, pthBody);
    }
  }
  return pathModule.join(home, launchName);
}

function parakeetInterpreterCacheRoot(userDataDir, pathModule = path) {
  if (!userDataDir) {
    return null;
  }
  return pathModule.join(userDataDir, 'ai-addons', 'runtimes', 'parakeet-python');
}

function resolveEmbeddedPythonPth(pythonExe, fsModule = fs, pathModule = path) {
  if (!pythonExe || !pathModule.isAbsolute(pythonExe)) {
    return null;
  }
  const dir = pathModule.dirname(pythonExe);
  const base = pathModule.basename(pythonExe);
  const stem = base.toLowerCase().endsWith('.exe') ? base.slice(0, -4) : base;
  const names = ['python314._pth'];
  if (stem && stem !== 'python314') {
    names.push(`${stem}._pth`);
  }
  for (const name of names) {
    const candidate = pathModule.join(dir, name);
    if (!fsModule.existsSync(candidate) || fileEnablesSiteImport(candidate, fsModule)) {
      continue;
    }
    return candidate;
  }
  return null;
}

function parakeetCudaLibraryDirs(runtimeDir, fsModule = fs) {
  if (!runtimeDir || !fsModule.existsSync(runtimeDir)) {
    return [];
  }
  const dirs = [];
  const stack = [runtimeDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let children = [];
    try {
      children = fsModule.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      continue;
    }
    for (const entry of children) {
      const fullPath = path.join(current, entry.name);
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile() || !isLibraryName(entry.name)) {
        continue;
      }
      const parent = path.dirname(fullPath);
      const relative = path.relative(runtimeDir, parent);
      if (!relative || relative.startsWith('..')) {
        continue;
      }
      if (!dirs.includes(parent)) {
        dirs.push(parent);
      }
    }
  }
  return dirs;
}

function isCpuParakeetAdapter(adapterId) {
  return adapterId === ADAPTERS.WINDOWS_CPU || adapterId === ADAPTERS.LINUX_CPU;
}

function buildParakeetDeviceProbeArgs(expectedDevice) {
  return expectedDevice === 'cpu' ? ['--probe-cpu'] : ['--probe-device', String(expectedDevice || 'cuda')];
}

function resolveBundledSitePackagesDir({
  pythonExe,
  platform = process.platform,
  fsModule = fs,
  pathModule = path,
} = {}) {
  if (!pythonExe || typeof pythonExe !== 'string') {
    return null;
  }
  let resolvedExe = pythonExe;
  try {
    if (fsModule.existsSync(pythonExe) && typeof fsModule.realpathSync === 'function') {
      resolvedExe = fsModule.realpathSync(pythonExe);
    }
  } catch (_error) {
    resolvedExe = pythonExe;
  }
  const exeDirs = [pathModule.dirname(pythonExe), pathModule.dirname(resolvedExe)];
  const candidates = [];
  for (const exeDir of exeDirs) {
    const prefix = pathModule.dirname(exeDir);
    if (platform === 'win32') {
      candidates.push(
        pathModule.join(exeDir, 'Lib', 'site-packages'),
        pathModule.join(prefix, 'Lib', 'site-packages'),
      );
    } else {
      candidates.push(
        pathModule.join(prefix, 'lib', 'python3.14', 'site-packages'),
        pathModule.join(exeDir, 'lib', 'python3.14', 'site-packages'),
      );
    }
  }
  for (const candidate of candidates) {
    try {
      if (fsModule.existsSync(candidate)) {
        return candidate;
      }
    } catch (_error) {
      // Ignore unreadable candidate.
    }
  }
  return null;
}

function buildParakeetBootstrapArgs({
  backendPath,
  runtimeDir,
  pthFile = null,
  bundledSitePackages = '',
  ambientPythonPath = '',
  commandArgs = [],
} = {}) {
  const args = ['--runtime', String(runtimeDir || ''), '--backend', String(backendPath || '')];
  if (pthFile) {
    args.push('--pth', String(pthFile));
  }
  if (bundledSitePackages) {
    args.push('--bundled-site-packages', String(bundledSitePackages));
  }
  if (ambientPythonPath) {
    args.push('--ambient-pythonpath', String(ambientPythonPath));
  }
  return args.concat(commandArgs);
}

function parseDeviceProbeStdout(stdout) {
  const line = String(stdout || '').trim().split(/\r?\n/).filter(Boolean).pop();
  if (!line) {
    return { device: 'cpu', deviceAvailable: false };
  }
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed.device !== 'string' || typeof parsed.deviceAvailable !== 'boolean') {
      return { device: 'cpu', deviceAvailable: false };
    }
    return {
      device: parsed.device,
      deviceAvailable: parsed.deviceAvailable === true,
    };
  } catch (error) {
    return { device: 'cpu', deviceAvailable: false };
  }
}

function launchParakeetBootstrap({
  spawnParakeetPython,
  args,
  runtimeDir,
  cwd,
  registerProcess,
  cancelSignal = null,
  cancelGraceMs = DEFAULT_CHILD_CANCEL_GRACE_MS,
  maxStdoutChars = SPAWN_JSON_RESULT_BUFFER_MAX_CHARS,
  maxStderrChars = SPAWN_LOG_BUFFER_MAX_CHARS,
} = {}) {
  return new Promise((resolve, reject) => {
    if (cancelSignal && cancelSignal.aborted) {
      reject(fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.'));
      return;
    }
    if (typeof spawnParakeetPython !== 'function') {
      reject(fail('PARAKEET_RUNTIME_INVALID', 'Parakeet requires an isolated Python launch.'));
      return;
    }
    let child;
    try {
      child = spawnParakeetPython(args, { runtimeDir, cwd });
      if (typeof registerProcess === 'function') registerProcess(child);
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    let cancellationError = null;
    let overflowError = null;
    let childError = null;
    let escalationTimer = null;
    const cleanupAbortListener = () => {
      if (cancelSignal && typeof cancelSignal.removeEventListener === 'function') {
        cancelSignal.removeEventListener('abort', onAbort);
      }
    };
    const clearEscalationTimer = () => {
      if (escalationTimer) {
        clearTimeout(escalationTimer);
        escalationTimer = null;
      }
    };
    const killChild = (signal) => {
      try {
        if (child.exitCode != null || child.signalCode) {
          signalOwnedProcessGroup(child, signal);
          return;
        }
        signalProcessTree(child, signal);
      } catch (error) {
        // The child may have exited between the state check and kill().
      }
    };
    const killWithEscalation = () => {
      if (settled) return;
      const gracePeriod = Number.isFinite(cancelGraceMs)
        ? Math.max(0, cancelGraceMs)
        : DEFAULT_CHILD_CANCEL_GRACE_MS;
      if (gracePeriod === 0) {
        clearEscalationTimer();
        killChild('SIGKILL');
        return;
      }
      if (escalationTimer) return;
      killChild('SIGTERM');
      if (settled || escalationTimer) return;
      escalationTimer = setTimeout(() => {
        escalationTimer = null;
        if (!settled) killChild('SIGKILL');
      }, gracePeriod);
    };
    const onAbort = () => {
      if (settled || cancellationError) return;
      cancellationError = fail('AI_ADDON_SETUP_CANCELLED', 'Parakeet setup was canceled.');
      cleanupAbortListener();
      killWithEscalation();
    };
    const stopForStdoutOverflow = () => {
      if (settled || cancellationError || overflowError) return;
      overflowError = fail('PARAKEET_RUNTIME_INVALID', 'Parakeet runtime output exceeded the maximum allowed size.');
      killWithEscalation();
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanupAbortListener();
      clearEscalationTimer();
      if (cancellationError || overflowError) {
        signalOwnedProcessGroup(child, 'SIGKILL');
      }
      callback(value);
    };
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        if (cancellationError || overflowError) return;
        const result = appendSpawnJsonResultBuffer(stdout, chunk, maxStdoutChars);
        stdout = result.buffer;
        if (result.overflowed) stopForStdoutOverflow();
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderr = appendCappedSpawnLogBuffer(stderr, chunk, maxStderrChars);
      });
    }
    child.on('error', (error) => {
      // Node emits close after an asynchronous spawn error. Wait for that
      // settlement boundary before allowing setup to remove its staging tree.
      childError = error;
    });
    child.on('close', (code) => {
      if (settled) return;
      if (cancellationError) {
        finish(reject, cancellationError);
        return;
      }
      if (overflowError) {
        finish(reject, overflowError);
        return;
      }
      if (childError) {
        finish(reject, childError);
        return;
      }
      if (code !== 0) {
        finish(reject, fail('PARAKEET_RUNTIME_INVALID', String(stderr || '').trim() || 'Parakeet bootstrap failed.'));
        return;
      }
      finish(resolve, stdout);
    });
    if (cancelSignal && typeof cancelSignal.addEventListener === 'function') {
      cancelSignal.addEventListener('abort', onAbort, { once: true });
      if (cancelSignal.aborted) onAbort();
    }
  });
}

module.exports = {
  STARTUP_ISOLATION_FLAGS,
  buildParakeetBootstrapArgs,
  buildParakeetChildEnv,
  buildParakeetDeviceProbeArgs,
  buildParakeetProcessError,
  expectedRuntimeFiles,
  BUNDLED_BASE_RUNTIME_SEGMENTS,
  getBundledBaseParakeetRuntimeDir,
  getBundledParakeetRuntimeDir,
  hashFileSha256,
  isCpuParakeetAdapter,
  isLibraryName,
  launchParakeetBootstrap,
  parakeetCudaLibraryDirs,
  parseDeviceProbeStdout,
  parakeetInterpreterCacheRoot,
  resolveBundledSitePackagesDir,
  resolveEmbeddedPythonPth,
  resolveParakeetPythonExecutable,
  verifyBundledParakeetRuntimeDir,
  verifyRuntimeHashes,
  verifyRuntimeTree,
};
