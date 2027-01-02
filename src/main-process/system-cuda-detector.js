'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync: defaultExecFileSync } = require('child_process');
const { readCudnnPeCudaMajor } = require('./store-llama-cuda');
const { MICROSOFT_STORE_ADVICE } = require('../renderer/app-repair-helpers');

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
// A GPU that sleeps, or a busy start of Windows, can need more than a few seconds.
const NVIDIA_SMI_TIMEOUT_MS = 10000;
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
  const match = String(output || '').match(/CUDA(?:[ \t]+UMD)?[ \t]+Version:[ \t]*(\d+)\.(\d+)/i);
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || major <= 0) {
    return null;
  }
  return {
    version: `${major}.${minor}`,
    major,
    minor,
  };
}

function parseComputeCapabilities(raw) {
  return String(raw || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d+\.\d+$/.test(line));
}

function parseComputeCapability(raw) {
  const list = parseComputeCapabilities(raw);
  return list.length > 0 ? list[0] : null;
}

function parseNvidiaSmiCsvLines(output) {
  const lines = String(output || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const gpus = [];
  for (const line of lines) {
    if (/nvidia-smi has failed/i.test(line)) {
      continue;
    }
    const parts = line.split(',').map((part) => part.trim());
    if (parts.length >= 2 && parts[0] && parts[1] && parseVersionTuple(parts[1]) !== null) {
      const computeCapability = parts.length >= 3 && /^\d+\.\d+$/.test(parts[2]) ? parts[2] : null;
      gpus.push({
        gpuName: parts[0],
        driverVersion: parts[1],
        computeCapability,
      });
    }
  }
  return gpus;
}

function parseNvidiaSmiCsvLine(output) {
  const gpus = parseNvidiaSmiCsvLines(output);
  return gpus.length > 0 ? gpus[0] : null;
}

function selectPreferredWindowsNvidiaGpu(gpus = []) {
  if (!Array.isArray(gpus) || gpus.length === 0) {
    return null;
  }
  let best = gpus[0];
  let bestCap = best.computeCapability != null ? Number(best.computeCapability) : Number.NEGATIVE_INFINITY;
  for (let i = 1; i < gpus.length; i += 1) {
    const candidate = gpus[i];
    const cap = candidate.computeCapability != null ? Number(candidate.computeCapability) : Number.NEGATIVE_INFINITY;
    if (Number.isFinite(cap) && (!Number.isFinite(bestCap) || cap > bestCap)) {
      best = candidate;
      bestCap = cap;
    }
  }
  return best;
}

/** Why the GPU could not be read, or null when nvidia-smi itself says that there is none. */
function describeNvidiaSmiFailure(error) {
  if (/no devices were found/i.test(String((error && error.stdout) || ''))) return null;
  if (error && error.code === 'ETIMEDOUT') return 'nvidia-smi did not answer in time.';
  const exitStatus = error && Number.isInteger(error.status) ? ` with code ${error.status}` : '';
  return `nvidia-smi failed${exitStatus}.`;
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
    computeCapability: null,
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
    timeout: NVIDIA_SMI_TIMEOUT_MS,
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
  } catch (error) {
    const probeError = describeNvidiaSmiFailure(error);
    return probeError ? { ...empty, probeError } : empty;
  }

  const parsedGpus = parseNvidiaSmiCsvLines(csvOutput);
  if (parsedGpus.length === 0) {
    return empty;
  }

  if (parsedGpus.some((gpu) => !gpu.computeCapability)) {
    try {
      const ccOutput = String(execFileSyncFn(
        verifiedExecutable,
        ['--query-gpu=compute_cap', '--format=csv,noheader'],
        execOpts,
      ) || '');
      const caps = parseComputeCapabilities(ccOutput);
      for (let i = 0; i < parsedGpus.length; i += 1) {
        if (!parsedGpus[i].computeCapability && caps[i]) {
          parsedGpus[i].computeCapability = caps[i];
        }
      }
    } catch (_error) {
      // Leave computeCapability null if nvidia-smi does not support compute_cap.
    }
  }

  const parsedCsv = selectPreferredWindowsNvidiaGpu(parsedGpus);
  if (!parsedCsv || !parsedCsv.gpuName) {
    return empty;
  }
  const computeCapability = parsedCsv.computeCapability || null;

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
    computeCapability,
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
  const match = String(candidateDir || '').match(/[\\/]v(9(?:\.\d+)*)(?:[\\/]|$)/i);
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
    // Prefer CUDA 13 versioned subdirectories inside bin\ (e.g. bin\13.5, bin\13.0)
    if (typeof fsModule.readdirSync === 'function') {
      try {
        const subEntries = fsModule.readdirSync(binDir);
        const versionedSubdirs = subEntries
          .filter((name) => /^(12|13)(?:\.\d+)?$/i.test(name))
          .map((name) => ({ name, tuple: parseVersionTuple(name) }))
          .sort((a, b) => {
            // Prefer CUDA 13 subdirs first (newest minor first), then CUDA 12
            if (a.tuple && b.tuple && a.tuple.major !== b.tuple.major) {
              return a.tuple.major === 13 ? -1 : 1;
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

  // 3. Discovered CUDA Toolkits' bin directories (CUDA 13 first, then CUDA 12)
  const orderedToolkits = [...(Array.isArray(toolkits) ? toolkits : [])].sort((a, b) => {
    if (a.major !== b.major) return a.major === 13 ? -1 : 1;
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
    let detectedCudaMajor = parseCudnnTargetCudaMajor(dirCheck.path, candidate.fallbackCudaMajor);
    let peVerificationReason = null;
    if (detectedCudaMajor === null) {
      // Flat bin\ directory (no bin\12 or bin\13 subdir): inspect PE import
      // tables of cudnn64_9.dll, cudnn_ops64_9.dll, and any present split
      // cuDNN 9 sibling DLLs so a CUDA 12 cuDNN 9 build unpacked into a flat
      // directory cannot pass CUDA 13 admission while split CUDA 13 builds that
      // statically import CUDA/NVRTC in graph/engine DLLs are recognized (H-8).
      const peCandidatePaths = [dllCheck.path, opsCheck.path];
      for (const siblingName of [
        'cudnn_graph64_9.dll',
        'cudnn_engines_runtime_compiled64_9.dll',
        'cudnn_cnn64_9.dll',
        'cudnn_adv64_9.dll',
      ]) {
        const siblingCheck = verifyRegularNonSymlinkFile(pathModule.join(dirCheck.path, siblingName), {
          fsModule,
          pathModule,
          hostPlatform,
          containingDir: dirCheck.path,
        });
        if (siblingCheck.ok) {
          peCandidatePaths.push(siblingCheck.path);
        }
      }
      const peCheck = readCudnnPeCudaMajor(peCandidatePaths, fsModule);
      if (peCheck.ok) {
        detectedCudaMajor = peCheck.cudaMajor;
      } else {
        peVerificationReason = peCheck.reason;
      }
    }
    installations.push({
      version: parseCudnnVersionFromPath(dirCheck.path),
      binDir: dirCheck.path,
      resolvedBinDir: dirCheck.resolvedPath,
      dllPath: dllCheck.path,
      opsDllPath: opsCheck.path,
      cudaMajor: detectedCudaMajor,
      ...(peVerificationReason ? { peVerificationReason } : {}),
      source: candidate.source,
    });
  }

  // Select verified CUDA 13 cuDNN 9 installation first; unverified flat
  // installations (cudaMajor: null) are kept for diagnostics but never admitted
  // for CUDA 13.
  const preferred = installations.find((item) => item.cudaMajor === 13)
    || installations.find((item) => item.cudaMajor === 12)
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
  llamaCudaMajor = null,
  active = true,
} = {}) {
  const recording = {
    ready: true,
    status: 'ready',
    code: 'READY',
    label: 'Recording',
    reason: 'Ready on this computer.',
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
        speakrs: inactiveGpu('Speaker Identification'),
        llamaCpp: inactiveGpu('Summaries & Chat'),
        parakeetGpu: inactiveGpu('Parakeet GPU Transcription'),
      },
      dllSearchDirs: [],
      llamaDllSearchDirs: [],
      overallStatus: 'inactive',
    };
  }

  const hasDriver = Boolean(driver && driver.available);
  const computeCapNum = driver && driver.computeCapability != null && driver.computeCapability !== ''
    ? Number(driver.computeCapability)
    : NaN;
  const unsupportedGpu = hasDriver && Number.isFinite(computeCapNum) && computeCapNum < 7.5;
  const driverSupportsCuda12 = isDriverCompatibleWithCudaMajor(driver, 12);
  const driverSupportsCuda13 = isDriverCompatibleWithCudaMajor(driver, 13);

  // 1. Speakrs (Speaker ID): driver-only PTX JIT (no Toolkit or cuDNN required)
  let speakrs;
  if (!hasDriver) {
    speakrs = {
      ready: false,
      status: 'unavailable',
      code: 'NO_NVIDIA_DRIVER',
      label: 'Speaker Identification',
      reason: 'Requires an NVIDIA GPU and driver.',
      guidance: 'Recording and CPU (int8) transcription do not need an NVIDIA GPU.',
      binDirs: [],
    };
  } else if (unsupportedGpu) {
    speakrs = {
      ready: false,
      status: 'unsupported_gpu',
      code: 'UNSUPPORTED_GPU',
      label: 'Speaker Identification',
      reason: `${driver.gpuName || 'This NVIDIA GPU'} (compute capability ${driver.computeCapability}) is older than Turing (7.5) and is not supported.`,
      guidance: 'Recording and CPU (int8) transcription do not need a supported NVIDIA GPU.',
      binDirs: [],
    };
  } else if (!driverSupportsCuda12) {
    speakrs = {
      ready: false,
      status: 'driver_too_old',
      code: 'DRIVER_TOO_OLD',
      label: 'Speaker Identification',
      reason: `NVIDIA driver ${driver.driverVersion || 'installed'} is too old for CUDA 12 acceleration.`,
      guidance: `Update your NVIDIA driver to ${CUDA_DRIVER_MIN_VERSIONS.cuda12} or newer from NVIDIA.`,
      binDirs: [],
    };
  } else {
    speakrs = {
      ready: true,
      status: 'ready',
      code: 'READY',
      label: 'Speaker Identification',
      reason: 'Ready (uses NVIDIA driver directly; no CUDA Toolkit required).',
      guidance: '',
      binDirs: [],
    };
  }

  // The packaged ggml backend fixes the CUDA major independently of the driver.
  const knownLlamaMajor = SUPPORTED_TOOLKIT_MAJORS.includes(llamaCudaMajor);
  const llamaToolkit = llamaCudaMajor === 12 ? cuda12 : cuda13;
  const llamaCpp = {
    ready: false,
    label: 'Summaries & Chat',
    cudaMajor: knownLlamaMajor ? llamaCudaMajor : null,
    cudaVersion: null,
    binDirs: [],
  };
  if (!hasDriver) {
    Object.assign(llamaCpp, {
      status: 'unavailable',
      code: 'NO_NVIDIA_DRIVER',
      reason: 'Requires an NVIDIA GPU, driver, and CUDA Toolkit.',
      guidance: 'Recording and CPU (int8) transcription do not need an NVIDIA GPU.',
    });
  } else if (unsupportedGpu) {
    Object.assign(llamaCpp, {
      status: 'unsupported_gpu',
      code: 'UNSUPPORTED_GPU',
      // Names no CUDA version: the bundled runtime's major can be 12, 13 or unknown here.
      reason: `${driver.gpuName || 'This NVIDIA GPU'} (compute capability ${driver.computeCapability}) is older than Turing (7.5) and is not supported.`,
      guidance: 'Recording and CPU (int8) transcription do not need a supported NVIDIA GPU.',
    });
  } else if (!knownLlamaMajor) {
    Object.assign(llamaCpp, {
      status: 'runtime_unavailable',
      code: 'LLAMA_CUDA_RUNTIME_UNVERIFIED',
      reason: 'Could not identify the CUDA version required by the bundled runtime.',
      guidance: `${MICROSOFT_STORE_ADVICE} Then select Re-check.`,
    });
  } else if (!(llamaCudaMajor === 12 ? driverSupportsCuda12 : driverSupportsCuda13)) {
    Object.assign(llamaCpp, {
      status: 'driver_too_old',
      code: 'DRIVER_TOO_OLD',
      reason: `The bundled runtime requires a driver that supports CUDA ${llamaCudaMajor}.`,
      guidance: `Update your NVIDIA driver to ${CUDA_DRIVER_MIN_VERSIONS[`cuda${llamaCudaMajor}`]} or newer, then select Re-check.`,
    });
  } else if (!llamaToolkit) {
    Object.assign(llamaCpp, {
      status: 'missing_cuda_toolkit',
      code: 'MISSING_CUDA_TOOLKIT',
      reason: `The bundled runtime requires NVIDIA CUDA ${llamaCudaMajor} Toolkit.`,
      guidance: `Install NVIDIA CUDA ${llamaCudaMajor} Toolkit, then select Re-check.`,
    });
  } else {
    Object.assign(llamaCpp, {
      ready: true,
      status: 'ready',
      code: 'READY',
      reason: `Ready with NVIDIA CUDA ${llamaToolkit.version} Toolkit.`,
      guidance: '',
      cudaVersion: llamaToolkit.version,
      binDirs: [llamaToolkit.binDir],
    });
  }

  // 3. Parakeet GPU (H-5/H-8): driver + CUDA 13 Toolkit + verified cuDNN 9 for CUDA 13
  // (fail closed on CUDA 12-only, unverified flat cuDNN 9 with cudaMajor: null,
  // or missing cuDNN 9). onnxruntime-gpu 1.32 is a CUDA 13 build.
  const cudnn9ForMajor = (major) => {
    if (!cudnn9 || !cudnn9.found) return null;
    if (Array.isArray(cudnn9.installations) && cudnn9.installations.length > 0) {
      return cudnn9.installations.find((item) => item && item.cudaMajor === major) || null;
    }
    return cudnn9.cudaMajor === major ? cudnn9 : null;
  };
  const buildCudaCudnnBackend = (label, shortName, major) => {
    const toolkit = major === 12 ? cuda12 : cuda13;
    const otherToolkit = major === 12 ? cuda13 : cuda12;
    const driverSupportsMajor = major === 12 ? driverSupportsCuda12 : driverSupportsCuda13;
    const cudnnForMajor = cudnn9ForMajor(major);
    if (!hasDriver) {
      return {
        ready: false,
        status: 'unavailable',
        code: 'NO_NVIDIA_DRIVER',
        label,
        reason: `Requires an NVIDIA GPU, CUDA ${major} Toolkit, and cuDNN 9.`,
        guidance: 'CPU (int8) transcription does not need an NVIDIA GPU.',
        cudaMajor: null,
        cudaVersion: null,
        cudnnVersion: null,
        binDirs: [],
      };
    }
    if (unsupportedGpu) {
      return {
        ready: false,
        status: 'unsupported_gpu',
        code: 'UNSUPPORTED_GPU',
        label,
        reason: `${driver.gpuName || 'This NVIDIA GPU'} (compute capability ${driver.computeCapability}) is not supported by CUDA ${major} (requires Turing 7.5 or newer).`,
        guidance: 'Transcription can use the CPU (int8).',
        cudaMajor: null,
        cudaVersion: null,
        cudnnVersion: null,
        binDirs: [],
      };
    }
    if (!driverSupportsMajor) {
      return {
        ready: false,
        status: 'driver_too_old',
        code: 'DRIVER_TOO_OLD',
        label,
        reason: `NVIDIA driver ${driver.driverVersion || 'detected'} is too old for CUDA ${major}.`,
        guidance: `Update your NVIDIA driver to ${CUDA_DRIVER_MIN_VERSIONS[`cuda${major}`]} or newer, then click Re-check.`,
        cudaMajor: null,
        cudaVersion: null,
        cudnnVersion: null,
        binDirs: [],
      };
    }
    if (!toolkit && otherToolkit) {
      const needsCudnn = !cudnnForMajor;
      return {
        ready: false,
        status: 'incompatible_cuda_major',
        code: needsCudnn ? `CUDA_${major}_AND_CUDNN_9_REQUIRED` : `CUDA_${major}_REQUIRED`,
        label,
        reason: needsCudnn
          ? `CUDA ${otherToolkit.version} Toolkit was detected, but ${shortName} requires CUDA ${major} Toolkit and cuDNN 9.`
          : `CUDA ${otherToolkit.version} Toolkit was detected, but ${shortName} requires CUDA ${major} Toolkit.`,
        guidance: needsCudnn
          ? `Install NVIDIA CUDA ${major} Toolkit and NVIDIA cuDNN 9 for CUDA ${major}, then click Re-check.`
          : `Install NVIDIA CUDA ${major} Toolkit, then click Re-check.`,
        cudaMajor: null,
        cudaVersion: null,
        cudnnVersion: cudnnForMajor ? cudnnForMajor.version : null,
        binDirs: [],
      };
    }
    if (!toolkit) {
      const needsCudnn = !cudnnForMajor;
      return {
        ready: false,
        status: 'missing_cuda_toolkit',
        code: needsCudnn ? `MISSING_CUDA_${major}_AND_CUDNN_9` : `MISSING_CUDA_${major}`,
        label,
        reason: needsCudnn
          ? `NVIDIA CUDA ${major} Toolkit and cuDNN 9 were not detected.`
          : `NVIDIA CUDA ${major} Toolkit was not detected.`,
        guidance: needsCudnn
          ? `Install NVIDIA CUDA ${major} Toolkit and NVIDIA cuDNN 9 from NVIDIA, then click Re-check.`
          : `Install NVIDIA CUDA ${major} Toolkit from NVIDIA, then click Re-check.`,
        cudaMajor: null,
        cudaVersion: null,
        cudnnVersion: cudnnForMajor ? cudnnForMajor.version : null,
        binDirs: [],
      };
    }
    if (!cudnnForMajor) {
      return {
        ready: false,
        status: 'missing_cudnn',
        code: 'MISSING_CUDNN_9',
        label,
        reason: `CUDA ${toolkit.version} Toolkit detected, but NVIDIA cuDNN 9 (cudnn64_9.dll and cudnn_ops64_9.dll) was not found.`,
        guidance: `Install NVIDIA cuDNN 9 for CUDA ${major} from NVIDIA, then click Re-check.`,
        cudaMajor: major,
        cudaVersion: toolkit.version,
        cudnnVersion: null,
        binDirs: [],
      };
    }

    const binDirs = uniqueOrderedDirs([toolkit.binDir, cudnnForMajor.binDir]);
    return {
      ready: true,
      status: 'ready',
      code: 'READY',
      label,
      reason: `Ready with CUDA ${toolkit.version} and cuDNN ${cudnnForMajor.version}.`,
      guidance: '',
      cudaMajor: major,
      cudaVersion: toolkit.version,
      cudnnVersion: cudnnForMajor.version,
      binDirs,
    };
  };

  const parakeetGpu = buildCudaCudnnBackend('Parakeet GPU Transcription', 'Parakeet GPU', 13);

  let overallStatus = 'cpu_only';
  if (!hasDriver) {
    overallStatus = 'cpu_only';
  } else if (unsupportedGpu) {
    overallStatus = 'unsupported_gpu';
  } else if (speakrs.ready && llamaCpp.ready && parakeetGpu.ready) {
    overallStatus = 'ready';
  } else if (!driverSupportsCuda12
    || (!llamaCpp.ready && llamaCpp.status === 'driver_too_old')
    || (!parakeetGpu.ready && parakeetGpu.status === 'driver_too_old')) {
    overallStatus = 'driver_too_old';
  } else if (speakrs.ready || llamaCpp.ready) {
    overallStatus = 'partial';
  } else {
    overallStatus = 'missing_components';
  }

  return {
    backends: {
      recording,
      speakrs,
      llamaCpp,
      parakeetGpu,
    },
    dllSearchDirs: parakeetGpu.ready ? [...parakeetGpu.binDirs] : [],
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
  llamaCudaMajor = null,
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
    llamaCudaMajor,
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
  isDriverCompatibleWithCudaMajor,
  uniqueOrderedDirs,
};
