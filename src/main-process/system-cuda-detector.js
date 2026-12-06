'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync: defaultExecFileSync } = require('child_process');

const NVIDIA_OFFICIAL_URLS = Object.freeze({
  cudaToolkit: 'https://developer.nvidia.com/cuda-downloads',
  cuda12Archive: 'https://developer.nvidia.com/cuda-toolkit-archive',
  cudnn: 'https://developer.nvidia.com/cudnn-downloads',
  nvidiaDrivers: 'https://www.nvidia.com/drivers',
});

// Minimum NVIDIA Windows display driver versions supporting CUDA 12.x and 13.x.
const CUDA_DRIVER_MIN_VERSIONS = Object.freeze({
  cuda12: '527.41',
  cuda13: '580.00',
});

const SUPPORTED_TOOLKIT_MAJORS = Object.freeze([12, 13]);
const SUBPROCESS_TIMEOUT_MS = 2500;
const CUDA_REGISTRY_KEY = 'HKLM\\SOFTWARE\\NVIDIA Corporation\\GPU Computing Toolkit\\CUDA';

function parseVersionTuple(raw) {
  const match = String(raw || '').trim().match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/i);
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = match[2] !== undefined ? Number(match[2]) : 0;
  const patch = match[3] !== undefined ? Number(match[3]) : 0;
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
    return null;
  }
  return {
    major,
    minor,
    patch,
    normalized: match[3] !== undefined ? `${major}.${minor}.${patch}` : `${major}.${minor}`,
  };
}

function compareVersionTuples(a, b) {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

function getEnvValueCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') {
    return '';
  }
  const lower = String(key || '').toLowerCase();
  for (const [entryKey, value] of Object.entries(env)) {
    if (entryKey.toLowerCase() === lower && typeof value === 'string') {
      return value;
    }
  }
  return '';
}

function isSafeAbsoluteSystemPath(candidatePath, { hostPlatform = process.platform } = {}) {
  if (typeof candidatePath !== 'string') {
    return false;
  }
  const trimmed = candidatePath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return false;
  }
  // Reject UNC paths (\\server\share or //server/share).
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return false;
  }
  // Reject Windows drive-relative paths like "C:cuda" or "\Windows".
  if (/^[A-Za-z]:(?![\\/])/.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith('\\')) {
    return false;
  }
  // Reject traversal segments.
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((segment) => segment === '..')) {
    return false;
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return true;
  }
  // Allow POSIX absolute paths when simulating Windows detection on POSIX test hosts.
  if (hostPlatform !== 'win32' && trimmed.startsWith('/')) {
    return true;
  }
  return false;
}

function isMacSystemSymlinkAncestor(ancestorPath, hostPlatform) {
  if (hostPlatform !== 'darwin') {
    return false;
  }
  return ancestorPath === '/tmp' || ancestorPath === '/var' || ancestorPath === '/etc';
}

function hasSymlinkAncestor(targetPath, { fsModule = fs, pathModule = path, hostPlatform = process.platform } = {}) {
  if (!fsModule || typeof fsModule.lstatSync !== 'function') {
    return false;
  }
  let current = targetPath;
  const visited = new Set();
  while (current && !visited.has(current)) {
    visited.add(current);
    const parent = pathModule.dirname(current);
    if (!parent || parent === current) {
      break;
    }
    if (!isMacSystemSymlinkAncestor(parent, hostPlatform)) {
      try {
        const stats = fsModule.lstatSync(parent);
        if (stats && typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink()) {
          return true;
        }
      } catch (_error) {
        return true;
      }
    }
    current = parent;
  }
  return false;
}

function stripTrailingSeparators(rawPath) {
  if (typeof rawPath !== 'string') {
    return '';
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return '';
  }
  if (/^[A-Za-z]:[\\/]+$/.test(trimmed)) {
    return `${trimmed.slice(0, 2)}${trimmed[2]}`;
  }
  if (/^[\\/]+$/.test(trimmed)) {
    return trimmed[0];
  }
  return trimmed.replace(/[\\/]+$/, '');
}

function normalizeForComparison(targetPath, hostPlatform) {
  const stripped = stripTrailingSeparators(targetPath).replace(/\\/g, '/');
  return hostPlatform === 'win32' ? stripped.toLowerCase() : stripped;
}

function doesRealpathMatchOriginal(originalPath, resolvedPath, { hostPlatform = process.platform } = {}) {
  const origNorm = normalizeForComparison(originalPath, hostPlatform);
  const realNorm = normalizeForComparison(resolvedPath, hostPlatform);
  if (origNorm === realNorm) {
    return true;
  }
  if (hostPlatform === 'darwin' && realNorm === `/private${origNorm}`) {
    return true;
  }
  return false;
}

function verifyRegularNonSymlinkDirectory(dirPath, {
  fsModule = fs,
  pathModule = path,
  hostPlatform = process.platform,
  checkAncestors = true,
} = {}) {
  const normalized = stripTrailingSeparators(dirPath);
  if (!isSafeAbsoluteSystemPath(normalized, { hostPlatform })) {
    return { ok: false, reason: 'unsafe_path', resolvedPath: null };
  }
  if (!fsModule || typeof fsModule.lstatSync !== 'function') {
    return { ok: false, reason: 'fs_unavailable', resolvedPath: null };
  }
  let stats;
  try {
    stats = fsModule.lstatSync(normalized);
  } catch (_error) {
    return { ok: false, reason: 'missing', resolvedPath: null };
  }
  if (!stats || (typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink())) {
    return { ok: false, reason: 'symlink', resolvedPath: null };
  }
  if (typeof stats.isDirectory !== 'function' || !stats.isDirectory()) {
    return { ok: false, reason: 'not_directory', resolvedPath: null };
  }
  if (checkAncestors && hasSymlinkAncestor(normalized, { fsModule, pathModule, hostPlatform })) {
    return { ok: false, reason: 'symlink_ancestor', resolvedPath: null };
  }
  let resolvedPath = normalized;
  if (typeof fsModule.realpathSync === 'function') {
    try {
      resolvedPath = fsModule.realpathSync(normalized);
      if (!doesRealpathMatchOriginal(normalized, resolvedPath, { hostPlatform })) {
        return { ok: false, reason: 'symlink_resolved_mismatch', resolvedPath: null };
      }
    } catch (_error) {
      return { ok: false, reason: 'realpath_failed', resolvedPath: null };
    }
  }
  return { ok: true, reason: null, resolvedPath, path: normalized };
}

function verifyRegularNonSymlinkFile(filePath, {
  fsModule = fs,
  pathModule = path,
  hostPlatform = process.platform,
  containingDir = null,
  requireNonEmpty = true,
  checkAncestors = true,
} = {}) {
  const normalized = stripTrailingSeparators(filePath);
  if (!isSafeAbsoluteSystemPath(normalized, { hostPlatform })) {
    return { ok: false, reason: 'unsafe_path', resolvedPath: null };
  }
  if (!fsModule || typeof fsModule.lstatSync !== 'function') {
    return { ok: false, reason: 'fs_unavailable', resolvedPath: null };
  }
  let stats;
  try {
    stats = fsModule.lstatSync(normalized);
  } catch (_error) {
    return { ok: false, reason: 'missing', resolvedPath: null };
  }
  if (!stats || (typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink())) {
    return { ok: false, reason: 'symlink', resolvedPath: null };
  }
  if (typeof stats.isFile !== 'function' || !stats.isFile()) {
    return { ok: false, reason: 'not_file', resolvedPath: null };
  }
  if (requireNonEmpty && (!Number.isFinite(stats.size) || stats.size <= 0)) {
    return { ok: false, reason: 'empty_file', resolvedPath: null };
  }
  if (checkAncestors && hasSymlinkAncestor(normalized, { fsModule, pathModule, hostPlatform })) {
    return { ok: false, reason: 'symlink_ancestor', resolvedPath: null };
  }
  let resolvedPath = normalized;
  if (typeof fsModule.realpathSync === 'function') {
    try {
      resolvedPath = fsModule.realpathSync(normalized);
      if (!doesRealpathMatchOriginal(normalized, resolvedPath, { hostPlatform })) {
        return { ok: false, reason: 'symlink_resolved_mismatch', resolvedPath: null };
      }
      if (containingDir) {
        const resolvedParent = fsModule.realpathSync(stripTrailingSeparators(containingDir));
        const rel = pathModule.relative(resolvedParent, resolvedPath);
        if (!rel || rel.startsWith('..') || pathModule.isAbsolute(rel)) {
          return { ok: false, reason: 'outside_directory', resolvedPath: null };
        }
      }
    } catch (_error) {
      return { ok: false, reason: 'realpath_failed', resolvedPath: null };
    }
  }
  return { ok: true, reason: null, resolvedPath, path: normalized };
}

function getNvidiaSmiCandidatePaths({ env = process.env, pathModule = path } = {}) {
  const systemRoot = getEnvValueCaseInsensitive(env, 'SystemRoot') || 'C:\\Windows';
  const programFiles = getEnvValueCaseInsensitive(env, 'ProgramFiles') || 'C:\\Program Files';
  return [
    pathModule.join(systemRoot, 'System32', 'nvidia-smi.exe'),
    pathModule.join(programFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'),
  ];
}

function parseNvidiaSmiMaxCuda(output) {
  const match = String(output || '').match(/CUDA\s+Version:\s*(\d+)\.(\d+)/i);
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isInteger(major) || !Number.isInteger(minor)) {
    return null;
  }
  return {
    version: `${major}.${minor}`,
    major,
    minor,
  };
}

function parseNvidiaSmiCsvLine(output) {
  const lines = String(output || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (/nvidia-smi has failed/i.test(line)) {
      continue;
    }
    const parts = line.split(',').map((part) => part.trim());
    if (parts.length >= 2 && parts[0] && parts[1] && parseVersionTuple(parts[1]) !== null) {
      return {
        gpuName: parts[0],
        driverVersion: parts[1],
      };
    }
  }
  return null;
}

function probeWindowsNvidiaDriver({
  platform = process.platform,
  env = process.env,
  fsModule = fs,
  pathModule = path,
  execFileSyncFn = defaultExecFileSync,
  hostPlatform = process.platform,
} = {}) {
  const empty = {
    available: false,
    gpuName: null,
    driverVersion: null,
    maxCudaVersion: null,
    maxCudaMajor: null,
    maxCudaMinor: null,
    nvidiaSmiPath: null,
  };

  if (platform !== 'win32' || typeof execFileSyncFn !== 'function') {
    return empty;
  }

  const candidates = getNvidiaSmiCandidatePaths({ env, pathModule });
  let verifiedExecutable = null;
  for (const candidate of candidates) {
    const check = verifyRegularNonSymlinkFile(candidate, {
      fsModule,
      pathModule,
      hostPlatform,
      requireNonEmpty: true,
    });
    if (check.ok) {
      verifiedExecutable = check.resolvedPath || check.path;
      break;
    }
  }

  if (!verifiedExecutable) {
    return empty;
  }

  const execOpts = {
    encoding: 'utf8',
    timeout: SUBPROCESS_TIMEOUT_MS,
    windowsHide: true,
    shell: false,
  };

  let csvOutput = '';
  try {
    csvOutput = String(execFileSyncFn(
      verifiedExecutable,
      ['--query-gpu=name,driver_version', '--format=csv,noheader'],
      execOpts,
    ) || '');
  } catch (_error) {
    return empty;
  }

  const parsedCsv = parseNvidiaSmiCsvLine(csvOutput);
  if (!parsedCsv || !parsedCsv.gpuName) {
    return empty;
  }

  let maxCuda = parseNvidiaSmiMaxCuda(csvOutput);
  if (!maxCuda) {
    try {
      const bannerOutput = String(execFileSyncFn(verifiedExecutable, [], execOpts) || '');
      maxCuda = parseNvidiaSmiMaxCuda(bannerOutput);
    } catch (_error) {
      maxCuda = null;
    }
  }

  return {
    available: true,
    gpuName: parsedCsv.gpuName,
    driverVersion: parsedCsv.driverVersion,
    maxCudaVersion: maxCuda ? maxCuda.version : null,
    maxCudaMajor: maxCuda ? maxCuda.major : null,
    maxCudaMinor: maxCuda ? maxCuda.minor : null,
    nvidiaSmiPath: verifiedExecutable,
  };
}

function queryCudaRegistryRoots({
  env = process.env,
  fsModule = fs,
  pathModule = path,
  execFileSyncFn = defaultExecFileSync,
  hostPlatform = process.platform,
} = {}) {
  if (typeof execFileSyncFn !== 'function') {
    return [];
  }
  const systemRoot = getEnvValueCaseInsensitive(env, 'SystemRoot') || 'C:\\Windows';
  const regExe = pathModule.join(systemRoot, 'System32', 'reg.exe');
  const regCheck = verifyRegularNonSymlinkFile(regExe, {
    fsModule,
    pathModule,
    hostPlatform,
    requireNonEmpty: true,
  });
  if (!regCheck.ok) {
    return [];
  }

  let output = '';
  try {
    output = String(execFileSyncFn(
      regCheck.resolvedPath || regCheck.path,
      ['query', CUDA_REGISTRY_KEY, '/s'],
      {
        encoding: 'utf8',
        timeout: SUBPROCESS_TIMEOUT_MS,
        windowsHide: true,
        shell: false,
      },
    ) || '');
  } catch (_error) {
    return [];
  }

  const roots = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = line.match(/^(\S+)\s+REG_SZ\s+(.+)$/i);
    if (!match) {
      continue;
    }
    const valueName = match[1].toLowerCase();
    const valueData = match[2].trim();
    if (!['installdir', 'cuda_path', 'firstpath'].includes(valueName) && !/cuda/i.test(valueData)) {
      continue;
    }
    if (isSafeAbsoluteSystemPath(valueData, { hostPlatform })) {
      roots.push({ rootDir: valueData, source: 'registry' });
    }
  }
  return roots;
}

function parseToolkitVersionHint(toolkitRoot, envKey = '') {
  if (envKey) {
    const envMatch = envKey.match(/^CUDA_PATH_V(\d+)_(\d+)$/i);
    if (envMatch) {
      return parseVersionTuple(`${envMatch[1]}.${envMatch[2]}`);
    }
  }
  const dirMatch = String(toolkitRoot || '').match(/[\\/]v(\d+\.\d+(?:\.\d+)?)(?:[\\/]|$)/i);
  if (dirMatch) {
    return parseVersionTuple(dirMatch[1]);
  }
  return null;
}

function inspectCudaToolkitCandidate({
  rootDir,
  source,
  envKey = '',
  fsModule = fs,
  pathModule = path,
  hostPlatform = process.platform,
}) {
  const rootCheck = verifyRegularNonSymlinkDirectory(rootDir, {
    fsModule,
    pathModule,
    hostPlatform,
  });
  if (!rootCheck.ok) {
    return null;
  }

  const versionHint = parseToolkitVersionHint(rootDir, envKey);
  const candidateMajors = versionHint && SUPPORTED_TOOLKIT_MAJORS.includes(versionHint.major)
    ? [versionHint.major]
    : [...SUPPORTED_TOOLKIT_MAJORS];

  const binCandidates = [
    pathModule.join(rootCheck.path, 'bin'),
    pathModule.join(rootCheck.path, 'bin', 'x64'),
  ];

  for (const binDir of binCandidates) {
    const binCheck = verifyRegularNonSymlinkDirectory(binDir, {
      fsModule,
      pathModule,
      hostPlatform,
    });
    if (!binCheck.ok) {
      continue;
    }
    for (const major of candidateMajors) {
      const cublasName = `cublas64_${major}.dll`;
      const cublasPath = pathModule.join(binCheck.path, cublasName);
      const cublasCheck = verifyRegularNonSymlinkFile(cublasPath, {
        fsModule,
        pathModule,
        hostPlatform,
        containingDir: binCheck.path,
      });
      if (!cublasCheck.ok) {
        continue;
      }
      const cublasLtPath = pathModule.join(binCheck.path, `cublasLt64_${major}.dll`);
      const cublasLtCheck = verifyRegularNonSymlinkFile(cublasLtPath, {
        fsModule,
        pathModule,
        hostPlatform,
        containingDir: binCheck.path,
      });
      if (!cublasLtCheck.ok) {
        continue;
      }
      const cudartPath = pathModule.join(binCheck.path, `cudart64_${major}.dll`);
      const cudartCheck = verifyRegularNonSymlinkFile(cudartPath, {
        fsModule,
        pathModule,
        hostPlatform,
        containingDir: binCheck.path,
      });
      if (!cudartCheck.ok) {
        continue;
      }
      const versionTuple = versionHint && versionHint.major === major
        ? versionHint
        : { major, minor: 0, patch: 0, normalized: `${major}.0` };
      return {
        major,
        minor: versionTuple.minor,
        version: versionTuple.normalized,
        rootDir: rootCheck.path,
        binDir: binCheck.path,
        resolvedBinDir: binCheck.resolvedPath,
        cublasPath: cublasCheck.path,
        cublasLtPath: cublasLtCheck.path,
        cudartPath: cudartCheck.path,
        hasCublasLt: true,
        hasCudart: true,
        source,
      };
    }
  }

  return null;
}

function discoverWindowsCudaToolkits({
  platform = process.platform,
  env = process.env,
  fsModule = fs,
  pathModule = path,
  execFileSyncFn = defaultExecFileSync,
  hostPlatform = process.platform,
} = {}) {
  if (platform !== 'win32') {
    return { toolkits: [], cuda12: null, cuda13: null };
  }

  const candidates = [];

  // 1. Versioned CUDA_PATH_V12_* and CUDA_PATH_V13_* environment variables (newest first).
  if (env && typeof env === 'object') {
    const versionedEnvEntries = [];
    for (const [key, value] of Object.entries(env)) {
      const match = key.match(/^CUDA_PATH_V(12|13)_(\d+)$/i);
      if (match && typeof value === 'string' && value.trim()) {
        versionedEnvEntries.push({
          key,
          value: value.trim(),
          major: Number(match[1]),
          minor: Number(match[2]),
        });
      }
    }
    versionedEnvEntries.sort((a, b) => (b.major - a.major) || (b.minor - a.minor));
    for (const entry of versionedEnvEntries) {
      candidates.push({ rootDir: entry.value, source: `env:${entry.key}`, envKey: entry.key });
    }

    const cudaPath = getEnvValueCaseInsensitive(env, 'CUDA_PATH').trim();
    if (cudaPath) {
      candidates.push({ rootDir: cudaPath, source: 'env:CUDA_PATH' });
    }
  }

  // 2. Registry lookup via reg.exe (injected runner, shell: false).
  for (const regCandidate of queryCudaRegistryRoots({
    env,
    fsModule,
    pathModule,
    execFileSyncFn,
    hostPlatform,
  })) {
    candidates.push(regCandidate);
  }

  // 3. Standard install directory: %ProgramFiles%\NVIDIA GPU Computing Toolkit\CUDA\v*
  const programFiles = getEnvValueCaseInsensitive(env, 'ProgramFiles') || 'C:\\Program Files';
  const defaultCudaBase = pathModule.join(programFiles, 'NVIDIA GPU Computing Toolkit', 'CUDA');
  const baseCheck = verifyRegularNonSymlinkDirectory(defaultCudaBase, {
    fsModule,
    pathModule,
    hostPlatform,
  });
  if (baseCheck.ok && typeof fsModule.readdirSync === 'function') {
    try {
      const entries = fsModule.readdirSync(defaultCudaBase);
      for (const name of entries) {
        if (/^v(12|13)\.\d+(?:\.\d+)?$/i.test(name)) {
          candidates.push({
            rootDir: pathModule.join(defaultCudaBase, name),
            source: 'program_files',
          });
        }
      }
    } catch (_error) {
      // Ignore unreadable standard root.
    }
  }

  const seenResolvedBins = new Set();
  const toolkits = [];
  for (const candidate of candidates) {
    const inspected = inspectCudaToolkitCandidate({
      ...candidate,
      fsModule,
      pathModule,
      hostPlatform,
    });
    if (!inspected) {
      continue;
    }
    const dedupeKey = inspected.resolvedBinDir.toLowerCase();
    if (seenResolvedBins.has(dedupeKey)) {
      continue;
    }
    seenResolvedBins.add(dedupeKey);
    toolkits.push(inspected);
  }

  toolkits.sort((a, b) => compareVersionTuples(
    parseVersionTuple(b.version),
    parseVersionTuple(a.version),
  ));

  const cuda12 = toolkits.find((tk) => tk.major === 12) || null;
  const cuda13 = toolkits.find((tk) => tk.major === 13) || null;

  return { toolkits, cuda12, cuda13 };
}

function parseCudnnVersionFromPath(candidateDir) {
  const match = String(candidateDir || '').match(/[\\/]v(9(?:\.\d+){0,2})(?:[\\/]|$)/i);
  return match ? match[1] : '9';
}

function parseCudnnTargetCudaMajor(candidateDir, fallbackMajor = null) {
  const match = String(candidateDir || '').match(/[\\/]bin[\\/](12|13)(?:\.\d+)?(?:[\\/]|$)/i);
  if (match) {
    return Number(match[1]);
  }
  return fallbackMajor;
}

function collectCudnnBinCandidatesFromRoot(rootDir, {
  source,
  fsModule = fs,
  pathModule = path,
  hostPlatform = process.platform,
}) {
  const results = [];
  const rootCheck = verifyRegularNonSymlinkDirectory(rootDir, {
    fsModule,
    pathModule,
    hostPlatform,
  });
  if (!rootCheck.ok) {
    return results;
  }

  const binDir = pathModule.join(rootDir, 'bin');
  const binCheck = verifyRegularNonSymlinkDirectory(binDir, {
    fsModule,
    pathModule,
    hostPlatform,
  });
  if (binCheck.ok) {
    // Prefer CUDA 12 versioned subdirectories inside bin\ (e.g. bin\12.8, bin\12.6, bin\12.4)
    if (typeof fsModule.readdirSync === 'function') {
      try {
        const subEntries = fsModule.readdirSync(binDir);
        const versionedSubdirs = subEntries
          .filter((name) => /^(12|13)(?:\.\d+)?$/i.test(name))
          .map((name) => ({ name, tuple: parseVersionTuple(name) }))
          .sort((a, b) => {
            // Prefer CUDA 12 subdirs first (newest minor first), then CUDA 13
            if (a.tuple && b.tuple && a.tuple.major !== b.tuple.major) {
              return a.tuple.major === 12 ? -1 : 1;
            }
            return compareVersionTuples(b.tuple, a.tuple);
          });
        for (const sub of versionedSubdirs) {
          results.push({
            binDir: pathModule.join(binDir, sub.name),
            source,
            fallbackCudaMajor: sub.tuple ? sub.tuple.major : null,
          });
          results.push({
            binDir: pathModule.join(binDir, sub.name, 'x64'),
            source,
            fallbackCudaMajor: sub.tuple ? sub.tuple.major : null,
          });
        }
      } catch (_error) {
        // Ignore readdir errors.
      }
    }
    results.push({ binDir, source, fallbackCudaMajor: null });
    results.push({ binDir: pathModule.join(binDir, 'x64'), source, fallbackCudaMajor: null });
  }

  // Also allow CUDNN_PATH pointing directly to a bin directory containing cudnn64_9.dll.
  results.push({ binDir: rootDir, source, fallbackCudaMajor: null });
  return results;
}

function discoverWindowsCudnn9({
  platform = process.platform,
  env = process.env,
  toolkits = [],
  fsModule = fs,
  pathModule = path,
  hostPlatform = process.platform,
} = {}) {
  const empty = {
    found: false,
    version: null,
    binDir: null,
    dllPath: null,
    cudaMajor: null,
    installations: [],
  };

  if (platform !== 'win32') {
    return empty;
  }

  const binCandidates = [];

  // 1. CUDNN_PATH environment variable
  const cudnnPath = getEnvValueCaseInsensitive(env, 'CUDNN_PATH').trim();
  if (cudnnPath) {
    binCandidates.push(...collectCudnnBinCandidatesFromRoot(cudnnPath, {
      source: 'env:CUDNN_PATH',
      fsModule,
      pathModule,
      hostPlatform,
    }));
  }

  // 2. Standard NVIDIA cuDNN 9 root: %ProgramFiles%\NVIDIA\CUDNN\v9*
  const programFiles = getEnvValueCaseInsensitive(env, 'ProgramFiles') || 'C:\\Program Files';
  const defaultCudnnBase = pathModule.join(programFiles, 'NVIDIA', 'CUDNN');
  const baseCheck = verifyRegularNonSymlinkDirectory(defaultCudnnBase, {
    fsModule,
    pathModule,
    hostPlatform,
  });
  if (baseCheck.ok && typeof fsModule.readdirSync === 'function') {
    try {
      const v9Dirs = fsModule.readdirSync(defaultCudnnBase)
        .filter((name) => /^v9(?:\.\d+)*$/i.test(name))
        .map((name) => ({ name, tuple: parseVersionTuple(name) }))
        .sort((a, b) => compareVersionTuples(b.tuple, a.tuple));
      for (const entry of v9Dirs) {
        binCandidates.push(...collectCudnnBinCandidatesFromRoot(
          pathModule.join(defaultCudnnBase, entry.name),
          {
            source: 'program_files',
            fsModule,
            pathModule,
            hostPlatform,
          },
        ));
      }
    } catch (_error) {
      // Ignore unreadable CUDNN base directory.
    }
  }

  // 3. Discovered CUDA Toolkits' bin directories (CUDA 12 first, then CUDA 13)
  const orderedToolkits = [...(Array.isArray(toolkits) ? toolkits : [])].sort((a, b) => {
    if (a.major !== b.major) return a.major === 12 ? -1 : 1;
    return compareVersionTuples(parseVersionTuple(b.version), parseVersionTuple(a.version));
  });
  for (const toolkit of orderedToolkits) {
    if (toolkit && toolkit.binDir) {
      binCandidates.push({
        binDir: toolkit.binDir,
        source: `toolkit:cuda${toolkit.major}`,
        fallbackCudaMajor: toolkit.major,
      });
    }
  }

  const seenResolvedBins = new Set();
  const installations = [];
  for (const candidate of binCandidates) {
    const dirCheck = verifyRegularNonSymlinkDirectory(candidate.binDir, {
      fsModule,
      pathModule,
      hostPlatform,
    });
    if (!dirCheck.ok) {
      continue;
    }
    const dedupeKey = dirCheck.resolvedPath.toLowerCase();
    if (seenResolvedBins.has(dedupeKey)) {
      continue;
    }
    const dllPath = pathModule.join(dirCheck.path, 'cudnn64_9.dll');
    const dllCheck = verifyRegularNonSymlinkFile(dllPath, {
      fsModule,
      pathModule,
      hostPlatform,
      containingDir: dirCheck.path,
    });
    if (!dllCheck.ok) {
      continue;
    }
    const opsDllPath = pathModule.join(dirCheck.path, 'cudnn_ops64_9.dll');
    const opsCheck = verifyRegularNonSymlinkFile(opsDllPath, {
      fsModule,
      pathModule,
      hostPlatform,
      containingDir: dirCheck.path,
    });
    if (!opsCheck.ok) {
      continue;
    }
    seenResolvedBins.add(dedupeKey);
    installations.push({
      version: parseCudnnVersionFromPath(dirCheck.path),
      binDir: dirCheck.path,
      resolvedBinDir: dirCheck.resolvedPath,
      dllPath: dllCheck.path,
      opsDllPath: opsCheck.path,
      cudaMajor: parseCudnnTargetCudaMajor(dirCheck.path, candidate.fallbackCudaMajor),
      source: candidate.source,
    });
  }

  // Select best CUDA 12-compatible cuDNN 9 installation (cudaMajor === 12 or generic null).
  const preferred = installations.find((item) => item.cudaMajor === 12)
    || installations.find((item) => item.cudaMajor === null)
    || installations[0]
    || null;

  if (!preferred) {
    return empty;
  }

  return {
    found: true,
    version: preferred.version,
    binDir: preferred.binDir,
    dllPath: preferred.dllPath,
    cudaMajor: preferred.cudaMajor,
    installations,
  };
}

function isDriverCompatibleWithCudaMajor(driver, targetMajor) {
  if (!driver || !driver.available) {
    return false;
  }
  if (Number.isInteger(driver.maxCudaMajor)) {
    return driver.maxCudaMajor >= targetMajor;
  }
  if (driver.driverVersion) {
    const parsedDriver = parseVersionTuple(driver.driverVersion);
    const minVersion = parseVersionTuple(
      targetMajor === 13 ? CUDA_DRIVER_MIN_VERSIONS.cuda13 : CUDA_DRIVER_MIN_VERSIONS.cuda12,
    );
    if (parsedDriver && minVersion) {
      return compareVersionTuples(parsedDriver, minVersion) >= 0;
    }
  }
  return false;
}

function uniqueOrderedDirs(dirs = []) {
  const seen = new Set();
  const result = [];
  for (const dir of dirs) {
    if (typeof dir !== 'string' || !dir.trim()) {
      continue;
    }
    const normalized = dir.trim();
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(normalized);
    }
  }
  return result;
}

function evaluateWindowsSystemCudaBackends({
  driver,
  cuda12 = null,
  cuda13 = null,
  cudnn9 = null,
  active = true,
} = {}) {
  const recording = {
    ready: true,
    status: 'ready',
    code: 'READY',
    label: 'Recording',
    reason: 'Ready on this PC.',
    guidance: '',
    binDirs: [],
  };

  const whisperCpu = {
    ready: true,
    status: 'ready',
    code: 'READY',
    label: 'CPU Transcription (Whisper)',
    reason: 'Ready on CPU out of the box.',
    guidance: '',
    binDirs: [],
  };

  if (!active) {
    const inactiveGpu = (label) => ({
      ready: false,
      status: 'inactive',
      code: 'INACTIVE_PLATFORM',
      label,
      reason: 'Windows system CUDA detection is only active on Windows.',
      guidance: '',
      binDirs: [],
    });
    return {
      backends: {
        recording,
        whisperCpu,
        speakrs: inactiveGpu('Speaker ID'),
        llamaCpp: inactiveGpu('Summaries & Chat'),
        whisperGpu: inactiveGpu('GPU Transcription (Whisper)'),
        parakeetGpu: inactiveGpu('Parakeet GPU Transcription'),
      },
      dllSearchDirs: [],
      llamaDllSearchDirs: [],
      overallStatus: 'inactive',
    };
  }

  const hasDriver = Boolean(driver && driver.available);
  const driverSupportsCuda12 = isDriverCompatibleWithCudaMajor(driver, 12);
  const driverSupportsCuda13 = isDriverCompatibleWithCudaMajor(driver, 13);

  const cudnn9ForCuda12 = cudnn9 && cudnn9.found
    ? (
      (Array.isArray(cudnn9.installations)
        ? cudnn9.installations.find((item) => item.cudaMajor === 12 || item.cudaMajor === null)
        : null)
      || (cudnn9.cudaMajor === 12 || cudnn9.cudaMajor === null ? cudnn9 : null)
    )
    : null;

  // 1. Speakrs (Speaker ID): driver-only PTX JIT (no Toolkit or cuDNN required)
  let speakrs;
  if (!hasDriver) {
    speakrs = {
      ready: false,
      status: 'unavailable',
      code: 'NO_NVIDIA_DRIVER',
      label: 'Speaker ID',
      reason: 'Requires an NVIDIA GPU and driver.',
      guidance: 'Recording and CPU transcription remain ready without an NVIDIA GPU.',
      binDirs: [],
    };
  } else if (!driverSupportsCuda12) {
    speakrs = {
      ready: false,
      status: 'driver_too_old',
      code: 'DRIVER_TOO_OLD',
      label: 'Speaker ID',
      reason: `NVIDIA driver ${driver.driverVersion || 'installed'} is too old for CUDA 12 acceleration.`,
      guidance: `Update your NVIDIA driver to ${CUDA_DRIVER_MIN_VERSIONS.cuda12} or newer from NVIDIA.`,
      binDirs: [],
    };
  } else {
    speakrs = {
      ready: true,
      status: 'ready',
      code: 'READY',
      label: 'Speaker ID',
      reason: 'Ready (uses NVIDIA driver directly; no CUDA Toolkit required).',
      guidance: '',
      binDirs: [],
    };
  }

  // 2. llama.cpp (Summaries & Chat): driver + compatible CUDA 12 OR CUDA 13 Toolkit
  let llamaCpp;
  if (!hasDriver) {
    llamaCpp = {
      ready: false,
      status: 'unavailable',
      code: 'NO_NVIDIA_DRIVER',
      label: 'Summaries & Chat',
      reason: 'Requires an NVIDIA GPU, driver, and CUDA Toolkit.',
      guidance: 'Recording and CPU transcription remain ready without an NVIDIA GPU.',
      cudaMajor: null,
      cudaVersion: null,
      binDirs: [],
    };
  } else if (cuda12 && driverSupportsCuda12) {
    llamaCpp = {
      ready: true,
      status: 'ready',
      code: 'READY',
      label: 'Summaries & Chat',
      reason: `Ready with NVIDIA CUDA ${cuda12.version} Toolkit.`,
      guidance: '',
      cudaMajor: 12,
      cudaVersion: cuda12.version,
      binDirs: [cuda12.binDir],
    };
  } else if (cuda13 && driverSupportsCuda13) {
    llamaCpp = {
      ready: true,
      status: 'ready',
      code: 'READY',
      label: 'Summaries & Chat',
      reason: `Ready with NVIDIA CUDA ${cuda13.version} Toolkit.`,
      guidance: '',
      cudaMajor: 13,
      cudaVersion: cuda13.version,
      binDirs: [cuda13.binDir],
    };
  } else if (cuda12 && !driverSupportsCuda12) {
    llamaCpp = {
      ready: false,
      status: 'driver_too_old',
      code: 'DRIVER_TOO_OLD',
      label: 'Summaries & Chat',
      reason: `CUDA ${cuda12.version} Toolkit is installed, but NVIDIA driver ${driver.driverVersion || 'detected'} does not support CUDA 12.`,
      guidance: `Update your NVIDIA driver to ${CUDA_DRIVER_MIN_VERSIONS.cuda12} or newer, then click Re-check.`,
      cudaMajor: null,
      cudaVersion: null,
      binDirs: [],
    };
  } else if (cuda13 && !driverSupportsCuda13) {
    llamaCpp = {
      ready: false,
      status: 'driver_too_old',
      code: 'DRIVER_TOO_OLD',
      label: 'Summaries & Chat',
      reason: `CUDA ${cuda13.version} Toolkit is installed, but NVIDIA driver ${driver.driverVersion || 'detected'} does not support CUDA 13.`,
      guidance: `Update your NVIDIA driver to ${CUDA_DRIVER_MIN_VERSIONS.cuda13} or newer (or install CUDA 12 Toolkit), then click Re-check.`,
      cudaMajor: null,
      cudaVersion: null,
      binDirs: [],
    };
  } else if (!driverSupportsCuda12) {
    llamaCpp = {
      ready: false,
      status: 'driver_too_old',
      code: 'DRIVER_TOO_OLD',
      label: 'Summaries & Chat',
      reason: `NVIDIA driver ${driver.driverVersion || 'detected'} is too old for CUDA 12.`,
      guidance: `Update your NVIDIA driver to ${CUDA_DRIVER_MIN_VERSIONS.cuda12} or newer and install NVIDIA CUDA 12 Toolkit.`,
      cudaMajor: null,
      cudaVersion: null,
      binDirs: [],
    };
  } else {
    llamaCpp = {
      ready: false,
      status: 'missing_cuda_toolkit',
      code: 'MISSING_CUDA_TOOLKIT',
      label: 'Summaries & Chat',
      reason: 'NVIDIA CUDA Toolkit (12.x or 13.x) was not detected.',
      guidance: 'Install NVIDIA CUDA 12 Toolkit (recommended for all GPU features) or CUDA 13 Toolkit, then click Re-check.',
      cudaMajor: null,
      cudaVersion: null,
      binDirs: [],
    };
  }

  // 3 & 4. Whisper GPU and Parakeet GPU: driver + CUDA 12 Toolkit + cuDNN 9 (fail closed on CUDA 13-only or missing cuDNN 9)
  const buildCuda12CudnnBackend = (label, shortName) => {
    if (!hasDriver) {
      return {
        ready: false,
        status: 'unavailable',
        code: 'NO_NVIDIA_DRIVER',
        label,
        reason: 'Requires an NVIDIA GPU, CUDA 12 Toolkit, and cuDNN 9.',
        guidance: 'CPU transcription remains ready without an NVIDIA GPU.',
        cudaMajor: null,
        cudaVersion: null,
        cudnnVersion: null,
        binDirs: [],
      };
    }
    if (!driverSupportsCuda12) {
      return {
        ready: false,
        status: 'driver_too_old',
        code: 'DRIVER_TOO_OLD',
        label,
        reason: `NVIDIA driver ${driver.driverVersion || 'detected'} is too old for CUDA 12.`,
        guidance: `Update your NVIDIA driver to ${CUDA_DRIVER_MIN_VERSIONS.cuda12} or newer, then click Re-check.`,
        cudaMajor: null,
        cudaVersion: null,
        cudnnVersion: null,
        binDirs: [],
      };
    }
    if (!cuda12 && cuda13) {
      const needsCudnn = !cudnn9ForCuda12;
      return {
        ready: false,
        status: 'incompatible_cuda_major',
        code: needsCudnn ? 'CUDA_12_AND_CUDNN_9_REQUIRED' : 'CUDA_12_REQUIRED',
        label,
        reason: needsCudnn
          ? `CUDA ${cuda13.version} Toolkit was detected, but ${shortName} requires CUDA 12 Toolkit and cuDNN 9.`
          : `CUDA ${cuda13.version} Toolkit was detected, but ${shortName} requires CUDA 12 Toolkit.`,
        guidance: needsCudnn
          ? 'Install NVIDIA CUDA 12 Toolkit alongside CUDA 13 and NVIDIA cuDNN 9 for CUDA 12, then click Re-check.'
          : 'Install NVIDIA CUDA 12 Toolkit alongside CUDA 13, then click Re-check.',
        cudaMajor: null,
        cudaVersion: null,
        cudnnVersion: cudnn9ForCuda12 ? cudnn9ForCuda12.version : null,
        binDirs: [],
      };
    }
    if (!cuda12) {
      const needsCudnn = !cudnn9ForCuda12;
      return {
        ready: false,
        status: 'missing_cuda_toolkit',
        code: needsCudnn ? 'MISSING_CUDA_12_AND_CUDNN_9' : 'MISSING_CUDA_12',
        label,
        reason: needsCudnn
          ? 'NVIDIA CUDA 12 Toolkit and cuDNN 9 were not detected.'
          : 'NVIDIA CUDA 12 Toolkit was not detected.',
        guidance: needsCudnn
          ? 'Install NVIDIA CUDA 12 Toolkit and NVIDIA cuDNN 9 from NVIDIA, then click Re-check.'
          : 'Install NVIDIA CUDA 12 Toolkit from NVIDIA, then click Re-check.',
        cudaMajor: null,
        cudaVersion: null,
        cudnnVersion: cudnn9ForCuda12 ? cudnn9ForCuda12.version : null,
        binDirs: [],
      };
    }
    if (!cudnn9ForCuda12) {
      return {
        ready: false,
        status: 'missing_cudnn',
        code: 'MISSING_CUDNN_9',
        label,
        reason: `CUDA ${cuda12.version} Toolkit detected, but NVIDIA cuDNN 9 (cudnn64_9.dll and cudnn_ops64_9.dll) was not found.`,
        guidance: 'Install NVIDIA cuDNN 9 for CUDA 12 from NVIDIA, then click Re-check.',
        cudaMajor: 12,
        cudaVersion: cuda12.version,
        cudnnVersion: null,
        binDirs: [],
      };
    }

    const binDirs = uniqueOrderedDirs([cuda12.binDir, cudnn9ForCuda12.binDir]);
    return {
      ready: true,
      status: 'ready',
      code: 'READY',
      label,
      reason: `Ready with CUDA ${cuda12.version} and cuDNN ${cudnn9ForCuda12.version}.`,
      guidance: '',
      cudaMajor: 12,
      cudaVersion: cuda12.version,
      cudnnVersion: cudnn9ForCuda12.version,
      binDirs,
    };
  };

  const whisperGpu = buildCuda12CudnnBackend('GPU Transcription (Whisper)', 'GPU Whisper');
  const parakeetGpu = buildCuda12CudnnBackend('Parakeet GPU Transcription', 'Parakeet GPU');

  let overallStatus = 'cpu_only';
  if (!hasDriver) {
    overallStatus = 'cpu_only';
  } else if (speakrs.ready && llamaCpp.ready && whisperGpu.ready && parakeetGpu.ready) {
    overallStatus = 'ready';
  } else if (!driverSupportsCuda12 || (!llamaCpp.ready && llamaCpp.status === 'driver_too_old')) {
    overallStatus = 'driver_too_old';
  } else if (speakrs.ready || llamaCpp.ready) {
    overallStatus = 'partial';
  } else {
    overallStatus = 'missing_components';
  }

  return {
    backends: {
      recording,
      whisperCpu,
      speakrs,
      llamaCpp,
      whisperGpu,
      parakeetGpu,
    },
    dllSearchDirs: whisperGpu.ready ? [...whisperGpu.binDirs] : [],
    llamaDllSearchDirs: llamaCpp.ready ? [...llamaCpp.binDirs] : [],
    overallStatus,
  };
}

function detectWindowsSystemCuda({
  platform = process.platform,
  env = process.env,
  fsModule = fs,
  pathModule = path,
  execFileSyncFn = defaultExecFileSync,
  hostPlatform = process.platform,
} = {}) {
  const checkedAt = Date.now();

  if (platform !== 'win32') {
    const evaluated = evaluateWindowsSystemCudaBackends({ active: false });
    return {
      active: false,
      platform,
      checkedAt,
      driver: {
        available: false,
        gpuName: null,
        driverVersion: null,
        maxCudaVersion: null,
        maxCudaMajor: null,
        maxCudaMinor: null,
        nvidiaSmiPath: null,
      },
      toolkits: [],
      cuda12: null,
      cuda13: null,
      cudnn9: {
        found: false,
        version: null,
        binDir: null,
        dllPath: null,
        cudaMajor: null,
        installations: [],
      },
      ...evaluated,
      downloadUrls: NVIDIA_OFFICIAL_URLS,
    };
  }

  const driver = probeWindowsNvidiaDriver({
    platform,
    env,
    fsModule,
    pathModule,
    execFileSyncFn,
    hostPlatform,
  });

  const { toolkits, cuda12, cuda13 } = discoverWindowsCudaToolkits({
    platform,
    env,
    fsModule,
    pathModule,
    execFileSyncFn,
    hostPlatform,
  });

  const cudnn9 = discoverWindowsCudnn9({
    platform,
    env,
    toolkits,
    fsModule,
    pathModule,
    hostPlatform,
  });

  const evaluated = evaluateWindowsSystemCudaBackends({
    driver,
    cuda12,
    cuda13,
    cudnn9,
    active: true,
  });

  return {
    active: true,
    platform: 'win32',
    checkedAt,
    driver,
    toolkits,
    cuda12,
    cuda13,
    cudnn9,
    ...evaluated,
    downloadUrls: NVIDIA_OFFICIAL_URLS,
  };
}

module.exports = {
  NVIDIA_OFFICIAL_URLS,
  CUDA_DRIVER_MIN_VERSIONS,
  isSafeAbsoluteSystemPath,
  verifyRegularNonSymlinkDirectory,
  verifyRegularNonSymlinkFile,
  probeWindowsNvidiaDriver,
  discoverWindowsCudaToolkits,
  discoverWindowsCudnn9,
  evaluateWindowsSystemCudaBackends,
  detectWindowsSystemCuda,
};
