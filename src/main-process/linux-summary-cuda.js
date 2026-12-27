'use strict';

// Linux Summaries & Chat on CUDA 13 (H-6).
//
// The pinned llama.cpp CUDA 13.5 download carries its own hash-pinned
// libcudart/libcublas/libcublasLt .so.13, so Summaries & Chat needs nothing
// from the retired managed CUDA 12 tree. This gate checks only what that build
// cannot bring with it: an NVIDIA GPU that CUDA 13 supports and a driver new
// enough for CUDA 13. There is no CPU fallback. Since H-7 the same nvidia-smi
// reading also decides Linux Speaker ID (see evaluateLinuxSpeakrsGpuStatus).

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');

// /proc/<pid>/maps paths are always POSIX, whatever host runs the tests.
const posixPath = path.posix;

// CUDA 13.0 GA needs Linux driver 580.65.06 or newer; later 13.x builds run on
// it through minor-version compatibility.
const LINUX_SUMMARY_CUDA13_MIN_DRIVER = '580.65.06';
// CUDA 13 dropped Maxwell, Pascal and Volta (sm_50 to sm_72).
const LINUX_SUMMARY_CUDA13_MIN_COMPUTE_CAPABILITY = 7.5;
const LINUX_SUMMARY_CUDA_PROFILE = 'cuda13';
const NVIDIA_SMI_TIMEOUT_MS = 10000;
const MAX_PROBE_OUTPUT_BYTES = 64 * 1024;

function compareDriverVersions(left, right) {
  const a = String(left || '').split('.').map((part) => Number.parseInt(part, 10));
  const b = String(right || '').split('.').map((part) => Number.parseInt(part, 10));
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const x = Number.isFinite(a[index]) ? a[index] : 0;
    const y = Number.isFinite(b[index]) ? b[index] : 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function parseNvidiaSmiSummaryQuery(output = '') {
  const gpus = [];
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(',').map((part) => part.trim());
    if (parts.length < 3) continue;
    const computeCapability = parts[parts.length - 1];
    const driverVersion = parts[parts.length - 2];
    const name = parts.slice(0, parts.length - 2).join(', ').trim();
    if (!name || !/^\d+(?:\.\d+)+$/.test(driverVersion)) continue;
    gpus.push({
      name,
      driverVersion,
      computeCapability: /^\d+\.\d+$/.test(computeCapability) ? computeCapability : null,
    });
  }
  return gpus;
}

function buildStatus(statusCode, fields = {}) {
  const ready = statusCode === 'ready';
  return {
    feature: 'summary',
    profile: LINUX_SUMMARY_CUDA_PROFILE,
    statusCode,
    installed: true,
    deviceAvailable: fields.deviceAvailable === true,
    runtimeLoadable: ready,
    missingLibraries: [],
    matchedProfile: ready ? LINUX_SUMMARY_CUDA_PROFILE : null,
    gpuName: fields.gpuName || null,
    driverVersion: fields.driverVersion || null,
    computeCapability: fields.computeCapability || null,
    error: ready ? null : (fields.error || null),
    checkedAt: fields.checkedAt || null,
  };
}

function evaluateLinuxSummaryCudaStatus({ gpus = [], probeError = null, checkedAt = null } = {}) {
  if (probeError) {
    return buildStatus('probeError', { error: probeError, checkedAt });
  }
  if (!Array.isArray(gpus) || gpus.length === 0) {
    return buildStatus('noDevice', { error: 'No NVIDIA GPU was found.', checkedAt });
  }
  const supported = gpus.find((gpu) => Number(gpu.computeCapability) >= LINUX_SUMMARY_CUDA13_MIN_COMPUTE_CAPABILITY);
  // Without a compute capability only the age of the driver is known, and that alone is a sure answer.
  const unknownOnOldDriver = supported ? null : gpus.find((gpu) => gpu.computeCapability == null
    && compareDriverVersions(gpu.driverVersion, LINUX_SUMMARY_CUDA13_MIN_DRIVER) < 0);
  if (!supported && !unknownOnOldDriver) {
    if (gpus.some((gpu) => gpu.computeCapability == null)) {
      return buildStatus('probeError', { error: 'nvidia-smi did not tell what the NVIDIA GPU supports.', checkedAt });
    }
    const gpu = gpus[0];
    return buildStatus('unsupportedGpu', {
      deviceAvailable: true,
      gpuName: gpu.name,
      driverVersion: gpu.driverVersion,
      computeCapability: gpu.computeCapability,
      error: `${gpu.name} is not supported by CUDA 13 (needs compute capability ${LINUX_SUMMARY_CUDA13_MIN_COMPUTE_CAPABILITY} or newer).`,
      checkedAt,
    });
  }
  const chosen = supported || unknownOnOldDriver;
  if (compareDriverVersions(chosen.driverVersion, LINUX_SUMMARY_CUDA13_MIN_DRIVER) < 0) {
    return buildStatus('driverTooOld', {
      deviceAvailable: true,
      gpuName: chosen.name,
      driverVersion: chosen.driverVersion,
      computeCapability: chosen.computeCapability,
      error: `NVIDIA driver ${chosen.driverVersion} does not support CUDA 13. Update it to ${LINUX_SUMMARY_CUDA13_MIN_DRIVER} or newer.`,
      checkedAt,
    });
  }
  return buildStatus('ready', {
    deviceAvailable: true,
    gpuName: supported.name,
    driverVersion: supported.driverVersion,
    computeCapability: supported.computeCapability,
    checkedAt,
  });
}

// Linux Speaker ID (H-7). speakrs 0.8.1 is a driver-only build: its kernels are
// embedded PTX/cubins loaded through libcuda.so.1, and it never loads the CUDA
// runtime, cuBLAS, cuDNN or ONNX Runtime. Its own baseline is sm_75 (Turing).
// The driver floor matches the Windows Speaker ID rule (a driver that supports
// CUDA 12); 525.60.13 is the first Linux driver for CUDA 12.0. The verdict is
// derived from the same nvidia-smi reading as the Summaries & Chat gate, so one
// probe serves both features. There is no CPU fallback.
const LINUX_SPEAKRS_MIN_DRIVER = '525.60.13';
const LINUX_SPEAKRS_MIN_COMPUTE_CAPABILITY = 7.5;
const LINUX_SPEAKRS_CUDA_PROFILE = 'driver';

function buildSpeakrsStatus(statusCode, fields = {}) {
  const ready = statusCode === 'ready';
  return {
    feature: 'diarization',
    profile: LINUX_SPEAKRS_CUDA_PROFILE,
    statusCode,
    deviceAvailable: fields.deviceAvailable === true,
    gpuName: fields.gpuName || null,
    driverVersion: fields.driverVersion || null,
    computeCapability: fields.computeCapability || null,
    error: ready ? null : (fields.error || null),
    checkedAt: fields.checkedAt || null,
  };
}

/**
 * Speaker ID verdict from a Linux nvidia-smi GPU status (the object
 * `evaluateLinuxSummaryCudaStatus` returns). A missing status, probe error or
 * missing GPU is not ready (fail closed).
 */
function evaluateLinuxSpeakrsGpuStatus(gpuStatus) {
  if (!gpuStatus || typeof gpuStatus !== 'object' || typeof gpuStatus.statusCode !== 'string') {
    return buildSpeakrsStatus('notChecked', { error: 'The NVIDIA GPU has not been checked yet.' });
  }
  const checkedAt = gpuStatus.checkedAt || null;
  const { statusCode } = gpuStatus;
  if (statusCode === 'probeError' || statusCode === 'noDevice') {
    return buildSpeakrsStatus(statusCode, { error: gpuStatus.error || 'No NVIDIA GPU was found.', checkedAt });
  }
  const fields = {
    deviceAvailable: gpuStatus.deviceAvailable === true,
    gpuName: gpuStatus.gpuName,
    driverVersion: gpuStatus.driverVersion,
    computeCapability: gpuStatus.computeCapability,
    checkedAt,
  };
  if (!['ready', 'driverTooOld', 'unsupportedGpu'].includes(statusCode) || fields.deviceAvailable !== true) {
    return buildSpeakrsStatus('notChecked', { ...fields, error: gpuStatus.error || 'The NVIDIA GPU could not be checked.' });
  }
  const driverTooOld = !fields.driverVersion || compareDriverVersions(fields.driverVersion, LINUX_SPEAKRS_MIN_DRIVER) < 0;
  const capabilityUnknown = fields.computeCapability == null;
  if (capabilityUnknown && !driverTooOld) {
    return buildSpeakrsStatus('notChecked', {
      ...fields,
      error: `${fields.gpuName || 'The NVIDIA GPU'} could not be checked: nvidia-smi did not tell what it supports. Update the NVIDIA driver, then check again.`,
    });
  }
  if (!capabilityUnknown && !(Number(fields.computeCapability) >= LINUX_SPEAKRS_MIN_COMPUTE_CAPABILITY)) {
    return buildSpeakrsStatus('unsupportedGpu', {
      ...fields,
      error: `${fields.gpuName || 'This NVIDIA GPU'} is older than Speaker Identification supports (needs compute capability ${LINUX_SPEAKRS_MIN_COMPUTE_CAPABILITY} or newer, Turing or later).`,
    });
  }
  if (driverTooOld) {
    return buildSpeakrsStatus('driverTooOld', {
      ...fields,
      error: `NVIDIA driver ${fields.driverVersion || 'version unknown'} is too old for Speaker Identification. Update it to ${LINUX_SPEAKRS_MIN_DRIVER} or newer.`,
    });
  }
  return buildSpeakrsStatus('ready', fields);
}

// Like the managed CUDA probe, nvidia-smi runs in its own POSIX process group
// so quit, cancel and timeout reach any wrapper descendants too.
function killProbeGroup(proc, killProcess = process.kill) {
  if (!proc) return;
  if (proc.avanevisProcessGroup === true && Number.isInteger(proc.pid) && proc.pid > 0) {
    try {
      killProcess(-proc.pid, 'SIGKILL');
      return;
    } catch (_error) {
      // The group may already be gone while the direct child handle is live.
    }
  }
  try { proc.kill('SIGKILL'); } catch (_error) { /* already gone */ }
}

function createCancelError() {
  const error = new Error('Summaries & Chat device check was cancelled.');
  error.name = 'AbortError';
  error.code = 'GPU_RUNTIME_ACTION_CANCELLED';
  return error;
}

/**
 * Probe the NVIDIA GPU and driver for the Summaries & Chat CUDA 13 gate.
 * Spawns `nvidia-smi` only (no CUDA library is loaded here) and always
 * resolves to a status; any failure is a non-ready status (fail closed).
 */
function probeLinuxSummaryCudaStatus({
  spawnFn = childProcess.spawn,
  registerProcess = (proc) => proc,
  cancelSignal = null,
  timeoutMs = NVIDIA_SMI_TIMEOUT_MS,
  now = () => new Date().toISOString(),
  killProcess = process.kill,
} = {}) {
  if (cancelSignal?.aborted) return Promise.reject(createCancelError());
  return new Promise((resolve, reject) => {
    let settled = false;
    let proc;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (cancelSignal) cancelSignal.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      killProbeGroup(proc, killProcess);
      finish(reject, createCancelError());
    };
    const timer = setTimeout(() => {
      killProbeGroup(proc, killProcess);
      finish(resolve, evaluateLinuxSummaryCudaStatus({ probeError: 'nvidia-smi timed out.', checkedAt: now() }));
    }, timeoutMs);
    if (cancelSignal) cancelSignal.addEventListener?.('abort', onAbort, { once: true });
    const settleWith = (reading) => finish(resolve, evaluateLinuxSummaryCudaStatus({ ...reading, checkedAt: now() }));
    const ask = (query, onExit) => {
      let output = '';
      try {
        proc = spawnFn('nvidia-smi', [`--query-gpu=${query}`, '--format=csv,noheader'], {
          shell: false,
          detached: true,
          stdio: ['ignore', 'pipe', 'ignore'],
          env: { PATH: process.env.PATH || '/usr/bin:/bin', LC_ALL: 'C' },
        });
        if (proc && Number.isInteger(proc.pid) && proc.pid > 0) {
          proc.avanevisProcessGroup = true;
        }
        proc = registerProcess(proc) || proc;
      } catch (error) {
        if (cancelSignal?.aborted
          || error?.name === 'AbortError'
          || error?.code === 'GPU_RUNTIME_ACTION_CANCELLED'
          || error?.code === 'AI_ADDON_CANCELLED') {
          killProbeGroup(proc, killProcess);
          finish(reject, error);
          return;
        }
        settleWith({ probeError: `nvidia-smi could not start: ${error.message}` });
        return;
      }
      proc.stdout?.on('data', (chunk) => {
        if (output.length < MAX_PROBE_OUTPUT_BYTES) output += String(chunk);
      });
      proc.on('error', (error) => {
        if (error?.code === 'ENOENT') {
          finish(resolve, {
            ...evaluateLinuxSummaryCudaStatus({ probeError: 'nvidia-smi was not found. Install the NVIDIA driver.', checkedAt: now() }),
            driverMissing: true,
          });
          return;
        }
        settleWith({ probeError: `nvidia-smi failed: ${error.message}` });
      });
      proc.on('close', (code) => {
        if (!settled) onExit(code, output);
      });
    };
    ask('name,driver_version,compute_cap', (code, output) => {
      if (code === 0 || /no devices were found/i.test(output)) {
        settleWith({ gpus: parseNvidiaSmiSummaryQuery(output) });
        return;
      }
      // An old nvidia-smi refuses the whole question when it does not know compute_cap.
      const probeError = `nvidia-smi exited with code ${code}.`;
      ask('name,driver_version', (secondCode, secondOutput) => {
        const rows = secondOutput.split('\n').filter((line) => line.trim()).map((line) => `${line.trim()}, unknown`);
        const gpus = secondCode === 0 ? parseNvidiaSmiSummaryQuery(rows.join('\n')) : [];
        const status = evaluateLinuxSummaryCudaStatus({ gpus, checkedAt: now() });
        if (status.statusCode === 'driverTooOld') finish(resolve, status);
        else settleWith({ probeError });
      });
    });
  });
}

// CUDA toolkit user-space libraries that must come from one pinned source.
// Driver libraries (libcuda.so.1, libnvidia-*) come from the driver and are
// excepted, as in the Parakeet child check.
const LINUX_CUDA_TOOLKIT_LIBRARY = /^lib(?:cudart|cublas|cublasLt|cufft|cufftw|curand|cusparse|cusolver|nvrtc|nvrtc-builtins|nvJitLink|nvblas|nccl|cudnn[a-z_]*)\.so(?:\.[0-9]+)*$/;
const LINUX_CUDA_DRIVER_LIBRARY = /^libcuda\.so(?:\.[0-9]+)*$/;

function parseMappedLibraryPaths(mapsText = '') {
  const paths = [];
  const seen = new Set();
  for (const line of String(mapsText || '').split('\n')) {
    const match = /^\s*\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\/.*)$/.exec(line);
    if (!match) continue;
    let mapped = match[1].replace(/\r$/, '');
    if (mapped.endsWith(' (deleted)')) mapped = mapped.slice(0, -' (deleted)'.length);
    if (seen.has(mapped)) continue;
    seen.add(mapped);
    paths.push(mapped);
  }
  return paths;
}

/**
 * Inspect a llama.cpp process's /proc/<pid>/maps text. Every mapped CUDA
 * toolkit library must sit under `allowedRoot` (after realpath) and carry the
 * expected major. Returns the CUDA libraries seen, the violations, and whether
 * the CUDA runtime and driver were loaded at all.
 */
function inspectLinuxLlamaCudaMaps({
  mapsText = '',
  allowedRoot,
  expectedMajor = 13,
  realpathFn = (target) => fs.realpathSync(target),
} = {}) {
  const resolveReal = (target) => {
    try { return realpathFn(target); } catch (_error) { return target; }
  };
  const root = allowedRoot ? posixPath.resolve(resolveReal(allowedRoot)) : '';
  const cudaLibraries = [];
  const violations = [];
  let cudartLoaded = false;
  let driverLoaded = false;
  for (const mapped of parseMappedLibraryPaths(mapsText)) {
    const name = posixPath.basename(mapped);
    if (LINUX_CUDA_DRIVER_LIBRARY.test(name)) {
      driverLoaded = true;
      cudaLibraries.push(mapped);
      continue;
    }
    if (!LINUX_CUDA_TOOLKIT_LIBRARY.test(name)) continue;
    cudaLibraries.push(mapped);
    const real = posixPath.resolve(resolveReal(mapped));
    const inside = Boolean(root) && (real === root || real.startsWith(`${root}/`));
    const versioned = /^lib(?:cudart|cublas|cublasLt|nvrtc|nvJitLink|nvblas)\.so/.test(name);
    const rightMajor = !versioned || new RegExp(`\\.so\\.${expectedMajor}(?:\\.|$)`).test(name);
    if (/^libcudart\.so/.test(name) && rightMajor) cudartLoaded = true;
    if (!inside || !rightMajor) violations.push(mapped);
  }
  return { cudaLibraries, violations, cudartLoaded, driverLoaded };
}

/**
 * Fail closed unless a running llama.cpp process loaded the CUDA runtime and
 * every CUDA toolkit library comes from `allowedRoot` with the expected major.
 */
function verifyLinuxLlamaCudaMaps({
  pid,
  allowedRoot,
  expectedMajor = 13,
  readFileFn = (target) => fs.readFileSync(target, 'utf8'),
  realpathFn,
} = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('Summaries & Chat could not check which CUDA libraries the model process loaded.');
  }
  let mapsText;
  try {
    mapsText = readFileFn(`/proc/${pid}/maps`);
  } catch (error) {
    throw new Error(`Summaries & Chat could not read the model process memory map: ${error.message}`);
  }
  const result = inspectLinuxLlamaCudaMaps({ mapsText, allowedRoot, expectedMajor, realpathFn });
  if (result.violations.length > 0) {
    const error = new Error(`Summaries & Chat stopped: CUDA libraries loaded from outside the pinned runtime or not CUDA ${expectedMajor}: ${result.violations.slice(0, 5).join(', ')}`);
    error.code = 'SUMMARY_CUDA_LIBRARY_SOURCE_INVALID';
    error.violations = result.violations;
    throw error;
  }
  if (!result.cudartLoaded || !result.driverLoaded) {
    const error = new Error(`Summaries & Chat stopped: the model process did not load the CUDA ${expectedMajor} runtime and NVIDIA driver. CPU mode is not supported.`);
    error.code = 'SUMMARY_CUDA_NOT_LOADED';
    throw error;
  }
  return result;
}

module.exports = {
  LINUX_SPEAKRS_MIN_COMPUTE_CAPABILITY,
  LINUX_SPEAKRS_MIN_DRIVER,
  evaluateLinuxSpeakrsGpuStatus,
  LINUX_SUMMARY_CUDA13_MIN_COMPUTE_CAPABILITY,
  LINUX_SUMMARY_CUDA13_MIN_DRIVER,
  compareDriverVersions,
  evaluateLinuxSummaryCudaStatus,
  inspectLinuxLlamaCudaMaps,
  parseMappedLibraryPaths,
  parseNvidiaSmiSummaryQuery,
  probeLinuxSummaryCudaStatus,
  verifyLinuxLlamaCudaMaps,
};
