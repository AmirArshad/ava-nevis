'use strict';

const childProcess = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const {
  QWEN3_ASR_DEFAULT_MODEL_ID,
  getQwen3AsrModelSpec,
  isCompatibleQwen3AsrRuntimeId,
  resolveQwen3AsrRuntimeSpec,
} = require('./qwen3-asr-catalog');
const { buildClearedHuggingFaceTokenEnv, withoutHuggingFaceEnv } = require('../main-process/transcription-runtime-helpers');
const {
  isPathInsideDirectory,
  resolveExistingRealPath,
} = require('../main-process/path-safety-helpers');

const GIB = 1024 * 1024 * 1024;
const HASH_READ_BUFFER_MAX_BYTES = 4 * 1024 * 1024;
const INSTALL_RECORD = 'install.json';
const UNEXPECTED_RUNTIME_BINARY_RE = /\.(?:exe|dll|so(?:\.[0-9A-Za-z._-]+)?|dylib|pyd)$/i;

// PF_AVX2_INSTRUCTIONS_AVAILABLE = 40 (Win32 kernel32!IsProcessorFeaturePresent)
const WINDOWS_AVX2_CHECK_SCRIPT = 'Add-Type -TypeDefinition \'using System.Runtime.InteropServices; public static class AvaNevisCpu { [DllImport("kernel32.dll")] public static extern bool IsProcessorFeaturePresent(uint feature); }\'; if ([AvaNevisCpu]::IsProcessorFeaturePresent(40)) { Write-Output \'1\' } else { Write-Output \'0\' }';

let cachedSystemAvx2 = null;
let cachedSystemAvx2Promise = null;

// Hashes that transcription jobs matched in this process, by checked folder and file. Never written to disk.
const jobHashEvidence = new Map();

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function resetCpuAvx2Cache() {
  cachedSystemAvx2 = null;
  cachedSystemAvx2Promise = null;
}

function getCachedCpuAvx2Support() {
  return cachedSystemAvx2 === true;
}

function parseLinuxCpuinfoAvx2(content) {
  const text = String(content || '');
  for (const line of text.split(/\r?\n/)) {
    if (!/^flags\s*:/i.test(line)) {
      continue;
    }
    if (/\bavx2\b/i.test(line)) {
      return true;
    }
  }
  return false;
}

/** What the Windows check printed, or null when it is no answer. */
function parseWindowsAvx2Answer(stdout) {
  return { 1: true, 0: false }[String(stdout || '').trim()] ?? null;
}

/**
 * Safely inspect whether the host x64 CPU supports AVX2.
 * Always defaults conservatively to `false` (AVX1-safe legacy binary) on error,
 * timeout, or unknown environments so Ivy Bridge / non-AVX2 CPUs never receive
 * an AVX2 binary. Only an answer that the check gave is kept; after a failure the next call asks again.
 */
function detectCpuAvx2Support({
  platform = process.platform,
  arch = process.arch,
  probe = null,
  fsModule = null,
  execFileSync = null,
} = {}) {
  if (typeof probe === 'function') {
    try {
      return probe({ platform, arch }) === true;
    } catch (_error) {
      return false;
    }
  }
  if (arch !== 'x64') {
    return false;
  }
  const useCache = !fsModule && !execFileSync && platform === process.platform && arch === process.arch;
  if (useCache && cachedSystemAvx2 !== null) {
    return cachedSystemAvx2;
  }

  let supported = null;
  try {
    if (platform === 'linux') {
      const reader = fsModule || fs;
      const cpuinfo = reader.readFileSync('/proc/cpuinfo', 'utf8');
      supported = parseLinuxCpuinfoAvx2(cpuinfo);
    } else if (platform === 'win32') {
      const runner = execFileSync || childProcess.execFileSync;
      const out = runner(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_AVX2_CHECK_SCRIPT],
        {
          encoding: 'utf8',
          timeout: 5000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      supported = parseWindowsAvx2Answer(out);
    }
  } catch (_error) {
    supported = null;
  }

  if (useCache) {
    cachedSystemAvx2 = supported;
  }
  return supported === true;
}

/**
 * Non-blocking host x64 AVX2 probe. Caches the in-flight/resolved promise so
 * Electron's main thread is never blocked by PowerShell startup or file I/O.
 * Always defaults conservatively to `false` (AVX1-safe legacy binary) on error.
 */
async function detectCpuAvx2SupportAsync({
  platform = process.platform,
  arch = process.arch,
  probe = null,
  fsModule = null,
  execFile = null,
} = {}) {
  if (typeof probe === 'function') {
    try {
      return (await probe({ platform, arch })) === true;
    } catch (_error) {
      return false;
    }
  }
  if (arch !== 'x64') {
    return false;
  }
  const useCache = !fsModule && !execFile && platform === process.platform && arch === process.arch;
  if (useCache && cachedSystemAvx2 !== null) {
    return cachedSystemAvx2;
  }
  if (useCache && cachedSystemAvx2Promise) {
    return cachedSystemAvx2Promise;
  }

  const runProbe = async () => {
    let supported = null;
    try {
      if (platform === 'linux') {
        const reader = fsModule || fs;
        if (reader.promises && typeof reader.promises.readFile === 'function') {
          const cpuinfo = await reader.promises.readFile('/proc/cpuinfo', 'utf8');
          supported = parseLinuxCpuinfoAvx2(cpuinfo);
        } else if (typeof reader.readFileSync === 'function') {
          const cpuinfo = reader.readFileSync('/proc/cpuinfo', 'utf8');
          supported = parseLinuxCpuinfoAvx2(cpuinfo);
        }
      } else if (platform === 'win32') {
        const runner = execFile || childProcess.execFile;
        const out = await new Promise((resolve, reject) => {
          runner(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_AVX2_CHECK_SCRIPT],
            {
              encoding: 'utf8',
              timeout: 5000,
              windowsHide: true,
            },
            (error, stdout) => {
              if (error) {
                reject(error);
                return;
              }
              resolve(stdout);
            },
          );
        });
        supported = parseWindowsAvx2Answer(out);
      }
    } catch (_error) {
      supported = null;
    }
    if (useCache) {
      cachedSystemAvx2 = supported;
    }
    return supported === true;
  };

  if (useCache) {
    const promise = runProbe().finally(() => {
      if (cachedSystemAvx2Promise === promise) {
        cachedSystemAvx2Promise = null;
      }
    });
    cachedSystemAvx2Promise = promise;
    return promise;
  }
  return runProbe();
}

function getQwen3AsrModelsRoot(userDataDir) {
  return path.join(userDataDir, 'ai-addons', 'models', 'transcription', 'qwen3-asr');
}

function getQwen3AsrModelDir(userDataDir, modelId, revision) {
  return path.join(getQwen3AsrModelsRoot(userDataDir), String(modelId || ''), String(revision || ''));
}

function getQwen3AsrRuntimesRoot(userDataDir) {
  return path.join(userDataDir, 'ai-addons', 'runtimes', 'qwen3-asr');
}

function getQwen3AsrRuntimeDir(userDataDir, runtimeId) {
  return path.join(getQwen3AsrRuntimesRoot(userDataDir), String(runtimeId || ''));
}

/** True when this runtime is not there, but another version of the same build is: the app was updated since. */
function needsQwen3AsrRepairAfterUpdate(userDataDir, runtimeId, fsModule = fs) {
  try {
    const names = fsModule.readdirSync(getQwen3AsrRuntimesRoot(userDataDir));
    return !names.includes(runtimeId) && names.some((name) => isCompatibleQwen3AsrRuntimeId(name, runtimeId));
  } catch (_error) {
    return false;
  }
}

function getQwen3AsrRuntimeExtractDir(userDataDir, runtimeId) {
  return path.join(getQwen3AsrRuntimeDir(userDataDir, runtimeId), 'extract');
}

function getQwen3AsrRuntimeExecutablePath(userDataDir, runtimeSpec) {
  if (!userDataDir || !runtimeSpec || !runtimeSpec.id || !runtimeSpec.executableRelativePath) {
    return null;
  }
  return path.join(
    getQwen3AsrRuntimeExtractDir(userDataDir, runtimeSpec.id),
    ...String(runtimeSpec.executableRelativePath).split('/'),
  );
}

function getQwen3AsrStagingRoot(userDataDir) {
  return path.join(userDataDir, 'ai-addons', 'staging', 'qwen3-asr');
}

function finitePositiveNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * Evaluate hardware fit for a Qwen3-ASR model variant (`0.6b` or `1.7b`).
 */
function evaluateQwen3AsrDeviceFit({
  modelId = QWEN3_ASR_DEFAULT_MODEL_ID,
  totalRamBytes = null,
  freeRamBytes = null,
  cpuSupportsAvx2 = false,
  hasCuda13 = false,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const spec = getQwen3AsrModelSpec(modelId) || getQwen3AsrModelSpec(QWEN3_ASR_DEFAULT_MODEL_ID);
  const totalRam = finitePositiveNumber(totalRamBytes);
  const freeRam = finitePositiveNumber(freeRamBytes);
  const isMacArm64 = platform === 'darwin' && arch === 'arm64';
  const isX64 = arch === 'x64';
  const cudaReady = hasCuda13 === true && !isMacArm64;

  // Determine which model to recommend on this machine.
  let recommendedModelId = QWEN3_ASR_DEFAULT_MODEL_ID;
  if (cudaReady) {
    recommendedModelId = 'qwen3-asr-1.7b';
  } else if (isMacArm64 && totalRam !== null && totalRam >= 15 * GIB) {
    recommendedModelId = 'qwen3-asr-1.7b';
  } else if (isX64 && cpuSupportsAvx2 === true && totalRam !== null && totalRam >= 15 * GIB) {
    recommendedModelId = 'qwen3-asr-1.7b';
  }

  if (spec.id === 'qwen3-asr-0.6b') {
    if (totalRam !== null && totalRam < 3.5 * GIB) {
      return {
        status: 'needs_more_memory',
        recommendedModelId: QWEN3_ASR_DEFAULT_MODEL_ID,
        hardBlocked: true,
        reason: 'Qwen3-ASR 0.6B requires at least 4 GB of system memory.',
      };
    }
    if (freeRam !== null && freeRam < spec.estimatedWorkingRamBytes) {
      return {
        status: 'tight',
        recommendedModelId: QWEN3_ASR_DEFAULT_MODEL_ID,
        hardBlocked: false,
        reason: 'Available memory is low. Close other applications if transcription slows down.',
      };
    }
    return {
      status: 'fits',
      recommendedModelId,
      hardBlocked: false,
      reason: null,
    };
  }

  // qwen3-asr-1.7b
  if (cudaReady) {
    return {
      status: 'fits',
      recommendedModelId: 'qwen3-asr-1.7b',
      hardBlocked: false,
      reason: null,
    };
  }

  if (isMacArm64) {
    if (totalRam !== null && totalRam <= 8.5 * GIB) {
      return {
        status: 'needs_more_memory',
        recommendedModelId: QWEN3_ASR_DEFAULT_MODEL_ID,
        hardBlocked: true,
        reason: 'Qwen3-ASR 1.7B needs more than 8 GB of unified memory. Use Qwen3-ASR 0.6B instead.',
      };
    }
    if (totalRam !== null && totalRam < 12 * GIB) {
      return {
        status: 'tight',
        recommendedModelId: QWEN3_ASR_DEFAULT_MODEL_ID,
        hardBlocked: false,
        reason: 'Memory is tight for Qwen3-ASR 1.7B. Qwen3-ASR 0.6B is recommended for faster performance.',
      };
    }
    return {
      status: 'fits',
      recommendedModelId: 'qwen3-asr-1.7b',
      hardBlocked: false,
      reason: null,
    };
  }

  // CPU path on Windows/Linux without CUDA 13
  if (totalRam !== null && totalRam <= 8.5 * GIB) {
    return {
      status: 'needs_more_memory',
      recommendedModelId: QWEN3_ASR_DEFAULT_MODEL_ID,
      hardBlocked: true,
      reason: 'Qwen3-ASR 1.7B needs more than 8 GB of RAM on CPU (or an NVIDIA CUDA 13 GPU). Use Qwen3-ASR 0.6B instead.',
    };
  }
  if (totalRam !== null && totalRam <= 9 * GIB) {
    return {
      status: 'needs_more_memory',
      recommendedModelId: QWEN3_ASR_DEFAULT_MODEL_ID,
      hardBlocked: false,
      reason: 'Qwen3-ASR 1.7B uses around 4 GB of working memory on CPU and may cause heavy paging on this machine. Qwen3-ASR 0.6B is recommended.',
    };
  }
  if (isX64 && cpuSupportsAvx2 !== true) {
    return {
      status: 'tight',
      recommendedModelId: QWEN3_ASR_DEFAULT_MODEL_ID,
      hardBlocked: false,
      reason: 'This CPU does not support AVX2. Qwen3-ASR 1.7B will run slowly on CPU; Qwen3-ASR 0.6B is recommended.',
    };
  }
  if (totalRam !== null && totalRam < 12 * GIB) {
    return {
      status: 'tight',
      recommendedModelId: QWEN3_ASR_DEFAULT_MODEL_ID,
      hardBlocked: false,
      reason: 'System memory is below the recommended 16 GB for Qwen3-ASR 1.7B on CPU. Qwen3-ASR 0.6B is recommended.',
    };
  }
  if (freeRam !== null && freeRam < 4.5 * GIB) {
    return {
      status: 'tight',
      recommendedModelId: QWEN3_ASR_DEFAULT_MODEL_ID,
      hardBlocked: false,
      reason: 'Free system memory is currently low for Qwen3-ASR 1.7B on CPU.',
    };
  }
  return {
    status: 'fits',
    recommendedModelId,
    hardBlocked: false,
    reason: null,
  };
}

/**
 * Resolve runtime and device admission.
 * Explicit `cuda` requests NEVER silently fall back to CPU.
 */
function resolveQwen3AsrDeviceAdmission({
  requestedDevice = null,
  platform = process.platform,
  arch = process.arch,
  hasCuda13 = false,
  cpuSupportsAvx2 = false,
} = {}) {
  const normalizedPlatform = String(platform || '').trim().toLowerCase();
  const normalizedArch = String(arch || '').trim().toLowerCase();
  const rawDevice = requestedDevice == null ? '' : String(requestedDevice).trim().toLowerCase();
  const normalizedDevice = rawDevice === 'mps' ? 'metal' : rawDevice;

  if (normalizedDevice === 'cuda') {
    if ((normalizedPlatform !== 'win32' && normalizedPlatform !== 'linux') || normalizedArch !== 'x64') {
      return {
        ok: false,
        code: 'QWEN3_ASR_GPU_UNAVAILABLE',
        message: 'Qwen3-ASR CUDA acceleration is only available on Windows and Linux x64.',
      };
    }
    if (hasCuda13 !== true) {
      return {
        ok: false,
        code: 'QWEN3_ASR_GPU_UNAVAILABLE',
        message: 'Qwen3-ASR CUDA acceleration requires an NVIDIA GPU with CUDA 13. CPU is not substituted for an explicit GPU request.',
      };
    }
    const resolved = resolveQwen3AsrRuntimeSpec({
      platform: normalizedPlatform,
      arch: normalizedArch,
      device: 'cuda',
      cpuSupportsAvx2,
    });
    return resolved.ok
      ? { ok: true, device: 'cuda', runtime: resolved.runtime }
      : resolved;
  }

  if (normalizedDevice === 'metal') {
    if (normalizedPlatform !== 'darwin' || normalizedArch !== 'arm64') {
      return {
        ok: false,
        code: 'QWEN3_ASR_GPU_UNAVAILABLE',
        message: 'Qwen3-ASR Metal acceleration is only available on Apple Silicon macOS.',
      };
    }
    const resolved = resolveQwen3AsrRuntimeSpec({
      platform: normalizedPlatform,
      arch: normalizedArch,
      device: 'metal',
      cpuSupportsAvx2,
    });
    return resolved.ok
      ? { ok: true, device: 'metal', runtime: resolved.runtime }
      : resolved;
  }

  if (normalizedDevice === 'cpu') {
    const resolved = resolveQwen3AsrRuntimeSpec({
      platform: normalizedPlatform,
      arch: normalizedArch,
      device: 'cpu',
      cpuSupportsAvx2,
    });
    return resolved.ok
      ? { ok: true, device: 'cpu', runtime: resolved.runtime }
      : resolved;
  }

  if (normalizedDevice) {
    return {
      ok: false,
      code: 'QWEN3_ASR_SELECTION_UNAVAILABLE',
      message: `Unsupported Qwen3-ASR device "${rawDevice}".`,
    };
  }

  // Automatic device selection when caller did not specify a device.
  const autoDevice = (normalizedPlatform === 'darwin' && normalizedArch === 'arm64')
    ? 'metal'
    : (hasCuda13 === true ? 'cuda' : 'cpu');
  const resolved = resolveQwen3AsrRuntimeSpec({
    platform: normalizedPlatform,
    arch: normalizedArch,
    device: autoDevice,
    cpuSupportsAvx2,
  });
  return resolved.ok
    ? { ok: true, device: resolved.device, runtime: resolved.runtime }
    : resolved;
}

async function hashFileSha256Native(filePath, cancelSignal = null) {
  if (cancelSignal && cancelSignal.aborted) {
    throw fail('AI_ADDON_SETUP_CANCELLED', 'Qwen3-ASR verification was cancelled.');
  }
  const fh = await fs.promises.open(filePath, fs.constants.O_RDONLY);
  try {
    if (cancelSignal && cancelSignal.aborted) {
      throw fail('AI_ADDON_SETUP_CANCELLED', 'Qwen3-ASR verification was cancelled.');
    }
    const stat = await fh.stat();
    if (stat.size <= HASH_READ_BUFFER_MAX_BYTES) {
      const options = cancelSignal ? { signal: cancelSignal } : undefined;
      const data = await fh.readFile(options);
      if (cancelSignal && cancelSignal.aborted) {
        throw fail('AI_ADDON_SETUP_CANCELLED', 'Qwen3-ASR verification was cancelled.');
      }
      return crypto.createHash('sha256').update(data).digest('hex');
    }
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(HASH_READ_BUFFER_MAX_BYTES);
    while (true) {
      if (cancelSignal && cancelSignal.aborted) {
        throw fail('AI_ADDON_SETUP_CANCELLED', 'Qwen3-ASR verification was cancelled.');
      }
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) {
        break;
      }
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) {
      throw fail('AI_ADDON_SETUP_CANCELLED', 'Qwen3-ASR verification was cancelled.');
    }
    throw error;
  } finally {
    await fh.close();
  }
}

async function hashFileSha256(filePath, fsModule = fs, cancelSignal = null) {
  if (cancelSignal && cancelSignal.aborted) {
    throw fail('AI_ADDON_SETUP_CANCELLED', 'Qwen3-ASR verification was cancelled.');
  }
  if (fsModule === fs) {
    return hashFileSha256Native(filePath, cancelSignal);
  }
  if (typeof fsModule.createReadStream === 'function') {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fsModule.createReadStream(filePath);
      let settled = false;
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        fn(val);
      };
      stream.on('data', (chunk) => { if (!settled) hash.update(chunk); });
      stream.on('error', (err) => finish(reject, err));
      stream.once('end', () => finish(resolve, hash.digest('hex')));
    });
  }
  const data = fsModule.readFileSync(filePath);
  return crypto.createHash('sha256').update(data).digest('hex');
}

function comparableRealPath(targetPath) {
  const normalized = path.normalize(String(targetPath || ''));
  return (process.platform === 'win32' || process.platform === 'darwin')
    ? normalized.toLowerCase()
    : normalized;
}

/**
 * Strict ancestor-aware path jail: checks every existing ancestor segment from
 * `rootDir` down to `targetPath` and rejects any symbolic link, junction, or
 * path escape outside `rootDir`.
 */
function assertSafePathInsideRoot(
  rootDir,
  targetPath,
  {
    fsModule = fs,
    code = 'QWEN3_ASR_PATH_UNSAFE',
    expectDirectory = false,
  } = {},
) {
  if (!rootDir || typeof rootDir !== 'string' || !targetPath || typeof targetPath !== 'string') {
    throw fail(code, 'Path jail requires valid root and target paths.');
  }
  const lstatSync = fsModule.lstatSync || fs.lstatSync;
  const realRoot = resolveExistingRealPath(rootDir, fsModule);
  if (!realRoot) {
    throw fail(code, 'Allowed root directory does not exist.');
  }
  const rootStat = (fsModule.statSync || lstatSync)(realRoot);
  if (!rootStat || (typeof rootStat.isDirectory === 'function' && !rootStat.isDirectory())) {
    throw fail(code, 'Allowed root path is not a directory.');
  }

  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === '') {
    return { exists: true, resolvedTarget: realRoot, realRoot };
  }
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw fail(code, 'Path escapes allowed root directory.');
  }

  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = realRoot;
  let exists = true;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    cursor = path.join(cursor, segment);
    let stat = null;
    try {
      stat = lstatSync(cursor);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        exists = false;
        for (let j = i + 1; j < segments.length; j += 1) {
          cursor = path.join(cursor, segments[j]);
        }
        break;
      }
      throw fail(code, `Unable to inspect path segment: ${(error && error.message) || error}`);
    }
    if (!stat || (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink())) {
      throw fail(code, 'Refusing to traverse a symbolic link or junction.');
    }
    const isLast = i === segments.length - 1;
    if (!isLast || expectDirectory) {
      if (typeof stat.isDirectory === 'function' && !stat.isDirectory()) {
        throw fail(code, 'Expected a regular directory inside Qwen3-ASR jail.');
      }
    }
    const realCursor = resolveExistingRealPath(cursor, fsModule);
    if (!realCursor || !isPathInsideDirectory(realCursor, realRoot)) {
      throw fail(code, 'Resolved path escapes allowed root directory.');
    }
    if (comparableRealPath(realCursor) !== comparableRealPath(cursor)) {
      throw fail(code, 'Refusing to traverse a symbolic link or junction.');
    }
  }
  return { exists, resolvedTarget: cursor, realRoot };
}

function assertRegularNonSymlinkFile(filePath, fsModule, code, label) {
  const lstatSync = fsModule.lstatSync || fsModule.statSync;
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (_error) {
    throw fail(code, `${label} is missing.`);
  }
  if (!stat || (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink())) {
    throw fail(code, `${label} cannot be a symbolic link.`);
  }
  if (typeof stat.isFile === 'function' && !stat.isFile()) {
    throw fail(code, `${label} must be a regular file.`);
  }
  return stat;
}

function scanExtractTreeAndListFiles(rootDir, fsModule, code, label) {
  const readdirSync = fsModule.readdirSync || fs.readdirSync;
  const lstatSync = fsModule.lstatSync || fsModule.statSync;
  const resolvedRoot = path.resolve(rootDir);
  let rootStat;
  try {
    rootStat = lstatSync(resolvedRoot);
  } catch (_error) {
    throw fail(code, `${label} extract directory is missing.`);
  }
  if (!rootStat
    || (typeof rootStat.isSymbolicLink === 'function' && rootStat.isSymbolicLink())
    || (typeof rootStat.isDirectory === 'function' && !rootStat.isDirectory())) {
    throw fail(code, `${label} extract directory cannot be a symbolic link.`);
  }
  const realRoot = resolveExistingRealPath(resolvedRoot, fsModule);
  if (!realRoot || comparableRealPath(realRoot) !== comparableRealPath(resolvedRoot)) {
    throw fail(code, `${label} extract directory cannot traverse a symbolic link or junction.`);
  }

  const foundFiles = [];
  const stack = [resolvedRoot];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink()) {
        throw fail(code, `${label} contains an unexpected symbolic link.`);
      }
      const stat = lstatSync(fullPath);
      if (!stat || (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink())) {
        throw fail(code, `${label} contains an unexpected symbolic link.`);
      }
      const realEntry = resolveExistingRealPath(fullPath, fsModule);
      if (!realEntry || !isPathInsideDirectory(realEntry, realRoot)
        || comparableRealPath(realEntry) !== comparableRealPath(fullPath)) {
        throw fail(code, `${label} contains an unexpected symbolic link or junction.`);
      }
      if (typeof stat.isDirectory === 'function' && stat.isDirectory()) {
        stack.push(fullPath);
      } else if (typeof stat.isFile === 'function' && stat.isFile()) {
        const relPath = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');
        foundFiles.push({ relPath, fullPath, stat });
      } else {
        throw fail(code, `${label} contains an unsupported file entry.`);
      }
    }
  }
  return foundFiles;
}

/**
 * Gives a check the hashes remembered for its folder, or null when the caller did not ask for reuse.
 * A failed check, with or without reuse, forgets the whole folder, so the next job hashes all of it again.
 */
async function withJobHashEvidence(checkedDir, reuseVerifiedHashes, check) {
  const key = path.resolve(String(checkedDir || ''));
  let evidence = null;
  if (reuseVerifiedHashes === true) {
    evidence = jobHashEvidence.get(key) || new Map();
    jobHashEvidence.set(key, evidence);
  }
  try {
    return await check(evidence);
  } catch (error) {
    if (!error || error.code !== 'AI_ADDON_SETUP_CANCELLED') {
      jobHashEvidence.delete(key);
    }
    throw error;
  }
}

function hashFingerprint(stat, sha256) {
  const values = [stat.size, stat.mtimeMs, stat.ctimeMs];
  return values.every(Number.isFinite) ? [...values, sha256].join(':') : null;
}

/**
 * True when the file has the pinned SHA-256. With `evidence`, a file that matched before is not read again
 * while its size and times are the same. `stat` must be taken before this call.
 */
async function fileMatchesSha256(filePath, stat, sha256, { fsModule, cancelSignal, evidence }) {
  if (!evidence) {
    return await hashFileSha256(filePath, fsModule, cancelSignal) === sha256;
  }
  if (cancelSignal && cancelSignal.aborted) {
    throw fail('AI_ADDON_SETUP_CANCELLED', 'Qwen3-ASR verification was cancelled.');
  }
  const fingerprint = hashFingerprint(stat, sha256);
  if (fingerprint && evidence.get(filePath) === fingerprint) {
    return true;
  }
  evidence.delete(filePath);
  if (await hashFileSha256(filePath, fsModule, cancelSignal) !== sha256) {
    return false;
  }
  let after = null;
  try {
    after = (fsModule.lstatSync || fsModule.statSync)(filePath);
  } catch (_error) {
    // The bytes matched. A file that is gone now is only not remembered.
  }
  if (fingerprint && after && hashFingerprint(after, sha256) === fingerprint) {
    evidence.set(filePath, fingerprint);
  }
  return true;
}

/**
 * SHA-256 verification of all pinned model files for a Qwen3-ASR model. Every file is hashed, unless a
 * transcription job sets `reuseVerifiedHashes`.
 */
async function verifyQwen3AsrModelFiles(modelDir, modelSpec, { reuseVerifiedHashes = false, ...options } = {}) {
  return withJobHashEvidence(modelDir, reuseVerifiedHashes, (evidence) => (
    checkQwen3AsrModelFiles(modelDir, modelSpec, { ...options, evidence })
  ));
}

async function checkQwen3AsrModelFiles(modelDir, modelSpec, { fsModule = fs, cancelSignal = null, rootDir = null, evidence }) {
  if (!modelDir || !modelSpec || !Array.isArray(modelSpec.files) || modelSpec.files.length === 0) {
    throw fail('QWEN3_ASR_ARTIFACT_INVALID', 'Qwen3-ASR model specification is incomplete.');
  }
  if (rootDir) {
    const jailCheck = assertSafePathInsideRoot(rootDir, modelDir, {
      fsModule,
      code: 'QWEN3_ASR_ARTIFACT_INVALID',
      expectDirectory: true,
    });
    if (!jailCheck.exists) {
      throw fail('QWEN3_ASR_ARTIFACT_INVALID', `Qwen3-ASR model directory is missing for ${modelSpec.id}.`);
    }
  }
  const resolvedRoot = path.resolve(modelDir);
  if (!fsModule.existsSync(resolvedRoot)) {
    throw fail('QWEN3_ASR_ARTIFACT_INVALID', `Qwen3-ASR model directory is missing for ${modelSpec.id}.`);
  }
  const rootStat = (fsModule.lstatSync || fsModule.statSync)(resolvedRoot);
  if ((typeof rootStat.isSymbolicLink === 'function' && rootStat.isSymbolicLink())
    || (typeof rootStat.isDirectory === 'function' && !rootStat.isDirectory())) {
    throw fail('QWEN3_ASR_ARTIFACT_INVALID', `Qwen3-ASR model directory is invalid for ${modelSpec.id}.`);
  }

  const verified = [];
  for (const file of modelSpec.files) {
    const filePath = path.resolve(resolvedRoot, ...String(file.path).split('/'));
    if (!isPathInsideDirectory(filePath, resolvedRoot)) {
      throw fail('QWEN3_ASR_ARTIFACT_INVALID', `Qwen3-ASR model file path escapes root: ${file.path}.`);
    }
    const fileCheck = assertSafePathInsideRoot(resolvedRoot, filePath, {
      fsModule,
      code: 'QWEN3_ASR_ARTIFACT_INVALID',
    });
    if (!fileCheck.exists) {
      throw fail('QWEN3_ASR_ARTIFACT_INVALID', `Qwen3-ASR model file ${file.path} is missing.`);
    }
    const stat = assertRegularNonSymlinkFile(
      filePath,
      fsModule,
      'QWEN3_ASR_ARTIFACT_INVALID',
      `Qwen3-ASR model file ${file.path}`,
    );
    if (stat.size !== file.sizeBytes) {
      throw fail(
        'QWEN3_ASR_ARTIFACT_INVALID',
        `Qwen3-ASR model file ${file.path} size mismatch (${stat.size} vs ${file.sizeBytes}).`,
      );
    }
    if (!await fileMatchesSha256(filePath, stat, file.sha256, { fsModule, cancelSignal, evidence })) {
      throw fail(
        'QWEN3_ASR_ARTIFACT_INVALID',
        `Qwen3-ASR model file ${file.path} failed SHA-256 verification.`,
      );
    }
    verified.push({ path: file.path, sizeBytes: stat.size, sha256: file.sha256 });
  }
  return { ok: true, modelId: modelSpec.id, files: verified };
}

/**
 * SHA-256 and tree verification of an installed Qwen3-ASR runtime. Every file is hashed, unless a
 * transcription job sets `reuseVerifiedHashes`.
 */
async function verifyQwen3AsrRuntimeFiles(runtimeDir, runtimeSpec, { reuseVerifiedHashes = false, ...options } = {}) {
  return withJobHashEvidence(runtimeDir, reuseVerifiedHashes, (evidence) => (
    checkQwen3AsrRuntimeFiles(runtimeDir, runtimeSpec, { ...options, evidence })
  ));
}

async function checkQwen3AsrRuntimeFiles(runtimeDir, runtimeSpec, { fsModule = fs, cancelSignal = null, rootDir = null, evidence }) {
  if (!runtimeDir || !runtimeSpec || !runtimeSpec.id || !runtimeSpec.executableRelativePath) {
    throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Qwen3-ASR runtime specification is incomplete.');
  }
  if (rootDir) {
    const jailCheck = assertSafePathInsideRoot(rootDir, runtimeDir, {
      fsModule,
      code: 'QWEN3_ASR_RUNTIME_INVALID',
      expectDirectory: true,
    });
    if (!jailCheck.exists) {
      throw fail('QWEN3_ASR_RUNTIME_INVALID', `Qwen3-ASR runtime directory is missing for ${runtimeSpec.id}.`);
    }
  }
  const resolvedRoot = path.resolve(runtimeDir);
  if (!fsModule.existsSync(resolvedRoot)) {
    throw fail('QWEN3_ASR_RUNTIME_INVALID', `Qwen3-ASR runtime directory is missing for ${runtimeSpec.id}.`);
  }
  const rootStat = (fsModule.lstatSync || fsModule.statSync)(resolvedRoot);
  if ((typeof rootStat.isSymbolicLink === 'function' && rootStat.isSymbolicLink())
    || (typeof rootStat.isDirectory === 'function' && !rootStat.isDirectory())) {
    throw fail('QWEN3_ASR_RUNTIME_INVALID', `Qwen3-ASR runtime directory is invalid for ${runtimeSpec.id}.`);
  }

  const extractDir = path.join(resolvedRoot, 'extract');
  const extractCheck = assertSafePathInsideRoot(resolvedRoot, extractDir, {
    fsModule,
    code: 'QWEN3_ASR_RUNTIME_INVALID',
    expectDirectory: true,
  });
  if (!extractCheck.exists) {
    throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Qwen3-ASR runtime extract directory is missing.');
  }
  const foundFiles = scanExtractTreeAndListFiles(
    extractCheck.resolvedTarget,
    fsModule,
    'QWEN3_ASR_RUNTIME_INVALID',
    'Qwen3-ASR runtime',
  );

  const executablePath = path.resolve(extractDir, ...String(runtimeSpec.executableRelativePath).split('/'));
  if (!isPathInsideDirectory(executablePath, extractDir)) {
    throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Qwen3-ASR runtime executable path escapes extract directory.');
  }
  const exeStat = assertRegularNonSymlinkFile(
    executablePath,
    fsModule,
    'QWEN3_ASR_RUNTIME_INVALID',
    'Qwen3-ASR runtime executable',
  );
  if (exeStat.size <= 0) {
    throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Qwen3-ASR runtime executable is empty.');
  }

  // Verify retained archive if present against catalog SHA-256.
  const archivePath = path.join(resolvedRoot, 'archive', runtimeSpec.fileName);
  if (fsModule.existsSync(archivePath)) {
    assertSafePathInsideRoot(resolvedRoot, archivePath, {
      fsModule,
      code: 'QWEN3_ASR_RUNTIME_INVALID',
    });
    const archiveStat = assertRegularNonSymlinkFile(
      archivePath,
      fsModule,
      'QWEN3_ASR_RUNTIME_INVALID',
      'Qwen3-ASR runtime archive',
    );
    if (archiveStat.size !== runtimeSpec.sizeBytes) {
      throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Qwen3-ASR runtime archive size mismatch.');
    }
    if (!await fileMatchesSha256(archivePath, archiveStat, runtimeSpec.sha256, { fsModule, cancelSignal, evidence })) {
      throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Qwen3-ASR runtime archive failed SHA-256 verification.');
    }
  }

  // Verify install record matches pinned runtime identity and re-hash recorded extracted files.
  const installRecordPath = path.join(resolvedRoot, INSTALL_RECORD);
  assertRegularNonSymlinkFile(
    installRecordPath,
    fsModule,
    'QWEN3_ASR_RUNTIME_INVALID',
    'Qwen3-ASR runtime install record',
  );
  let record;
  try {
    record = JSON.parse(fsModule.readFileSync(installRecordPath, 'utf8'));
  } catch (_error) {
    throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Qwen3-ASR runtime install record is unreadable.');
  }
  if (!record
    || record.schemaVersion !== 1
    || record.runtimeId !== runtimeSpec.id
    || record.archiveSha256 !== runtimeSpec.sha256
    || !Array.isArray(record.extractedFiles)
    || record.extractedFiles.length === 0) {
    throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Qwen3-ASR runtime install record does not match the pinned runtime.');
  }

  const recordedRelPaths = new Set();
  for (const entry of record.extractedFiles) {
    if (!entry || typeof entry.path !== 'string' || !/^[a-f0-9]{64}$/.test(String(entry.sha256 || ''))
      || !Number.isInteger(entry.sizeBytes) || entry.sizeBytes < 0) {
      throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Qwen3-ASR runtime install record contains an invalid file hash entry.');
    }
    const normalizedRel = entry.path.replace(/\\/g, '/');
    recordedRelPaths.add(process.platform === 'win32' ? normalizedRel.toLowerCase() : normalizedRel);
  }

  const rows = record.extractedFiles.map((entry) => [entry.path.replace(/\\/g, '/'), entry.sha256]);
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const extractedSha256 = crypto.createHash('sha256').update(JSON.stringify(rows), 'utf8').digest('hex');
  if (!/^[a-f0-9]{64}$/.test(String(runtimeSpec.extractedSha256 || ''))
    || extractedSha256 !== runtimeSpec.extractedSha256) {
    throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Qwen3-ASR runtime extracted file inventory does not match the pinned runtime.');
  }

  // Reject any unexpected executable or shared-library file not present in the recorded manifest inventory.
  for (const found of foundFiles) {
    const key = process.platform === 'win32' ? found.relPath.toLowerCase() : found.relPath;
    if (!recordedRelPaths.has(key) && UNEXPECTED_RUNTIME_BINARY_RE.test(found.relPath)) {
      throw fail(
        'QWEN3_ASR_RUNTIME_INVALID',
        `Qwen3-ASR runtime contains an unexpected executable or shared library: ${found.relPath}.`,
      );
    }
  }

  let sawExecutable = false;
  const expectedRelExe = String(runtimeSpec.executableRelativePath).replace(/\\/g, '/');
  for (const entry of record.extractedFiles) {
    const normalizedRel = entry.path.replace(/\\/g, '/');
    const filePath = path.resolve(extractDir, ...normalizedRel.split('/'));
    if (!isPathInsideDirectory(filePath, extractDir)) {
      throw fail('QWEN3_ASR_RUNTIME_INVALID', `Qwen3-ASR runtime extracted file escapes root: ${entry.path}.`);
    }
    const stat = assertRegularNonSymlinkFile(
      filePath,
      fsModule,
      'QWEN3_ASR_RUNTIME_INVALID',
      `Qwen3-ASR runtime file ${entry.path}`,
    );
    if (stat.size !== entry.sizeBytes) {
      throw fail('QWEN3_ASR_RUNTIME_INVALID', `Qwen3-ASR runtime file ${entry.path} size mismatch.`);
    }
    if (!await fileMatchesSha256(filePath, stat, entry.sha256, { fsModule, cancelSignal, evidence })) {
      throw fail('QWEN3_ASR_RUNTIME_INVALID', `Qwen3-ASR runtime file ${entry.path} failed SHA-256 verification.`);
    }
    if (normalizedRel === expectedRelExe) {
      sawExecutable = true;
    }
  }
  if (!sawExecutable) {
    throw fail('QWEN3_ASR_RUNTIME_INVALID', 'Qwen3-ASR runtime install record is missing the executable hash.');
  }

  return {
    ok: true,
    runtimeId: runtimeSpec.id,
    executablePath,
  };
}

function buildQwen3AsrChildEnv(extra = {}) {
  return buildClearedHuggingFaceTokenEnv({
    ...withoutHuggingFaceEnv(process.env),
    ...extra,
  });
}

module.exports = {
  INSTALL_RECORD,
  WINDOWS_AVX2_CHECK_SCRIPT,
  assertSafePathInsideRoot,
  buildQwen3AsrChildEnv,
  detectCpuAvx2Support,
  detectCpuAvx2SupportAsync,
  evaluateQwen3AsrDeviceFit,
  getCachedCpuAvx2Support,
  getQwen3AsrModelDir,
  getQwen3AsrModelsRoot,
  getQwen3AsrRuntimeDir,
  needsQwen3AsrRepairAfterUpdate,
  getQwen3AsrRuntimeExecutablePath,
  getQwen3AsrRuntimeExtractDir,
  getQwen3AsrRuntimesRoot,
  getQwen3AsrStagingRoot,
  hashFileSha256,
  parseLinuxCpuinfoAvx2,
  resetCpuAvx2Cache,
  resolveQwen3AsrDeviceAdmission,
  verifyQwen3AsrModelFiles,
  verifyQwen3AsrRuntimeFiles,
};
