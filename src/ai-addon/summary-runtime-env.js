'use strict';

// The environment a llama.cpp process starts with.

const fs = require('fs');
const path = require('path');
const {
  AI_MODEL_CATALOG,
  getSummaryRuntimeArtifactForPlatform,
  getSummaryRuntimeCudaMajor,
} = require('../ai-addon-state');
const {
  getManagedLinuxCudaLibraryDirs,
  getManagedLinuxCudaRuntimeTarget,
} = require('../main-process/cuda-runtime-helpers');
const {
  buildContainedLinuxCudaLibraryPath,
  isWorldWritableMode,
  lstatRejectSymlink,
  resolveLinuxCudaDriverLibraryDirs,
} = require('../main-process/linux-cuda-runtime-helpers');
const { verifyRegularNonSymlinkDirectory } = require('../main-process/system-cuda-detector');
const {
  getBundledSummaryRuntimeDir,
  isStoreSummaryDistribution,
  getSummaryRuntimeDir,
  findRuntimeExecutablePath,
  bindFsMethod,
} = require('./manifest-paths');
const {
  getSummaryRuntimeRequiredFiles,
  collectUnexpectedSummaryRuntimeLoaderFiles,
  inspectBundledSummaryRuntimeTree,
} = require('./summary-runtime-cache');

function buildWindowsSummaryRuntimeEnv({
  userDataDir, artifact, runtimeArtifact, platform, arch, fsModule, catalog, windowsSystemCudaDirs, baseEnv, runtimeDirOverride, isStore,
}) {
  let systemRoot = '';
  const scrubbedCudaEnv = {
    CUDA_PATH: undefined,
    CUDNN_PATH: undefined,
    HIP_PATH: undefined,
  };
  if (baseEnv && typeof baseEnv === 'object') {
    for (const [envKey, envValue] of Object.entries(baseEnv)) {
      if (envKey.toLowerCase() === 'systemroot' && typeof envValue === 'string' && envValue.trim()) {
        systemRoot = envValue.trim();
      }
      if (/^CUDA_PATH(?:_V\d+_\d+)?$/i.test(envKey) || /^CUDNN_PATH$/i.test(envKey)) {
        scrubbedCudaEnv[envKey] = undefined;
      }
    }
  }
  if (!systemRoot) {
    systemRoot = 'C:\\Windows';
  }
  const joinWin = path.win32 && /^[A-Za-z]:[\\/]/.test(systemRoot) ? path.win32.join : path.join;
  const system32 = joinWin(systemRoot, 'System32');

  const verifyDirs = (candidates) => {
    const verified = [];
    const seen = new Set();
    for (const candidate of Array.isArray(candidates) ? candidates : []) {
      const check = verifyRegularNonSymlinkDirectory(candidate, {
        fsModule,
        pathModule: path,
      });
      if (!check.ok) {
        continue;
      }
      const key = check.path.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        verified.push(check.path);
      }
    }
    return verified;
  };

  if (isStore) {
    const verifiedDirs = verifyDirs(windowsSystemCudaDirs);
    if (verifiedDirs.length === 0) {
      throw new Error('Summaries & Chat requires a compatible NVIDIA GPU and the CUDA 13 Toolkit in Microsoft Store builds.');
    }
    return {
      ...scrubbedCudaEnv,
      PATH: `${verifiedDirs.join(';')};${system32}`,
    };
  }

  // Direct-mode Windows llama.cpp DLL search lockdown (H-8):
  // One child process loads CUDA DLLs from one source only — never inherit
  // ambient PATH or mix system CUDA DLLs into a managed CUDA 13.5 process.
  const selectedRuntimeArtifact = runtimeArtifact
    || (artifact ? getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, artifact.modelId) : null);
  const runtimeTarget = selectedRuntimeArtifact?.id && artifact
    ? { ...artifact, runtimeArtifactId: selectedRuntimeArtifact.id }
    : artifact;
  const resolvedManagedRuntimeDir = runtimeDirOverride
    || (userDataDir && runtimeTarget ? getSummaryRuntimeDir(userDataDir, runtimeTarget, fsModule, catalog) : null);

  const managedCandidates = [];
  if (resolvedManagedRuntimeDir) {
    const extractDir = path.join(resolvedManagedRuntimeDir, 'extract');
    const extractCheck = verifyRegularNonSymlinkDirectory(extractDir, { fsModule, pathModule: path });
    if (extractCheck.ok) {
      managedCandidates.push(extractCheck.path);
    } else {
      const rootCheck = verifyRegularNonSymlinkDirectory(resolvedManagedRuntimeDir, { fsModule, pathModule: path });
      if (rootCheck.ok) {
        managedCandidates.push(rootCheck.path);
      }
    }
  }

  if (managedCandidates.length > 0) {
    // Managed runtime takes exclusive precedence: never mix windowsSystemCudaDirs.
    return {
      ...scrubbedCudaEnv,
      PATH: `${managedCandidates.join(';')};${system32}`,
    };
  }

  // No managed runtime directory present; if verified system CUDA 13 dirs were
  // explicitly selected, lock PATH to those dirs + System32 only.
  const verifiedSystemDirs = verifyDirs(windowsSystemCudaDirs);
  if (verifiedSystemDirs.length > 0) {
    return {
      ...scrubbedCudaEnv,
      PATH: `${verifiedSystemDirs.join(';')};${system32}`,
    };
  }

  // Even without a runtime dir, lock PATH to System32 so ambient CUDA DLLs
  // on PATH cannot leak into child processes.
  return {
    ...scrubbedCudaEnv,
    PATH: system32,
  };
}

function buildStoreLinuxSummaryRuntimeEnv({
  runtimeDir, platform, selectedRuntimeArtifact, driverLibraryDirs, fsModule,
}) {
  const inspected = inspectBundledSummaryRuntimeTree({
    bundledDir: runtimeDir,
    platform,
    executableName: selectedRuntimeArtifact?.executableName || 'llama-cli',
    serverExecutableName: 'llama-server',
    fsModule,
  });
  if (!inspected.ok) {
    throw new Error(inspected.reason || 'Bundled Linux summary runtime is not available.');
  }
  const executableDir = path.resolve(path.dirname(inspected.executablePath));
  const executableDirStats = lstatRejectSymlink(executableDir, fsModule, 'summary runtime executable directory');
  if (isWorldWritableMode(executableDirStats.mode)) {
    throw new Error('Summary runtime executable directory must not be world-writable.');
  }
  const runtimeLibraryDirs = [executableDir];
  let driverDirs = [];
  try {
    driverDirs = driverLibraryDirs || resolveLinuxCudaDriverLibraryDirs({ fsModule });
  } catch (_driverError) {
    driverDirs = [];
  }
  const parts = [...runtimeLibraryDirs, ...(Array.isArray(driverDirs) ? driverDirs : [])].filter(Boolean);
  return parts.length > 0 ? { LD_LIBRARY_PATH: parts.join(path.delimiter) } : {};
}

function collectPinnedRuntimeLibraryDirs({
  selectedRuntimeArtifact, realExtractRoot, realpathSync, fsModule,
}) {
  const runtimeLibraryDirs = [];
  const seenRuntimeDirs = new Set();
  for (const archive of selectedRuntimeArtifact?.artifacts || []) {
    if (!archive.dynamicLibraryDir) {
      continue;
    }
    const relativeDir = String(archive.dynamicLibraryDir).replace(/\\/g, '/');
    if (!relativeDir || relativeDir.startsWith('/') || relativeDir.split('/').some((part) => part === '..')) {
      throw new Error('Summary runtime library path is unsafe.');
    }
    const candidate = path.join(realExtractRoot, ...relativeDir.split('/'));
    const stats = lstatRejectSymlink(candidate, fsModule, 'summary runtime library directory');
    if (typeof stats.isDirectory === 'function' && !stats.isDirectory()) {
      throw new Error('Summary runtime library path is not a directory.');
    }
    if (isWorldWritableMode(stats.mode)) {
      throw new Error('Summary runtime library directory must not be world-writable.');
    }
    const realDir = path.resolve(realpathSync(candidate));
    const relative = path.relative(realExtractRoot, realDir);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Summary runtime library path escaped its managed extraction directory.');
    }
    if (!seenRuntimeDirs.has(realDir)) {
      seenRuntimeDirs.add(realDir);
      runtimeLibraryDirs.push(realDir);
    }
  }
  return { runtimeLibraryDirs, seenRuntimeDirs };
}

// Returns the folder of the executable, once it is a plain file inside the pinned
// runtime with no unpinned library next to it.
function checkPinnedRuntimeExecutable({
  runtimeDir, selectedRuntimeArtifact, realExtractRoot, realpathSync, fsModule,
}) {
  const executablePath = findRuntimeExecutablePath(runtimeDir, selectedRuntimeArtifact?.executableName, fsModule);
  if (!executablePath) {
    throw new Error('Managed Linux summary runtime executable is not installed.');
  }
  const executableDir = path.resolve(path.dirname(executablePath));
  const executableStats = lstatRejectSymlink(executableDir, fsModule, 'summary runtime executable directory');
  if (typeof executableStats.isDirectory === 'function' && !executableStats.isDirectory()) {
    throw new Error('Summary runtime executable directory is not a directory.');
  }
  if (isWorldWritableMode(executableStats.mode)) {
    throw new Error('Summary runtime executable directory must not be world-writable.');
  }
  const realExecutableDir = path.resolve(realpathSync(executableDir));
  const executableRelative = path.relative(realExtractRoot, realExecutableDir);
  if (executableRelative.startsWith('..') || path.isAbsolute(executableRelative)) {
    throw new Error('Summary runtime executable directory escaped its managed extraction directory.');
  }
  const executableStatsFile = lstatRejectSymlink(executablePath, fsModule, 'summary runtime executable');
  if (typeof executableStatsFile.isFile === 'function' && !executableStatsFile.isFile()) {
    throw new Error('Summary runtime executable is not a regular file.');
  }
  const realExecutable = path.resolve(realpathSync(executablePath));
  const executableFileRelative = path.relative(realExtractRoot, realExecutable);
  if (executableFileRelative.startsWith('..') || path.isAbsolute(executableFileRelative)) {
    throw new Error('Summary runtime executable escaped its managed extraction directory.');
  }
  const unexpectedLoaderFiles = collectUnexpectedSummaryRuntimeLoaderFiles({
    runtimeDir: realExtractRoot,
    runtimeArtifact: selectedRuntimeArtifact,
    requiredFiles: getSummaryRuntimeRequiredFiles(selectedRuntimeArtifact),
    executablePath: realExecutable,
    fsModule,
  });
  if (unexpectedLoaderFiles.length > 0) {
    throw new Error(`Unexpected summary runtime loader files: ${unexpectedLoaderFiles.join(', ')}`);
  }
  return executableDir;
}

function buildCuda13LibraryEnv({ runtimeLibraryDirs, realExtractRoot, driverLibraryDirs, fsModule }) {
  // CUDA 13 (H-6): llama.cpp loads CUDA only from its own pinned CUDA 13.5
  // libraries; the driver directories supply libcuda.so.1. The managed CUDA
  // 12 tree (Speaker ID's) is never on this path. The runner checks
  // /proc/<pid>/maps against this root and fails closed on anything else.
  let cudaDriverDirs = [];
  try {
    cudaDriverDirs = driverLibraryDirs || resolveLinuxCudaDriverLibraryDirs({ fsModule });
  } catch (_driverError) {
    cudaDriverDirs = [];
  }
  const libraryPath = [...runtimeLibraryDirs];
  for (const dir of Array.isArray(cudaDriverDirs) ? cudaDriverDirs : []) {
    if (dir && path.isAbsolute(dir) && !libraryPath.includes(dir)) {
      libraryPath.push(dir);
    }
  }
  return {
    LD_LIBRARY_PATH: libraryPath.join(path.delimiter),
    AVANEVIS_LLAMA_CUDA_LIBRARY_ROOT: realExtractRoot,
    AVANEVIS_LLAMA_CUDA_MAJOR: '13',
  };
}

function buildSummaryRuntimeEnv({
  userDataDir,
  artifact,
  runtimeArtifact,
  platform = process.platform,
  arch = process.arch,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  driverLibraryDirs = null,
  windowsSystemCudaDirs = null,
  baseEnv = process.env,
  runtimeDir: runtimeDirOverride = null,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
} = {}) {
  const isStore = isStoreSummaryDistribution(distributionMode);
  if (platform === 'win32') {
    return buildWindowsSummaryRuntimeEnv({
      userDataDir, artifact, runtimeArtifact, platform, arch, fsModule, catalog, windowsSystemCudaDirs, baseEnv, runtimeDirOverride, isStore,
    });
  }
  if (platform !== 'linux') {
    return {};
  }
  if (arch !== 'x64') {
    throw new Error('Linux local summaries require x86_64.');
  }
  const selectedRuntimeArtifact = runtimeArtifact
    || getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, artifact?.modelId);
  const runtimeTarget = selectedRuntimeArtifact?.id && artifact
    ? { ...artifact, runtimeArtifactId: selectedRuntimeArtifact.id }
    : artifact;
  const runtimeDir = runtimeDirOverride
    || (isStore ? getBundledSummaryRuntimeDir(resourcesPath) : getSummaryRuntimeDir(userDataDir, runtimeTarget, fsModule, catalog));
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  if (!realpathSync || !existsSync) {
    throw new Error('File system cannot resolve the managed Linux summary runtime.');
  }
  if (isStore) {
    return buildStoreLinuxSummaryRuntimeEnv({ runtimeDir, platform, selectedRuntimeArtifact, driverLibraryDirs, fsModule });
  }
  const extractRoot = path.join(runtimeDir, 'extract');
  let realExtractRoot;
  try {
    realExtractRoot = path.resolve(realpathSync(extractRoot));
  } catch (_error) {
    throw new Error('Managed Linux summary runtime is not installed.');
  }

  const { runtimeLibraryDirs, seenRuntimeDirs } = collectPinnedRuntimeLibraryDirs({
    selectedRuntimeArtifact, realExtractRoot, realpathSync, fsModule,
  });
  const executableDir = checkPinnedRuntimeExecutable({
    runtimeDir, selectedRuntimeArtifact, realExtractRoot, realpathSync, fsModule,
  });
  if (!seenRuntimeDirs.has(executableDir)) {
    runtimeLibraryDirs.unshift(executableDir);
  }

  if (getSummaryRuntimeCudaMajor(selectedRuntimeArtifact) === 13) {
    return buildCuda13LibraryEnv({ runtimeLibraryDirs, realExtractRoot, driverLibraryDirs, fsModule });
  }

  // Legacy CUDA 12 builds (installed before H-6) keep their original path.
  const managedRoot = getManagedLinuxCudaRuntimeTarget(userDataDir);
  let driverDirs = [];
  try {
    driverDirs = driverLibraryDirs || resolveLinuxCudaDriverLibraryDirs({ fsModule });
  } catch (_driverError) {
    // The loader can still use the system default driver search path. Never
    // weaken the managed path or admit an unvalidated driver directory.
    driverDirs = [];
  }
  const managedPath = buildContainedLinuxCudaLibraryPath({
    managedRoot,
    libraryDirs: getManagedLinuxCudaLibraryDirs(managedRoot),
    driverLibraryDirs: driverDirs,
    fsModule,
  });
  return {
    LD_LIBRARY_PATH: [...runtimeLibraryDirs, managedPath].join(path.delimiter),
  };
}

module.exports = {
  buildSummaryRuntimeEnv,
};
