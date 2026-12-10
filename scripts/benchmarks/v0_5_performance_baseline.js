#!/usr/bin/env node
'use strict';

/**
 * Repeatable v0.5.0 performance baseline harness (Workstream B — measure first).
 *
 * Measures on an isolated clean profile (never touching user config or HF cache):
 *   1. Deterministic 5m and 15m 16 kHz mono PCM S16LE speech fixtures (outside git)
 *   2. Metric 1: Packaged Electron cold start + idle process-tree RSS (3 trials)
 *   3. Metric 2: End-to-end time-to-first-transcript via live Electron IPC over CDP
 *                (CPU int8 vs Linux CUDA 12 float16, 3 trials each)
 *   4. Metric 3: Fresh-process Whisper small CPU int8 vs Linux CUDA 12 float16
 *                stage breakdown, RTF, peak RSS, and peak GPU VRAM (12 trials)
 *
 * Pure helpers are exported for focused unit tests in
 * tests/js/v0-5-performance-baseline.test.js.
 */

const crypto = require('node:crypto');
const { execFile, execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const REPO_ROOT = path.resolve(__dirname, '../..');
const IS_DARWIN = process.platform === 'darwin';
const DEFAULT_APP_PATH = IS_DARWIN
  ? path.join(REPO_ROOT, 'dist', 'mac-arm64', 'AvaNevis.app', 'Contents', 'MacOS', 'AvaNevis')
  : path.join(REPO_ROOT, 'dist', 'linux-unpacked', 'avanevis');
const DEFAULT_PYTHON_EXE = IS_DARWIN
  ? path.join(REPO_ROOT, 'dist', 'mac-arm64', 'AvaNevis.app', 'Contents', 'Resources', 'python', 'bin', 'python3')
  : path.join(REPO_ROOT, 'dist', 'linux-unpacked', 'resources', 'python', 'bin', 'python3');
const DEFAULT_BACKEND_DIR = IS_DARWIN
  ? path.join(REPO_ROOT, 'dist', 'mac-arm64', 'AvaNevis.app', 'Contents', 'Resources', 'backend')
  : path.join(REPO_ROOT, 'dist', 'linux-unpacked', 'resources', 'backend');
const DEFAULT_PACKAGED_FFMPEG = IS_DARWIN
  ? path.join(REPO_ROOT, 'dist', 'mac-arm64', 'AvaNevis.app', 'Contents', 'Resources', 'ffmpeg', 'ffmpeg')
  : path.join(REPO_ROOT, 'dist', 'linux-unpacked', 'resources', 'ffmpeg', 'ffmpeg');
const DEFAULT_BUILD_FFMPEG = path.join(REPO_ROOT, 'build', 'resources', 'ffmpeg', 'ffmpeg');
const DEFAULT_MLX_SOURCE = path.join(os.homedir(), 'Library', 'Caches', 'avanevis', 'mlx_models', 'whisper-small-mlx');
const DEFAULT_SOURCE_WAV = path.join(REPO_ROOT, 'tests', 'fixtures', 'speakrs-two-speaker-16k.wav');
// The Whisper worker left with Whisper in H-3; the v0.4 Whisper numbers stay
// recorded in the bundle audit. Moving this harness to Parakeet is H-9.
const DEFAULT_WORKER_SCRIPT = path.join(__dirname, 'whisper_baseline_worker.py');
const VALID_SUITES = new Set(['all', 'fixtures', 'cold-start', 'e2e', 'whisper']);
const VALID_MODES = new Set(['cpu', 'cuda', 'mps']);
const UNAVAILABLE = 'unavailable';

const {
  assertLinuxCudaCatalogIntegrity,
  getLinuxCuda12RuntimeCatalog,
} = require('../../src/main-process/linux-cuda-runtime-catalog');
const {
  buildManagedLinuxCudaLibraryPath,
  getManagedLinuxCudaLibraryDirs,
} = require('../../src/main-process/cuda-runtime-helpers');
const {
  buildLinuxCudaOfflineInstallArgs,
  resolveLinuxCudaDriverLibraryDirs,
  verifyDownloadedLinuxCudaWheel,
  verifyLinuxCudaRuntimeIntegrity,
} = require('../../src/main-process/linux-cuda-runtime-helpers');

function resolveWithExistingParentRealpath(targetPath, fsModule = fs) {
  const absolute = path.resolve(String(targetPath || ''));
  const realpathSync = fsModule.realpathSync.native || fsModule.realpathSync;
  const existsSync = fsModule.existsSync || fs.existsSync;
  const lstatSync = fsModule.lstatSync || fs.lstatSync;
  const readlinkSync = fsModule.readlinkSync || fs.readlinkSync;

  const tail = [];
  let cursor = absolute;
  let hops = 0;

  while (true) {
    if (existsSync(cursor)) {
      try {
        return path.resolve(realpathSync(cursor), ...tail);
      } catch (error) {
        if (error && (error.code === 'EPERM' || error.code === 'EACCES')) {
          return path.resolve(cursor, ...tail);
        }
        throw error;
      }
    }

    let lstat = null;
    try {
      lstat = lstatSync(cursor);
    } catch (_error) {
      lstat = null;
    }

    if (lstat && typeof lstat.isSymbolicLink === 'function' && lstat.isSymbolicLink()) {
      hops += 1;
      if (hops > 40) {
        throw new Error(`Too many levels of symbolic links resolving path: ${targetPath}`);
      }
      const linkTarget = readlinkSync(cursor);
      cursor = path.resolve(path.dirname(cursor), linkTarget);
      continue;
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return path.resolve(cursor, ...tail);
    }
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }
}

function isPathSameOrInside(parentPath, candidatePath) {
  const rel = path.relative(parentPath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Refuse --output-dir inside or containing the git repository root or user profile caches.
 */
function validateOutputDirOutsideRepo(outputDir, {
  repoRoot = REPO_ROOT,
  homeDir = os.homedir(),
  fsModule = fs,
} = {}) {
  const raw = String(outputDir || '').trim();
  if (!raw) {
    throw new Error('--output-dir is required and must point outside the git repository.');
  }
  const realRepo = resolveWithExistingParentRealpath(repoRoot, fsModule);
  const realOutput = resolveWithExistingParentRealpath(raw, fsModule);

  if (isPathSameOrInside(realRepo, realOutput)) {
    throw new Error(`Refusing --output-dir inside the git repository root: ${raw}`);
  }
  if (isPathSameOrInside(realOutput, realRepo)) {
    throw new Error(`Refusing --output-dir containing the git repository root: ${raw}`);
  }

  const protectedRoots = [
    path.join(homeDir, '.config', 'avanevis'),
    path.join(homeDir, '.cache', 'huggingface'),
    path.join(homeDir, 'Library', 'Application Support', 'AvaNevis'),
    path.join(homeDir, 'Library', 'Caches', 'avanevis'),
  ];
  for (const protectedRoot of protectedRoots) {
    const realProtected = resolveWithExistingParentRealpath(protectedRoot, fsModule);
    if (isPathSameOrInside(realProtected, realOutput) || isPathSameOrInside(realOutput, realProtected)) {
      throw new Error(`Refusing --output-dir overlapping protected user directory: ${raw}`);
    }
  }

  return realOutput;
}

function computeSummaryStats(values) {
  const available = (Array.isArray(values) ? values : [])
    .filter((value) => typeof value === 'number' && Number.isFinite(value))
    .sort((a, b) => a - b);
  if (available.length === 0) {
    return UNAVAILABLE;
  }
  const mid = Math.floor(available.length / 2);
  const median = available.length % 2 === 1
    ? available[mid]
    : (available[mid - 1] + available[mid]) / 2;
  return {
    count: available.length,
    median,
    min: available[0],
    max: available[available.length - 1],
    range: [available[0], available[available.length - 1]],
  };
}

function computeRtf(wallMs, durationSeconds) {
  if (!Number.isFinite(wallMs) || wallMs < 0 || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return null;
  }
  return (wallMs / 1000) / durationSeconds;
}

function computeRealtimeX(wallMs, durationSeconds) {
  if (!Number.isFinite(wallMs) || wallMs <= 0 || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return null;
  }
  return durationSeconds / (wallMs / 1000);
}

function parseProcStatusMemory(statusText) {
  const result = { vmRssBytes: null, vmHwmBytes: null };
  for (const line of String(statusText || '').split(/\r?\n/)) {
    const match = line.match(/^(VmRSS|VmHWM):\s+(\d+)\s+kB\b/i);
    if (!match) continue;
    const bytes = Number(match[2]) * 1024;
    if (match[1].toLowerCase() === 'vmrss') {
      result.vmRssBytes = bytes;
    } else {
      result.vmHwmBytes = bytes;
    }
  }
  return result;
}

function parseNvidiaSmiMemoryMiB(outputText) {
  const values = [];
  for (const line of String(outputText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(',').map((item) => item.trim());
    const candidate = Number(parts[parts.length - 1]);
    if (Number.isFinite(candidate) && candidate >= 0) {
      values.push(candidate);
    }
  }
  return values.length > 0 ? Math.max(...values) : null;
}

function parseCliArgs(argv, defaults = {}) {
  const options = {
    outputDir: null,
    trials: 3,
    suite: 'all',
    timeoutMs: 1200000,
    appPath: defaults.appPath || DEFAULT_APP_PATH,
    pythonExe: defaults.pythonExe || DEFAULT_PYTHON_EXE,
    backendDir: defaults.backendDir || DEFAULT_BACKEND_DIR,
    ffmpegPath: defaults.ffmpegPath || (fs.existsSync(DEFAULT_PACKAGED_FFMPEG) ? DEFAULT_PACKAGED_FFMPEG : DEFAULT_BUILD_FFMPEG),
    sourceWav: defaults.sourceWav || DEFAULT_SOURCE_WAV,
    hfSource: defaults.hfSource || path.join(os.homedir(), '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small'),
    mlxSource: defaults.mlxSource || DEFAULT_MLX_SOURCE,
    cudaWheelhouse: defaults.cudaWheelhouse || path.join(os.homedir(), '.config', 'avanevis', 'ai-addons', 'cuda', 'wheelhouse'),
    modes: null,
    keepTrials: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--keep-trials') {
      options.keepTrials = true;
      continue;
    }
    const nextValue = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--output-dir':
        options.outputDir = nextValue();
        break;
      case '--trials': {
        const parsed = Number(nextValue());
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error('--trials must be a positive integer');
        }
        options.trials = parsed;
        break;
      }
      case '--suite': {
        const value = nextValue();
        if (!VALID_SUITES.has(value)) {
          throw new Error(`--suite must be one of: ${[...VALID_SUITES].join(', ')}`);
        }
        options.suite = value;
        break;
      }
      case '--timeout-ms': {
        const parsed = Number(nextValue());
        if (!Number.isInteger(parsed) || parsed < 1000) {
          throw new Error('--timeout-ms must be an integer >= 1000');
        }
        options.timeoutMs = parsed;
        break;
      }
      case '--app-path':
        options.appPath = path.resolve(nextValue());
        break;
      case '--python-exe':
        options.pythonExe = path.resolve(nextValue());
        break;
      case '--backend-dir':
        options.backendDir = path.resolve(nextValue());
        break;
      case '--ffmpeg':
        options.ffmpegPath = path.resolve(nextValue());
        break;
      case '--source-wav':
        options.sourceWav = path.resolve(nextValue());
        break;
      case '--hf-source':
        options.hfSource = path.resolve(nextValue());
        break;
      case '--mlx-source':
        options.mlxSource = path.resolve(nextValue());
        break;
      case '--cuda-wheelhouse':
        options.cudaWheelhouse = path.resolve(nextValue());
        break;
      case '--modes': {
        const values = nextValue().split(',').map((item) => item.trim()).filter(Boolean);
        if (values.length === 0 || values.some((item) => !VALID_MODES.has(item))) {
          throw new Error(`--modes must be a comma-separated subset of: ${[...VALID_MODES].join(', ')}`);
        }
        options.modes = [...new Set(values)];
        break;
      }
      default:
        throw new Error(`Unknown CLI option: ${arg}`);
    }
  }

  if (!options.help && !options.outputDir) {
    throw new Error('--output-dir is required');
  }
  return options;
}

function sha256FileSync(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    while (true) {
      const readBytes = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!readBytes) break;
      hash.update(readBytes === buffer.length ? buffer : buffer.subarray(0, readBytes));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function inspectWavHeader(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`Invalid WAV file: ${filePath}`);
  }
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataBytes = 0;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ') {
      channels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      bitsPerSample = buf.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataBytes = chunkSize;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }
  const bytesPerFrame = channels * (bitsPerSample / 8);
  const frames = bytesPerFrame > 0 ? dataBytes / bytesPerFrame : 0;
  const durationMs = sampleRate > 0 ? (frames * 1000) / sampleRate : 0;
  return {
    bytes: buf.length,
    sampleRate,
    channels,
    bitsPerSample,
    dataBytes,
    durationMs,
    sha256: sha256FileSync(filePath),
  };
}

function generateDeterministicFixtures(outputDir, ffmpegPath, sourceWav) {
  if (!fs.existsSync(ffmpegPath)) {
    throw new Error(`Missing ffmpeg binary: ${ffmpegPath}`);
  }
  if (!fs.existsSync(sourceWav)) {
    throw new Error(`Missing source speech WAV fixture: ${sourceWav}`);
  }

  const fixturesDir = path.join(outputDir, 'fixtures');
  fs.mkdirSync(fixturesDir, { recursive: true });

  const specs = [
    { id: '5m', fileName: 'speech-5m-16k-mono.wav', durationSeconds: 300 },
    { id: '15m', fileName: 'speech-15m-16k-mono.wav', durationSeconds: 900 },
  ];

  const generated = {};
  for (const spec of specs) {
    const targetPath = path.join(fixturesDir, spec.fileName);
    execFileSync(ffmpegPath, [
      '-v', 'error',
      '-y',
      '-stream_loop', '-1',
      '-i', sourceWav,
      '-t', String(spec.durationSeconds),
      '-ar', '16000',
      '-ac', '1',
      '-c:a', 'pcm_s16le',
      targetPath,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    const meta = inspectWavHeader(targetPath);
    const expectedMs = spec.durationSeconds * 1000;
    if (meta.sampleRate !== 16000 || meta.channels !== 1 || meta.bitsPerSample !== 16) {
      throw new Error(`Unexpected WAV format for ${spec.fileName}: ${JSON.stringify(meta)}`);
    }
    if (Math.abs(meta.durationMs - expectedMs) > 1) {
      throw new Error(`Unexpected WAV duration for ${spec.fileName}: ${meta.durationMs} ms != ${expectedMs} ms`);
    }
    generated[spec.id] = {
      id: spec.id,
      fileName: spec.fileName,
      path: targetPath,
      durationSeconds: spec.durationSeconds,
      ...meta,
    };
  }
  return {
    sourceSha256: sha256FileSync(sourceWav),
    sourceBytes: fs.statSync(sourceWav).size,
    fixtures: generated,
  };
}

function chmodTreeReadOnly(rootPath) {
  const stats = fs.lstatSync(rootPath);
  if (stats.isSymbolicLink()) {
    return;
  }
  if (stats.isDirectory()) {
    for (const entry of fs.readdirSync(rootPath)) {
      chmodTreeReadOnly(path.join(rootPath, entry));
    }
    fs.chmodSync(rootPath, 0o555);
  } else if (stats.isFile()) {
    fs.chmodSync(rootPath, 0o444);
  }
}

function chmodTreeWritable(rootPath) {
  if (!fs.existsSync(rootPath)) return;
  const stats = fs.lstatSync(rootPath);
  if (stats.isSymbolicLink()) return;
  if (stats.isDirectory()) {
    fs.chmodSync(rootPath, 0o755);
    for (const entry of fs.readdirSync(rootPath)) {
      chmodTreeWritable(path.join(rootPath, entry));
    }
  } else if (stats.isFile()) {
    fs.chmodSync(rootPath, 0o644);
  }
}

function stageReadOnlyHfModel(outputDir, hfSourceDir) {
  if (!fs.existsSync(hfSourceDir)) {
    throw new Error(`Source Whisper small model cache missing: ${hfSourceDir}`);
  }
  const modelFolderName = 'models--Systran--faster-whisper-small';
  const hfRoot = path.join(outputDir, 'hf-staging');
  const hubDir = path.join(hfRoot, 'hub');
  const modelDest = path.join(hubDir, modelFolderName);
  fs.mkdirSync(hubDir, { recursive: true });
  if (fs.existsSync(modelDest)) {
    chmodTreeWritable(modelDest);
    fs.rmSync(modelDest, { recursive: true, force: true });
  }
  fs.cpSync(hfSourceDir, modelDest, { recursive: true, verbatimSymlinks: true });

  const snapshotsDir = path.join(modelDest, 'snapshots');
  const revisions = fs.readdirSync(snapshotsDir);
  if (revisions.length === 0) {
    throw new Error('Staged Whisper small model has no snapshot revision directory');
  }
  const snapshotDir = path.join(snapshotsDir, revisions[0]);
  const modelFiles = {};
  for (const name of ['config.json', 'model.bin', 'tokenizer.json', 'vocabulary.txt']) {
    const filePath = path.join(snapshotDir, name);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing required Whisper small file: ${name}`);
    }
    modelFiles[name] = {
      bytes: fs.statSync(filePath).size,
      sha256: sha256FileSync(filePath),
    };
  }
  chmodTreeReadOnly(modelDest);
  return {
    modelDest,
    modelFolderName,
    snapshotRevision: revisions[0],
    modelFiles,
  };
}

function stageReadOnlyMlxModel(outputDir, mlxSourceDir) {
  if (!fs.existsSync(mlxSourceDir)) {
    throw new Error(`Source MLX Whisper small model cache missing: ${mlxSourceDir}`);
  }
  const modelFolderName = 'whisper-small-mlx';
  const mlxRoot = path.join(outputDir, 'staged-mlx-cache');
  const modelDest = path.join(mlxRoot, modelFolderName);
  fs.mkdirSync(mlxRoot, { recursive: true });
  if (fs.existsSync(modelDest)) {
    chmodTreeWritable(modelDest);
    fs.rmSync(modelDest, { recursive: true, force: true });
  }
  fs.cpSync(mlxSourceDir, modelDest, { recursive: true, verbatimSymlinks: true });

  const modelFiles = {};
  for (const name of ['weights.npz', 'config.json']) {
    const filePath = path.join(modelDest, name);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing required MLX Whisper small file: ${name}`);
    }
    const stats = fs.statSync(filePath);
    if (!stats.isFile() || stats.size <= 0) {
      throw new Error(`Required MLX Whisper small file is empty: ${name}`);
    }
    modelFiles[name] = {
      bytes: stats.size,
      sha256: sha256FileSync(filePath),
    };
  }
  chmodTreeReadOnly(modelDest);
  return {
    modelDest,
    modelFolderName,
    modelFiles,
  };
}

async function stageVerifiedLinuxCuda12(outputDir, wheelhouseDir, pythonExe) {
  const catalog = assertLinuxCudaCatalogIntegrity(getLinuxCuda12RuntimeCatalog());
  const cudaStagingRoot = path.join(outputDir, 'cuda-staging');
  const managedPythonRoot = path.join(cudaStagingRoot, 'python');
  if (fs.existsSync(managedPythonRoot)) {
    fs.rmSync(managedPythonRoot, { recursive: true, force: true });
  }
  fs.mkdirSync(cudaStagingRoot, { recursive: true });

  const wheelPaths = catalog.wheels.map((wheel) => {
    const wheelPath = path.join(wheelhouseDir, wheel.fileName);
    if (!fs.existsSync(wheelPath)) {
      throw new Error(`Missing pinned Linux CUDA 12 wheel in wheelhouse: ${wheel.fileName}`);
    }
    verifyDownloadedLinuxCudaWheel(wheelPath, wheel, fs);
    return wheelPath;
  });

  const extractArgs = buildLinuxCudaOfflineInstallArgs({
    wheelPaths,
    target: managedPythonRoot,
    catalog,
  });
  execFileSync(pythonExe, extractArgs, {
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin',
      AVANEVIS_PACKAGED: '1',
      PYTHONNOUSERSITE: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      ORT_DISABLE_TELEMETRY: '1',
      ORT_RUNNING_UNIT_TESTS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const integrity = await verifyLinuxCudaRuntimeIntegrity({
    managedRoot: managedPythonRoot,
    catalog,
    fsModule: fs,
  });
  if (!integrity.ok) {
    throw new Error(`Staged CUDA 12 runtime failed integrity check: ${integrity.error}`);
  }

  const libraryDirs = getManagedLinuxCudaLibraryDirs(managedPythonRoot);
  const driverLibraryDirs = resolveLinuxCudaDriverLibraryDirs({ fsModule: fs });
  const ldLibraryPath = buildManagedLinuxCudaLibraryPath({
    managedRoot: managedPythonRoot,
    libraryDirs,
    driverLibraryDirs,
    fsModule: fs,
  });

  return {
    managedPythonRoot,
    ldLibraryPath,
    wheels: catalog.wheels.map((w) => ({ id: w.id, version: w.version, sha256: w.sha256, sizeBytes: w.sizeBytes })),
    verifiedLibraryCount: catalog.requiredLibraries.length,
  };
}

function createIsolatedTrialWorkspace(baseDir, stagedHfModel = null, stagedMlxModel = null) {
  fs.mkdirSync(baseDir, { recursive: true });
  const userDataDir = path.join(baseDir, 'userData');
  const trialHome = path.join(baseDir, 'home');
  const hfHome = path.join(trialHome, '.cache', 'huggingface');
  const hfHubDir = path.join(hfHome, 'hub');
  const locksDir = path.join(hfHome, '.locks');
  const xdgConfig = path.join(baseDir, 'xdg-config');
  const xdgCache = path.join(baseDir, 'xdg-cache');
  const xdgData = path.join(baseDir, 'xdg-data');
  const xdgState = path.join(baseDir, 'xdg-state');

  for (const dir of [userDataDir, path.join(userDataDir, 'recordings'), hfHubDir, locksDir, xdgConfig, xdgCache, xdgData, xdgState]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (stagedHfModel && stagedHfModel.modelDest && stagedHfModel.modelFolderName) {
    fs.symlinkSync(stagedHfModel.modelDest, path.join(hfHubDir, stagedHfModel.modelFolderName), 'dir');
  }
  if (stagedMlxModel && stagedMlxModel.modelDest && stagedMlxModel.modelFolderName) {
    const mlxModelsDir = path.join(trialHome, 'Library', 'Caches', 'avanevis', 'mlx_models');
    fs.mkdirSync(mlxModelsDir, { recursive: true });
    fs.symlinkSync(stagedMlxModel.modelDest, path.join(mlxModelsDir, stagedMlxModel.modelFolderName), 'dir');
  }

  return {
    baseDir,
    userDataDir,
    trialHome,
    hfHome,
    hfHubDir,
    xdgConfig,
    xdgCache,
    xdgData,
    xdgState,
  };
}

function buildIsolatedElectronEnv(workspace, realHome = os.homedir()) {
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: workspace.trialHome,
    XDG_CONFIG_HOME: workspace.xdgConfig,
    XDG_CACHE_HOME: workspace.xdgCache,
    XDG_DATA_HOME: workspace.xdgData,
    XDG_STATE_HOME: workspace.xdgState,
    AVANEVIS_PACKAGED: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
    HF_HUB_VERBOSITY: 'error',
    HF_HUB_DISABLE_XET: '1',
    AVANEVIS_TRANSCRIPTION_LOCAL_FILES_ONLY: '1',
    AVANEVIS_TRANSCRIPTION_HF_CACHE_DIR: workspace.hfHubDir,
    HF_HUB_CACHE: workspace.hfHubDir,
    HF_HOME: workspace.hfHome,
    ORT_DISABLE_TELEMETRY: '1',
    ORT_RUNNING_UNIT_TESTS: '1',
    HF_TOKEN: '',
    HUGGINGFACE_HUB_TOKEN: '',
    HUGGING_FACE_HUB_TOKEN: '',
    HF_TOKEN_PATH: os.devNull,
  };

  for (const key of [
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'DBUS_SESSION_BUS_ADDRESS',
    'XDG_SESSION_TYPE',
    'XDG_CURRENT_DESKTOP',
    'XDG_SESSION_DESKTOP',
    'ELECTRON_OZONE_PLATFORM_HINT',
    'QT_QPA_PLATFORM',
    'EGL_PLATFORM',
    'MOZ_ENABLE_WAYLAND',
    'LANG',
    'LC_ALL',
    'TERM',
  ]) {
    if (process.env[key]) {
      env[key] = process.env[key];
    }
  }

  const xauth = process.env.XAUTHORITY || path.join(realHome, '.Xauthority');
  if (fs.existsSync(xauth)) {
    env.XAUTHORITY = xauth;
  }
  return env;
}

function classifyProcRole(pid, rootPid, cmdline) {
  if (pid === rootPid) return 'main';
  if (/--type=renderer\b/.test(cmdline)) return 'renderer';
  if (/--type=gpu-process\b/.test(cmdline)) return 'gpu';
  if (/--type=utility\b/.test(cmdline)) return 'utility';
  if (/--type=zygote\b/.test(cmdline)) return 'zygote';
  if (/(?:^|\/)python(?:\d+(?:\.\d+)*)?(?:\s|$)/.test(cmdline)) return 'python';
  return 'other';
}

function parsePsProcessTable(psOutput, rootPid) {
  const byPid = new Map();
  const childrenByPpid = new Map();

  for (const line of String(psOutput || '').split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const rssKiB = Number(match[3]);
    const cmdline = match[4].trim();
    if (!Number.isFinite(pid) || !Number.isFinite(ppid) || !Number.isFinite(rssKiB)) continue;

    byPid.set(pid, {
      pid,
      ppid,
      vmRssBytes: rssKiB * 1024,
      vmHwmBytes: null,
      cmdline,
    });
    if (!childrenByPpid.has(ppid)) {
      childrenByPpid.set(ppid, []);
    }
    childrenByPpid.get(ppid).push(pid);
  }

  const queue = [rootPid];
  const treePids = new Set();
  while (queue.length > 0) {
    const pid = queue.shift();
    if (treePids.has(pid) || !byPid.has(pid)) continue;
    treePids.add(pid);
    for (const childPid of (childrenByPpid.get(pid) || [])) {
      queue.push(childPid);
    }
  }

  let electronRssBytes = 0;
  let pythonRssBytes = 0;
  const processes = [];
  for (const pid of treePids) {
    const entry = byPid.get(pid);
    const role = classifyProcRole(pid, rootPid, entry.cmdline);
    if (role === 'python') {
      pythonRssBytes += entry.vmRssBytes;
    } else {
      electronRssBytes += entry.vmRssBytes;
    }
    processes.push({
      pid,
      role,
      cmdline: entry.cmdline,
      vmRssBytes: entry.vmRssBytes,
      vmHwmBytes: entry.vmHwmBytes,
    });
  }

  return {
    pidCount: processes.length,
    electronRssBytes,
    pythonRssBytes,
    totalRssBytes: electronRssBytes + pythonRssBytes,
    processes,
  };
}

function sampleSinglePidRssBytes(pid) {
  if (process.platform === 'darwin') {
    try {
      const stdout = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 2000,
      }).trim();
      if (!stdout) return null;
      const rssKiB = Number(stdout);
      return Number.isFinite(rssKiB) && rssKiB >= 0 ? { vmRssBytes: rssKiB * 1024, vmHwmBytes: null } : null;
    } catch (_error) {
      return null;
    }
  }
  try {
    return parseProcStatusMemory(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch (_error) {
    return null;
  }
}

function sampleProcessTree(rootPid) {
  if (process.platform === 'darwin') {
    try {
      const stdout = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,command='], {
        encoding: 'utf8',
        timeout: 3000,
        maxBuffer: 8 * 1024 * 1024,
      });
      return parsePsProcessTable(stdout, rootPid);
    } catch (_error) {
      return {
        pidCount: 0,
        electronRssBytes: 0,
        pythonRssBytes: 0,
        totalRssBytes: 0,
        processes: [],
      };
    }
  }

  const procEntries = fs.readdirSync('/proc');
  const childrenByPpid = new Map();

  for (const entry of procEntries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen === -1) continue;
      const fields = stat.slice(rparen + 2).trim().split(/\s+/);
      const ppid = Number(fields[1]);
      if (!Number.isFinite(ppid)) continue;
      if (!childrenByPpid.has(ppid)) {
        childrenByPpid.set(ppid, []);
      }
      childrenByPpid.get(ppid).push(pid);
    } catch (_error) {
      // Process exited mid-scan.
    }
  }

  const queue = [rootPid];
  const treePids = new Set();
  while (queue.length > 0) {
    const pid = queue.shift();
    if (treePids.has(pid)) continue;
    if (!fs.existsSync(`/proc/${pid}/status`)) continue;
    treePids.add(pid);
    for (const childPid of (childrenByPpid.get(pid) || [])) {
      queue.push(childPid);
    }
  }

  let electronRssBytes = 0;
  let pythonRssBytes = 0;
  const processes = [];
  for (const pid of treePids) {
    try {
      const statusText = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const mem = parseProcStatusMemory(statusText);
      const cmdlineRaw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      const argv = cmdlineRaw.split('\0').filter(Boolean);
      const cmdline = argv.join(' ').trim();
      const role = classifyProcRole(pid, rootPid, cmdline);
      if (mem.vmRssBytes != null) {
        if (role === 'python') {
          pythonRssBytes += mem.vmRssBytes;
        } else {
          electronRssBytes += mem.vmRssBytes;
        }
      }
      processes.push({ pid, role, cmdline, argv, ...mem });
    } catch (_error) {
      // Process exited during read.
    }
  }

  return {
    pidCount: processes.length,
    electronRssBytes,
    pythonRssBytes,
    totalRssBytes: electronRssBytes + pythonRssBytes,
    processes,
  };
}

function queryNvidiaSmiMiB() {
  return new Promise((resolve) => {
    execFile('nvidia-smi', [
      '--query-gpu=memory.used',
      '--format=csv,noheader,nounits',
    ], { timeout: 3000, encoding: 'utf8' }, (error, stdout) => {
      if (error) {
        resolve(null);
        return;
      }
      resolve(parseNvidiaSmiMemoryMiB(stdout));
    });
  });
}

function startVramPoller(intervalMs = 150) {
  let stopped = false;
  let peakMiB = null;
  let sampleCount = 0;
  let inFlight = false;

  const timer = setInterval(async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const mib = await queryNvidiaSmiMiB();
      if (mib != null) {
        sampleCount += 1;
        peakMiB = peakMiB == null ? mib : Math.max(peakMiB, mib);
      }
    } finally {
      inFlight = false;
    }
  }, intervalMs);

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      const finalSample = await queryNvidiaSmiMiB();
      if (finalSample != null) {
        sampleCount += 1;
        peakMiB = peakMiB == null ? finalSample : Math.max(peakMiB, finalSample);
      }
      return { peakMiB, sampleCount };
    },
  };
}

function startProcTreeSampler(rootPid, t0MonoNs, intervalMs = 50) {
  let peakTotalRssBytes = 0;
  let peakElectronRssBytes = 0;
  let peakPythonRssBytes = 0;
  let sampleCount = 0;
  const maxHwmByRole = {};
  let firstPythonSpawnMs = null;
  let firstTranscriberPythonMs = null;
  const pythonTimeline = new Map();

  const sampleOnce = () => {
    const nowMs = Number(process.hrtime.bigint() - t0MonoNs) / 1e6;
    const snap = sampleProcessTree(rootPid);
    if (snap.pidCount === 0) return snap;
    sampleCount += 1;
    if (snap.totalRssBytes > peakTotalRssBytes) peakTotalRssBytes = snap.totalRssBytes;
    if (snap.electronRssBytes > peakElectronRssBytes) peakElectronRssBytes = snap.electronRssBytes;
    if (snap.pythonRssBytes > peakPythonRssBytes) peakPythonRssBytes = snap.pythonRssBytes;

    for (const proc of snap.processes) {
      if (proc.vmHwmBytes != null) {
        maxHwmByRole[proc.role] = Math.max(maxHwmByRole[proc.role] || 0, proc.vmHwmBytes);
      }
      if (proc.role === 'python') {
        const seen = pythonTimeline.get(proc.pid);
        if (seen) {
          seen.lastSeenMs = nowMs;
        } else {
          pythonTimeline.set(proc.pid, {
            pid: proc.pid,
            firstSeenMs: nowMs,
            lastSeenMs: nowMs,
            cmdline: summarizePythonCmdline(proc.argv && proc.argv.length ? proc.argv : proc.cmdline),
          });
        }
        if (firstPythonSpawnMs === null) {
          firstPythonSpawnMs = nowMs;
        }
        if (firstTranscriberPythonMs === null && /(?:parakeet_transcriber|faster_whisper_transcriber|mlx_whisper_transcriber)/.test(proc.cmdline)) {
          firstTranscriberPythonMs = nowMs;
        }
      }
    }
    return snap;
  };

  const timer = setInterval(sampleOnce, intervalMs);
  return {
    sampleNow: sampleOnce,
    stop() {
      clearInterval(timer);
      sampleOnce();
      return {
        sampleCount,
        peakTotalRssBytes,
        peakElectronRssBytes,
        peakPythonRssBytes,
        maxHwmByRole,
        firstPythonSpawnMs,
        firstTranscriberPythonMs,
        pythonTimeline: [...pythonTimeline.values()],
      };
    },
  };
}

// Injected into the renderer via toString(): resolve on the queue-state IPC event
// rather than a setTimeout poll, which Chromium throttles in hidden windows.
function benchWaitForQueueReady(state, timeoutMs, setTimer = setTimeout, clearTimer = clearTimeout) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const finish = () => {
      state.onSettle = null;
      if (timer !== null) clearTimer(timer);
    };
    const settle = () => {
      if (state.error) {
        finish();
        reject(new Error(state.error));
        return true;
      }
      if (state.queueReadyMs !== null) {
        finish();
        resolve(state.queueReadyMs);
        return true;
      }
      return false;
    };
    if (settle()) return;
    state.onSettle = settle;
    timer = setTimer(() => {
      state.onSettle = null;
      reject(new Error('Timed out waiting for transcription queue ready state'));
    }, timeoutMs);
  });
}

// Injected into the renderer via toString(): resolve on the DOM mutation that adds
// the first match instead of polling on a (throttleable) timer.
function benchWaitForElement(root, selector, timeoutMs, ObserverCtor = MutationObserver, setTimer = setTimeout, clearTimer = clearTimeout) {
  return new Promise((resolve, reject) => {
    if (root.querySelector(selector)) {
      resolve();
      return;
    }
    let timer = null;
    const observer = new ObserverCtor(() => {
      if (root.querySelector(selector)) {
        observer.disconnect();
        if (timer !== null) clearTimer(timer);
        resolve();
      }
    });
    observer.observe(root, { childList: true, subtree: true });
    timer = setTimer(() => {
      observer.disconnect();
      reject(new Error(`Timed out waiting for ${selector} to render`));
    }, timeoutMs);
  });
}

// Keep only the backend module and its subcommand so kept diagnostics never carry
// absolute machine paths or meeting ids.
function summarizePythonCmdline(cmdline) {
  if (Array.isArray(cmdline)) {
    const mIdx = cmdline.indexOf('-m');
    let moduleName = mIdx >= 0 && cmdline[mIdx + 1] ? cmdline[mIdx + 1] : null;
    if (!moduleName) {
      for (const token of cmdline) {
        const pyMatch = String(token || '').match(/([A-Za-z0-9_]+)\.py$/);
        if (pyMatch) {
          moduleName = pyMatch[1];
          break;
        }
      }
    }
    const rdIdx = cmdline.indexOf('--recordings-dir');
    const candidateVerb = rdIdx >= 0 ? String(cmdline[rdIdx + 2] || '') : '';
    const verb = /^[a-z][a-z0-9_-]*$/.test(candidateVerb) ? candidateVerb : null;
    return verb ? `${moduleName || 'python'} ${verb}` : (moduleName || 'python');
  }
  const text = String(cmdline || '');
  const moduleMatch = text.match(/(?:^|\s)-m\s+(\S+)/) || text.match(/([A-Za-z0-9_]+)\.py\b/);
  const moduleName = moduleMatch ? moduleMatch[1] : 'python';
  const verbMatch = text.match(/--recordings-dir\s+\S+\s+([a-z][a-z0-9_-]*)/);
  return verbMatch ? `${moduleName} ${verbMatch[1]}` : moduleName;
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect(timeoutMs = 15000) {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket open timeout')), timeoutMs);
      const onOpen = () => {
        clearTimeout(timer);
        cleanup();
        resolve();
      };
      const onError = (event) => {
        clearTimeout(timer);
        cleanup();
        reject(new Error(`CDP WebSocket error: ${event?.message || 'connection failed'}`));
      };
      const cleanup = () => {
        this.ws.removeEventListener('open', onOpen);
        this.ws.removeEventListener('error', onError);
      };
      this.ws.addEventListener('open', onOpen);
      this.ws.addEventListener('error', onError);
    });

    this.ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch (_error) {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    this.ws.addEventListener('close', () => {
      for (const [, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP WebSocket closed before response'));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}, timeoutMs = 60000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP WebSocket is not open (${method})`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, { awaitPromise = true, timeoutMs = 60000 } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    }, timeoutMs);
    if (res && res.exceptionDetails) {
      const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'CDP evaluation exception';
      throw new Error(desc);
    }
    return res?.result?.value;
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch (_error) {
        // ignore
      }
      this.ws = null;
    }
  }
}

async function waitForPageTarget(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (resp.ok) {
        const targets = await resp.json();
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && /index\.html/.test(t.url || ''))
          || targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) {
          return page;
        }
      }
    } catch (_error) {
      // DevTools HTTP endpoint not listening yet.
    }
    await delay(25);
  }
  throw new Error(`Timed out waiting for CDP page target on port ${port}`);
}

async function launchElectronWithCdp(appPath, workspace, timeoutMs = 30000) {
  const args = [
    `--user-data-dir=${workspace.userDataDir}`,
    '--remote-debugging-port=0',
  ];
  const env = buildIsolatedElectronEnv(workspace);
  const t0EpochMs = Date.now();
  const t0MonoNs = process.hrtime.bigint();
  const child = spawn(appPath, args, {
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let devtoolsReadyMs = null;
  let port = null;
  let cdp = null;

  try {
    const portPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for DevTools listening URL.\nstderr:\n${stderr}`));
      }, timeoutMs);

      const onStderr = (chunk) => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\/[^\s]+/);
        if (match && port === null) {
          devtoolsReadyMs = Number(process.hrtime.bigint() - t0MonoNs) / 1e6;
          port = Number(match[1]);
          clearTimeout(timer);
          resolve({ port, devtoolsReadyMs });
        }
      };
      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      child.stderr.on('data', onStderr);
      child.once('error', (error) => {
        if (port === null) {
          clearTimeout(timer);
          reject(error);
        }
      });
      child.once('exit', (code, signal) => {
        if (port === null) {
          clearTimeout(timer);
          reject(new Error(`Electron exited before DevTools ready (code=${code}, signal=${signal})\nstderr:\n${stderr}`));
        }
      });
    });

    const { port: resolvedPort, devtoolsReadyMs: resolvedDevtoolsMs } = await portPromise;
    const pageTarget = await waitForPageTarget(resolvedPort, timeoutMs);
    cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.connect(timeoutMs);
    await cdp.send('Runtime.enable', {}, 15000);

    return {
      child,
      cdp,
      t0EpochMs,
      t0MonoNs,
      devtoolsReadyMs: resolvedDevtoolsMs,
      getLogs: () => ({ stdout, stderr }),
    };
  } catch (error) {
    if (cdp) {
      cdp.close();
    }
    await terminateElectronTree(child);
    throw error;
  }
}

async function terminateElectronTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise((resolve) => {
    child.once('close', resolve);
    child.once('exit', resolve);
  });

  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch (_error) {
    try {
      child.kill('SIGTERM');
    } catch (_err) {
      // ignore
    }
  }

  const race = await Promise.race([
    exited.then(() => 'exited'),
    delay(4000).then(() => 'timeout'),
  ]);

  if (race === 'timeout') {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (_error) {
      try {
        child.kill('SIGKILL');
      } catch (_err) {
        // ignore
      }
    }
    await Promise.race([exited, delay(2000)]);
  }
}

async function runColdStartTrial(trialIndex, options, stagedHfModel, stagedMlxModel = null) {
  const trialDir = path.join(options.outputDir, 'trials', `cold-start-${trialIndex + 1}`);
  let session = null;

  try {
    const workspace = createIsolatedTrialWorkspace(trialDir, stagedHfModel, stagedMlxModel);
    session = await launchElectronWithCdp(options.appPath, workspace, 45000);
    const { child, cdp, t0EpochMs, t0MonoNs, devtoolsReadyMs } = session;
    const rendererProbe = await cdp.evaluate(`(async () => {
      const waitUntil = async (fn, limitMs = 30000) => {
        const deadline = performance.now() + limitMs;
        while (performance.now() < deadline) {
          if (fn()) return true;
          await new Promise((r) => setTimeout(r, 15));
        }
        return Boolean(fn());
      };

      const domOk = await waitUntil(() => (
        document.readyState === 'complete'
        && Boolean(window.electronAPI)
        && Boolean(document.getElementById('record-btn'))
      ));

      const sysInfoPromise = window.electronAPI.getSystemInfo();
      const meetingsPromise = window.electronAPI.listMeetings();
      const [sysInfo, meetings] = await Promise.all([sysInfoPromise, meetingsPromise]);

      const interactiveEpochMs = performance.timeOrigin + performance.now();
      return {
        domOk,
        hasRecordBtn: Boolean(document.getElementById('record-btn')),
        sysInfo,
        meetingsCount: Array.isArray(meetings) ? meetings.length : -1,
        interactiveEpochMs,
        timeOrigin: performance.timeOrigin,
      };
    })()`, { timeoutMs: 45000 });

    const rendererInteractiveMs = Number(process.hrtime.bigint() - t0MonoNs) / 1e6;

    // Also measure when app.js init() completes and wait for Chromium paint entries.
    const postInteractive = await cdp.evaluate(`(async () => {
      const deadline = performance.now() + 30000;
      let initDone = false;
      while (performance.now() < deadline) {
        const loading = document.getElementById('loading-screen');
        const loadingHidden = !loading || loading.classList.contains('hidden');
        if (loadingHidden && typeof isInitializing !== 'undefined' && !isInitializing) {
          initDone = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      const initDoneEpochMs = performance.timeOrigin + performance.now();

      const paintDeadline = performance.now() + 5000;
      const paints = {};
      while (performance.now() < paintDeadline) {
        for (const entry of performance.getEntriesByType('paint')) {
          paints[entry.name] = performance.timeOrigin + entry.startTime;
        }
        if (paints['first-paint'] && paints['first-contentful-paint']) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      return { initDone, initDoneEpochMs, paints };
    })()`, { timeoutMs: 35000 });
    const appInitCompleteMs = postInteractive.initDone
      ? Math.max(0, postInteractive.initDoneEpochMs - t0EpochMs)
      : Number(process.hrtime.bigint() - t0MonoNs) / 1e6;

    // Allow idle processes to settle briefly then sample process tree RSS.
    await delay(500);
    const treeSnap = sampleProcessTree(child.pid);
    const hasAnyHwm = treeSnap.processes.some((proc) => proc.vmHwmBytes != null);
    const maxHwmBytes = hasAnyHwm
      ? treeSnap.processes.reduce(
        (max, proc) => (proc.vmHwmBytes != null ? Math.max(max, proc.vmHwmBytes) : max),
        0,
      )
      : null;
    const sumHwmBytes = hasAnyHwm
      ? treeSnap.processes.reduce(
        (sum, proc) => sum + (proc.vmHwmBytes || 0),
        0,
      )
      : null;

    const firstPaintMs = postInteractive.paints['first-paint']
      ? Math.max(0, postInteractive.paints['first-paint'] - t0EpochMs)
      : null;
    const firstContentfulPaintMs = postInteractive.paints['first-contentful-paint']
      ? Math.max(0, postInteractive.paints['first-contentful-paint'] - t0EpochMs)
      : null;

    return {
      trial: trialIndex + 1,
      outcome: rendererProbe.domOk && rendererProbe.hasRecordBtn ? 'success' : 'failed',
      measurements_ms: {
        devtools_ready_ms: devtoolsReadyMs,
        first_paint_ms: firstPaintMs,
        first_contentful_paint_ms: firstContentfulPaintMs,
        renderer_interactive_ms: rendererInteractiveMs,
        app_init_complete_ms: appInitCompleteMs,
      },
      resources: {
        idle_process_count: treeSnap.pidCount,
        idle_electron_rss_bytes: treeSnap.electronRssBytes,
        idle_python_rss_bytes: treeSnap.pythonRssBytes,
        idle_total_rss_bytes: treeSnap.totalRssBytes,
        idle_max_process_hwm_bytes: maxHwmBytes,
        idle_sum_process_hwm_bytes: sumHwmBytes,
        processes: treeSnap.processes.map((proc) => ({
          role: proc.role,
          vm_rss_bytes: proc.vmRssBytes,
          vm_hwm_bytes: proc.vmHwmBytes,
        })),
      },
      app_info: rendererProbe.sysInfo,
    };
  } finally {
    if (session?.cdp) session.cdp.close();
    if (session?.child) await terminateElectronTree(session.child);
    fs.rmSync(trialDir, { recursive: true, force: true });
  }
}

async function runE2eTrial(trialIndex, mode, fixture5m, options, stagedHfModel, stagedCuda, stagedMlxModel = null) {
  const trialDir = path.join(options.outputDir, 'trials', `e2e-${mode}-${trialIndex + 1}`);
  let session = null;
  let procSampler = null;
  let vramPoller = null;

  try {
    const workspace = createIsolatedTrialWorkspace(trialDir, stagedHfModel, stagedMlxModel);

    const recordingAudioPath = path.join(workspace.userDataDir, 'recordings', 'bench-5m-16k-mono.wav');
    fs.copyFileSync(fixture5m.path, recordingAudioPath);

    if (mode === 'cuda') {
      const targetCudaRoot = path.join(workspace.userDataDir, 'ai-addons', 'cuda', 'python');
      fs.mkdirSync(path.dirname(targetCudaRoot), { recursive: true });
      fs.cpSync(stagedCuda.managedPythonRoot, targetCudaRoot, { recursive: true });
    }

    session = await launchElectronWithCdp(options.appPath, workspace, 45000);
    const { child, cdp } = session;
    // Wait for full renderer init before starting the E2E transcription measurement.
    await cdp.evaluate(`(async () => {
      const deadline = performance.now() + 30000;
      while (performance.now() < deadline) {
        const loading = document.getElementById('loading-screen');
        const loadingHidden = !loading || loading.classList.contains('hidden');
        if (
          document.readyState === 'complete'
          && window.electronAPI
          && loadingHidden
          && typeof isInitializing !== 'undefined'
          && !isInitializing
        ) {
          return true;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error('Timed out waiting for renderer init');
    })()`, { timeoutMs: 35000 });

    const baselineVramMiB = mode === 'cuda' ? await queryNvidiaSmiMiB() : null;

    // Install progress and queue-state listeners in renderer before t0.
    await cdp.evaluate(`(() => {
      window.__benchE2e = {
        t0Perf: null,
        firstProgressMs: null,
        progressEvents: 0,
        queueReadyMs: null,
        visibleMs: null,
        meetingId: null,
        error: null,
        onSettle: null,
        latestJobsById: {},
      };
      if (window.__benchUnsubProgress) window.__benchUnsubProgress();
      if (window.__benchUnsubQueue) window.__benchUnsubQueue();

      window.__benchUnsubProgress = window.electronAPI.onTranscriptionProgress(() => {
        if (window.__benchE2e.t0Perf !== null && window.__benchE2e.firstProgressMs === null) {
          window.__benchE2e.firstProgressMs = performance.now() - window.__benchE2e.t0Perf;
        }
        window.__benchE2e.progressEvents += 1;
      });

      window.__benchApplyQueueJob = (job, observedAtMs) => {
        if (!job) return;
        if (job.status === 'ready' && window.__benchE2e.queueReadyMs === null) {
          window.__benchE2e.queueReadyMs = (observedAtMs ?? performance.now()) - window.__benchE2e.t0Perf;
        } else if (job.status === 'failed' || job.status === 'cancelled') {
          window.__benchE2e.error = job.error || ('Job ended with status: ' + job.status);
        }
        if (typeof window.__benchE2e.onSettle === 'function') window.__benchE2e.onSettle();
      };

      window.__benchUnsubQueue = window.electronAPI.onTranscriptionQueueState((payload) => {
        const jobs = payload && Array.isArray(payload.jobs) ? payload.jobs : [];
        const nowMs = performance.now();
        for (const item of jobs) {
          if (item && item.meetingId != null) {
            window.__benchE2e.latestJobsById[String(item.meetingId)] = {
              status: item.status,
              error: item.error || null,
              seenAtMs: nowMs,
            };
          }
        }
        const targetId = window.__benchE2e.meetingId;
        if (!targetId) return;
        const job = jobs.find((item) => String(item.meetingId) === String(targetId));
        if (!job) return;
        window.__benchApplyQueueJob(job, nowMs);
      });
      return true;
    })()`);

    const t0MonoNs = process.hrtime.bigint();
    procSampler = startProcTreeSampler(child.pid, t0MonoNs, 50);
    if (mode === 'cuda') {
      vramPoller = startVramPoller(150);
    }

    const escapedAudioPath = JSON.stringify(recordingAudioPath);
    const e2eResult = await cdp.evaluate(`(async () => {
      const b = window.__benchE2e;
      b.t0Perf = performance.now();
      b.visibilityAtEnqueue = document.visibilityState;
      const enqueueResp = await window.electronAPI.finalizeRecordingTranscription({
        audioPath: ${escapedAudioPath},
        duration: ${fixture5m.durationSeconds},
        language: 'en',
        modelSize: 'small',
      });
      const enqueueMs = performance.now() - b.t0Perf;
      if (!enqueueResp || !enqueueResp.success || !enqueueResp.meeting || !enqueueResp.meeting.id) {
        throw new Error('finalizeRecordingTranscription failed: ' + JSON.stringify(enqueueResp));
      }
      b.meetingId = String(enqueueResp.meeting.id);
      const bufferedJob = b.latestJobsById && b.latestJobsById[b.meetingId];
      if (bufferedJob) {
        window.__benchApplyQueueJob(bufferedJob, bufferedJob.seenAtMs);
      } else if (typeof window.electronAPI.getTranscriptionQueueState === 'function') {
        const snapshot = await window.electronAPI.getTranscriptionQueueState().catch(() => null);
        const jobs = snapshot && Array.isArray(snapshot.jobs) ? snapshot.jobs : [];
        const currentJob = jobs.find((item) => String(item.meetingId) === b.meetingId);
        if (currentJob) {
          window.__benchApplyQueueJob(currentJob, performance.now());
        }
      }

      // Event-driven waits: a hidden or occluded window throttles renderer timers
      // (seconds to tens of seconds), so timer polling here would measure the
      // harness, not the app. IPC events and MutationObserver are not throttled.
      const waitForQueueReady = ${benchWaitForQueueReady.toString()};
      const waitForElement = ${benchWaitForElement.toString()};
      const phases = { visibility_at_enqueue: b.visibilityAtEnqueue };
      const mark = (name) => { phases[name] = performance.now() - b.t0Perf; };
      await waitForQueueReady(b, ${options.timeoutMs});
      mark('post_ready_start');
      phases.visibility_at_ready = document.visibilityState;
      phases.focused_at_ready = document.hasFocus();
      if (typeof activateTab === 'function') activateTab('history');
      if (typeof loadMeetingHistory === 'function') await loadMeetingHistory();
      mark('load_history_done');
      if (typeof selectMeeting === 'function') await selectMeeting(b.meetingId);
      mark('select_meeting_done');
      await waitForElement(document, '#meeting-transcript .history-transcript-segment', ${options.timeoutMs});
      b.visibleMs = performance.now() - b.t0Perf;

      const meetingRecord = await window.electronAPI.getMeeting(b.meetingId);
      const renderedSegCount = document.querySelectorAll('#meeting-transcript .history-transcript-segment').length;
      return {
        enqueueMs,
        firstProgressMs: b.firstProgressMs,
        progressEvents: b.progressEvents,
        queueReadyMs: b.queueReadyMs,
        visibleMs: b.visibleMs,
        postReadyPhasesMs: phases,
        renderedSegCount,
        transcriptionStatus: meetingRecord?.transcriptionStatus || null,
        transcriptionDevice: meetingRecord?.transcriptionDevice || null,
        transcriptionComputeType: meetingRecord?.transcriptionComputeType || null,
      };
    })()`, { timeoutMs: options.timeoutMs });

    const procStats = procSampler.stop();
    procSampler = null;
    const vramStats = vramPoller ? await vramPoller.stop() : null;
    vramPoller = null;

    if (mode === 'cuda' && e2eResult.transcriptionDevice !== 'cuda') {
      throw new Error(`Expected CUDA execution in E2E CUDA trial, got device=${e2eResult.transcriptionDevice}`);
    }
    if (mode === 'cpu' && e2eResult.transcriptionDevice !== 'cpu') {
      throw new Error(`Expected CPU execution in E2E CPU trial, got device=${e2eResult.transcriptionDevice}`);
    }
    if (mode === 'mps' && e2eResult.transcriptionDevice !== 'mps' && e2eResult.transcriptionDevice !== 'metal') {
      throw new Error(`Expected MPS/Metal execution in E2E MPS trial, got device=${e2eResult.transcriptionDevice}`);
    }

    return {
      trial: trialIndex + 1,
      mode,
      outcome: 'success',
      ipc_entrypoint: 'window.electronAPI.finalizeRecordingTranscription',
      measurements_ms: {
        enqueue_ipc_ms: e2eResult.enqueueMs,
        time_to_python_spawn_ms: procStats.firstPythonSpawnMs,
        time_to_transcriber_python_ms: procStats.firstTranscriberPythonMs,
        time_to_first_progress_ms: e2eResult.firstProgressMs,
        time_to_queue_ready_ms: e2eResult.queueReadyMs,
        time_to_transcript_visible_ms: e2eResult.visibleMs,
        post_ready_phases_ms: e2eResult.postReadyPhasesMs || UNAVAILABLE,
      },
      python_timeline_ms: procStats.pythonTimeline,
      resources: {
        proc_samples: procStats.sampleCount,
        peak_combined_rss_bytes: procStats.peakTotalRssBytes,
        peak_electron_rss_bytes: procStats.peakElectronRssBytes,
        peak_python_rss_bytes: procStats.peakPythonRssBytes,
        max_hwm_by_role_bytes: procStats.maxHwmByRole,
        baseline_vram_mib: baselineVramMiB,
        peak_vram_mib: vramStats ? vramStats.peakMiB : UNAVAILABLE,
        delta_vram_mib: vramStats && vramStats.peakMiB != null && baselineVramMiB != null
          ? Math.max(0, vramStats.peakMiB - baselineVramMiB)
          : UNAVAILABLE,
      },
      output: {
        progress_events: e2eResult.progressEvents,
        rendered_segment_count: e2eResult.renderedSegCount,
        transcription_status: e2eResult.transcriptionStatus,
        device: e2eResult.transcriptionDevice,
        compute_type: e2eResult.transcriptionComputeType,
      },
    };
  } finally {
    if (procSampler) procSampler.stop();
    if (vramPoller) await vramPoller.stop();
    if (session?.cdp) session.cdp.close();
    if (session?.child) await terminateElectronTree(session.child);
    if (options.keepTrials) {
      // Diagnostic mode: keep the isolated profile and the app's stdout/stderr.
      if (session?.getLogs) {
        const logs = session.getLogs();
        fs.mkdirSync(trialDir, { recursive: true });
        fs.writeFileSync(path.join(trialDir, 'electron-stdout.log'), logs.stdout, 'utf8');
        fs.writeFileSync(path.join(trialDir, 'electron-stderr.log'), logs.stderr, 'utf8');
      }
      console.error(`[baseline] Kept trial directory: ${trialDir}`);
    } else {
      fs.rmSync(trialDir, { recursive: true, force: true });
    }
  }
}

async function runWhisperWorkerTrial(trialIndex, fixture, mode, options, stagedHfModel, stagedCuda, stagedMlxModel = null) {
  const trialDir = path.join(options.outputDir, 'trials', `whisper-${fixture.id}-${mode}-${trialIndex + 1}`);
  const workspace = createIsolatedTrialWorkspace(trialDir, stagedHfModel, stagedMlxModel);
  const outputMd = path.join(trialDir, 'transcript.md');

  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: workspace.trialHome,
    PYTHONPATH: options.backendDir,
    AVANEVIS_PACKAGED: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
    HF_HUB_VERBOSITY: 'error',
    HF_HUB_DISABLE_XET: '1',
    AVANEVIS_TRANSCRIPTION_LOCAL_FILES_ONLY: '1',
    AVANEVIS_TRANSCRIPTION_HF_CACHE_DIR: workspace.hfHubDir,
    HF_HUB_CACHE: workspace.hfHubDir,
    HF_HOME: workspace.hfHome,
    ORT_DISABLE_TELEMETRY: '1',
    ORT_RUNNING_UNIT_TESTS: '1',
    HF_TOKEN: '',
    HUGGINGFACE_HUB_TOKEN: '',
    HUGGING_FACE_HUB_TOKEN: '',
    HF_TOKEN_PATH: os.devNull,
  };

  if (mode === 'cuda') {
    env.AVANEVIS_LINUX_CUDA_REQUIRED = '1';
    env.LD_LIBRARY_PATH = stagedCuda.ldLibraryPath;
  }

  const baselineVramMiB = mode === 'cuda' ? await queryNvidiaSmiMiB() : null;
  let vramPoller = mode === 'cuda' ? startVramPoller(150) : null;

  const args = [
    DEFAULT_WORKER_SCRIPT,
    '--audio', fixture.path,
    '--output', outputMd,
    '--model', 'small',
    '--language', 'en',
    '--device', mode,
  ];

  const t0MonoNs = process.hrtime.bigint();
  let childProc = null;
  let peakSampledRssBytes = 0;

  try {
    const { code, stdout, stderr, wallMs } = await new Promise((resolve, reject) => {
      childProc = spawn(options.pythonExe, args, {
        cwd: options.backendDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const sampler = setInterval(() => {
        if (!childProc || !childProc.pid) return;
        const mem = sampleSinglePidRssBytes(childProc.pid);
        if (!mem) return;
        if (mem.vmRssBytes != null && mem.vmRssBytes > peakSampledRssBytes) {
          peakSampledRssBytes = mem.vmRssBytes;
        }
        if (mem.vmHwmBytes != null && mem.vmHwmBytes > peakSampledRssBytes) {
          peakSampledRssBytes = mem.vmHwmBytes;
        }
      }, 50);

      let out = '';
      let err = '';
      childProc.stdout.on('data', (chunk) => { out += chunk.toString(); });
      childProc.stderr.on('data', (chunk) => { err += chunk.toString(); });

      const timeoutTimer = setTimeout(() => {
        try {
          childProc.kill('SIGKILL');
        } catch (_e) {
          // ignore
        }
        clearInterval(sampler);
        reject(new Error(`Whisper worker timed out after ${options.timeoutMs} ms`));
      }, options.timeoutMs);

      childProc.once('error', (error) => {
        clearTimeout(timeoutTimer);
        clearInterval(sampler);
        reject(error);
      });

      childProc.once('close', (exitCode) => {
        clearTimeout(timeoutTimer);
        clearInterval(sampler);
        const elapsedMs = Number(process.hrtime.bigint() - t0MonoNs) / 1e6;
        resolve({ code: exitCode, stdout: out, stderr: err, wallMs: elapsedMs });
      });
    });

    const vramStats = vramPoller ? await vramPoller.stop() : null;
    vramPoller = null;
    if (code !== 0) {
      throw new Error(`Whisper worker exited with code ${code}: ${stderr}`);
    }
    const parsed = JSON.parse(stdout.trim());
    if (parsed.outcome !== 'success') {
      throw new Error(`Whisper worker reported failure: ${stdout}`);
    }
    const expectedDevice = mode === 'cuda' ? 'cuda' : (mode === 'mps' ? 'mps' : 'cpu');
    const expectedCompute = (mode === 'cuda' || mode === 'mps') ? 'float16' : 'int8';
    if (parsed.output.device !== expectedDevice || parsed.output.compute_type !== expectedCompute) {
      throw new Error(`Unexpected device/compute_type: ${parsed.output.device}/${parsed.output.compute_type}`);
    }

    const rtf = computeRtf(wallMs, fixture.durationSeconds);
    const decodeRtf = computeRtf(parsed.measurements_ms.decode_ms, fixture.durationSeconds);
    const realtimeX = computeRealtimeX(wallMs, fixture.durationSeconds);
    const peakRssBytes = Math.max(
      parsed.resources.peak_rss_bytes || 0,
      parsed.resources.vm_hwm_bytes || 0,
      peakSampledRssBytes,
    );

    return {
      trial: trialIndex + 1,
      fixture_id: fixture.id,
      duration_s: fixture.durationSeconds,
      mode,
      outcome: 'success',
      measurements_ms: {
        ...parsed.measurements_ms,
        fresh_process_wall_ms: wallMs,
      },
      metrics: {
        rtf,
        decode_rtf: decodeRtf,
        realtime_x: realtimeX,
      },
      resources: {
        ...parsed.resources,
        peak_rss_bytes: peakRssBytes,
        baseline_vram_mib: baselineVramMiB,
        peak_vram_mib: vramStats ? vramStats.peakMiB : UNAVAILABLE,
        delta_vram_mib: vramStats && vramStats.peakMiB != null && baselineVramMiB != null
          ? Math.max(0, vramStats.peakMiB - baselineVramMiB)
          : UNAVAILABLE,
      },
      output: parsed.output,
      versions: parsed.versions,
    };
  } finally {
    if (vramPoller) await vramPoller.stop();
    fs.rmSync(trialDir, { recursive: true, force: true });
  }
}

function collectHostSnapshot(options) {
  const safeExec = (cmd, args) => {
    try {
      return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000 }).trim();
    } catch (_error) {
      return UNAVAILABLE;
    }
  };
  const safeRead = (filePath) => {
    try {
      return fs.readFileSync(filePath, 'utf8').trim();
    } catch (_error) {
      return UNAVAILABLE;
    }
  };

  if (process.platform === 'darwin') {
    const productName = safeExec('sw_vers', ['-productName']);
    const productVersion = safeExec('sw_vers', ['-productVersion']);
    const buildVersion = safeExec('sw_vers', ['-buildVersion']);
    const swVersParts = [productName, productVersion, buildVersion].filter((v) => v && v !== UNAVAILABLE);
    const cpuBrand = safeExec('sysctl', ['-n', 'machdep.cpu.brand_string']);
    const hwMemRaw = safeExec('sysctl', ['-n', 'hw.memsize']);
    const hwMemBytes = Number(hwMemRaw);
    return {
      os_release: swVersParts.length > 0 ? swVersParts.join(' ') : UNAVAILABLE,
      macos_product_name: productName,
      macos_product_version: productVersion,
      macos_build_version: buildVersion,
      kernel: safeExec('uname', ['-r']),
      arch: process.arch,
      platform: process.platform,
      cpu_model: (cpuBrand && cpuBrand !== UNAVAILABLE) ? cpuBrand : ((os.cpus()[0] && os.cpus()[0].model) || UNAVAILABLE),
      cpu_logical_cores: os.cpus().length,
      total_ram_bytes: Number.isFinite(hwMemBytes) && hwMemBytes > 0 ? hwMemBytes : os.totalmem(),
      cpu_governor: UNAVAILABLE,
      cpu_epp: UNAVAILABLE,
      acpi_platform_profile: UNAVAILABLE,
      gpu_info: cpuBrand !== UNAVAILABLE ? `${cpuBrand} (Apple Silicon Metal/MPS)` : 'Apple Silicon Metal/MPS',
      node_version: process.version,
      git_commit: safeExec('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD']),
      ffmpeg_version: safeExec(options.ffmpegPath, ['-version']).split('\n')[0] || UNAVAILABLE,
      os_page_cache_state: 'not dropped (clean-profile userData/MLX cache; warm OS page cache caveat documented)',
    };
  }

  return {
    os_release: safeRead('/etc/os-release'),
    kernel: safeExec('uname', ['-r']),
    arch: process.arch,
    platform: process.platform,
    cpu_model: (os.cpus()[0] && os.cpus()[0].model) || UNAVAILABLE,
    cpu_logical_cores: os.cpus().length,
    total_ram_bytes: os.totalmem(),
    cpu_governor: safeRead('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor'),
    cpu_epp: safeRead('/sys/devices/system/cpu/cpu0/cpufreq/energy_performance_preference'),
    acpi_platform_profile: safeRead('/sys/firmware/acpi/platform_profile'),
    gpu_info: safeExec('nvidia-smi', ['--query-gpu=name,driver_version,memory.total', '--format=csv,noheader']),
    node_version: process.version,
    git_commit: safeExec('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD']),
    ffmpeg_version: safeExec(options.ffmpegPath, ['-version']).split('\n')[0] || UNAVAILABLE,
    os_page_cache_state: 'not dropped (clean-profile userData/HF cache; warm OS page cache caveat documented)',
  };
}

function summarizeColdStart(trials) {
  const ok = trials.filter((t) => t.outcome === 'success');
  return {
    trials: ok.length,
    devtools_ready_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.devtools_ready_ms)),
    first_paint_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.first_paint_ms)),
    first_contentful_paint_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.first_contentful_paint_ms)),
    renderer_interactive_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.renderer_interactive_ms)),
    app_init_complete_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.app_init_complete_ms)),
    idle_total_rss_bytes: computeSummaryStats(ok.map((t) => t.resources.idle_total_rss_bytes)),
    idle_max_process_hwm_bytes: computeSummaryStats(ok.map((t) => t.resources.idle_max_process_hwm_bytes)),
  };
}

function summarizeE2e(trials) {
  const grouped = {};
  for (const mode of ['cpu', 'cuda', 'mps']) {
    const ok = trials.filter((t) => t.mode === mode && t.outcome === 'success');
    if (ok.length === 0) continue;
    grouped[mode] = {
      trials: ok.length,
      enqueue_ipc_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.enqueue_ipc_ms)),
      time_to_python_spawn_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.time_to_python_spawn_ms)),
      time_to_transcriber_python_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.time_to_transcriber_python_ms)),
      time_to_first_progress_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.time_to_first_progress_ms)),
      time_to_queue_ready_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.time_to_queue_ready_ms)),
      time_to_transcript_visible_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.time_to_transcript_visible_ms)),
      peak_combined_rss_bytes: computeSummaryStats(ok.map((t) => t.resources.peak_combined_rss_bytes)),
      peak_electron_rss_bytes: computeSummaryStats(ok.map((t) => t.resources.peak_electron_rss_bytes)),
      peak_python_rss_bytes: computeSummaryStats(ok.map((t) => t.resources.peak_python_rss_bytes)),
      peak_vram_mib: computeSummaryStats(ok.map((t) => t.resources.peak_vram_mib)),
      delta_vram_mib: computeSummaryStats(ok.map((t) => t.resources.delta_vram_mib)),
    };
  }
  return grouped;
}

function summarizeWhisper(trials) {
  const grouped = {};
  for (const fixtureId of ['5m', '15m']) {
    for (const mode of ['cpu', 'cuda', 'mps']) {
      const ok = trials.filter((t) => t.fixture_id === fixtureId && t.mode === mode && t.outcome === 'success');
      if (ok.length === 0) continue;
      grouped[`${fixtureId}_${mode}`] = {
        trials: ok.length,
        import_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.import_ms)),
        model_load_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.model_load_ms)),
        decode_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.decode_ms)),
        worker_total_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.worker_total_ms)),
        fresh_process_wall_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.fresh_process_wall_ms)),
        cpu_time_ms: computeSummaryStats(ok.map((t) => t.measurements_ms.cpu_time_ms)),
        rtf: computeSummaryStats(ok.map((t) => t.metrics.rtf)),
        decode_rtf: computeSummaryStats(ok.map((t) => t.metrics.decode_rtf)),
        realtime_x: computeSummaryStats(ok.map((t) => t.metrics.realtime_x)),
        peak_rss_bytes: computeSummaryStats(ok.map((t) => t.resources.peak_rss_bytes)),
        peak_vram_mib: computeSummaryStats(ok.map((t) => t.resources.peak_vram_mib)),
        delta_vram_mib: computeSummaryStats(ok.map((t) => t.resources.delta_vram_mib)),
      };
    }
  }
  return grouped;
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    console.log([
      'Usage: node scripts/benchmarks/v0_5_performance_baseline.js --output-dir /tmp/avanevis-perf-run [options]',
      '',
      'Options:',
      '  --output-dir <path>      Required output/staging directory OUTSIDE git repo root',
      '  --trials <n>             Number of trials per measurement cell (default: 3)',
      '  --suite <name>           all | fixtures | cold-start | e2e | whisper (default: all)',
      '  --timeout-ms <n>         Per-trial timeout in ms (default: 1200000)',
      '  --app-path <path>        Packaged Electron executable path',
      '  --python-exe <path>      Packaged Python 3 executable path',
      '  --backend-dir <path>     Packaged backend directory',
      '  --ffmpeg <path>          Bundled ffmpeg executable path',
      '  --source-wav <path>      Source WAV fixture used to loop 5m/15m fixtures',
      '  --hf-source <path>       Read-only Whisper small HF cache directory',
      '  --mlx-source <path>      Read-only MLX Whisper small cache directory (macOS)',
      '  --cuda-wheelhouse <path> Read-only CUDA 12 wheelhouse directory',
      '  --modes <list>           Comma-separated subset of cpu,cuda,mps (default: all for the platform)',
      '  --keep-trials            Keep E2E trial directories and app stdout/stderr for diagnosis',
    ].join('\n'));
    return 0;
  }

  if (options.suite === 'whisper') {
    throw new Error('The Whisper suite was removed with Whisper in H-3; its worker no longer exists.');
  }

  options.outputDir = validateOutputDirOutsideRepo(options.outputDir);
  fs.mkdirSync(options.outputDir, { recursive: true });

  console.error(`[baseline] Output dir: ${options.outputDir}`);
  const host = collectHostSnapshot(options);
  let fixtureManifest = null;
  if (options.suite !== 'cold-start') {
    console.error('[baseline] Generating deterministic 5m and 15m speech fixtures...');
    fixtureManifest = generateDeterministicFixtures(options.outputDir, options.ffmpegPath, options.sourceWav);
  }

  if (options.suite === 'fixtures') {
    const out = { host, fixtures: fixtureManifest };
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }

  let stagedHfModel = null;
  let stagedMlxModel = null;
  let stagedCuda = null;
  if (options.suite === 'all' || options.suite === 'e2e' || options.suite === 'whisper') {
    if (process.platform === 'darwin') {
      console.error('[baseline] Staging read-only MLX Whisper small cache...');
      stagedMlxModel = stageReadOnlyMlxModel(options.outputDir, options.mlxSource);
    } else {
      console.error('[baseline] Staging read-only Whisper small HF cache...');
      stagedHfModel = stageReadOnlyHfModel(options.outputDir, options.hfSource);
      if (!options.modes || options.modes.includes('cuda')) {
        console.error('[baseline] Staging and verifying Linux CUDA 12 runtime...');
        stagedCuda = await stageVerifiedLinuxCuda12(options.outputDir, options.cudaWheelhouse, options.pythonExe);
      }
    }
  }

  const platformModes = process.platform === 'darwin' ? ['mps'] : ['cpu', 'cuda'];
  const modes = options.modes ? platformModes.filter((mode) => options.modes.includes(mode)) : platformModes;
  if (modes.length === 0) {
    throw new Error(`--modes selects no mode supported on ${process.platform} (supported: ${platformModes.join(', ')})`);
  }

  const coldStartTrials = [];
  if (options.suite === 'all' || options.suite === 'cold-start') {
    for (let i = 0; i < options.trials; i += 1) {
      console.error(`[baseline] Cold start trial ${i + 1}/${options.trials}...`);
      coldStartTrials.push(await runColdStartTrial(i, options, stagedHfModel, stagedMlxModel));
    }
  }

  const e2eTrials = [];
  if (options.suite === 'all' || options.suite === 'e2e') {
    for (const mode of modes) {
      for (let i = 0; i < options.trials; i += 1) {
        console.error(`[baseline] E2E TTFT (${mode}) trial ${i + 1}/${options.trials}...`);
        e2eTrials.push(await runE2eTrial(i, mode, fixtureManifest.fixtures['5m'], options, stagedHfModel, stagedCuda, stagedMlxModel));
      }
    }
  }

  const whisperTrials = [];
  // Whisper left in H-3: 'all' no longer runs the Whisper worker suite.
  if (options.suite === 'whisper' && fs.existsSync(DEFAULT_WORKER_SCRIPT)) {
    for (const fixtureId of ['5m', '15m']) {
      for (const mode of modes) {
        for (let i = 0; i < options.trials; i += 1) {
          console.error(`[baseline] Whisper small (${fixtureId}, ${mode}) trial ${i + 1}/${options.trials}...`);
          whisperTrials.push(await runWhisperWorkerTrial(
            i,
            fixtureManifest.fixtures[fixtureId],
            mode,
            options,
            stagedHfModel,
            stagedCuda,
            stagedMlxModel,
          ));
        }
      }
    }
  }

  const stagedModelReport = stagedHfModel
    ? {
      folder: stagedHfModel.modelFolderName,
      snapshot_revision: stagedHfModel.snapshotRevision,
      files: stagedHfModel.modelFiles,
    }
    : (stagedMlxModel
      ? {
        folder: stagedMlxModel.modelFolderName,
        files: stagedMlxModel.modelFiles,
      }
      : UNAVAILABLE);

  const report = {
    report_version: 1,
    generated_at_iso: new Date().toISOString(),
    host,
    fixtures: fixtureManifest || UNAVAILABLE,
    staged_model: stagedModelReport,
    staged_cuda: stagedCuda ? {
      wheels: stagedCuda.wheels,
      verified_library_count: stagedCuda.verifiedLibraryCount,
    } : UNAVAILABLE,
    trials: {
      cold_start: coldStartTrials,
      e2e_ttft: e2eTrials,
      whisper_worker: whisperTrials,
    },
    summaries: {
      cold_start: summarizeColdStart(coldStartTrials),
      e2e_ttft: summarizeE2e(e2eTrials),
      whisper_worker: summarizeWhisper(whisperTrials),
    },
  };

  const reportPath = path.join(options.outputDir, 'v0_5_performance_baseline_report.json');
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.error(`[baseline] Wrote report: ${reportPath}`);
  console.log(JSON.stringify(report, null, 2));
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((error) => {
    console.error(`[baseline] ERROR: ${error && error.stack ? error.stack : error}`);
    process.exit(1);
  });
}

module.exports = {
  REPO_ROOT,
  VALID_SUITES,
  validateOutputDirOutsideRepo,
  resolveWithExistingParentRealpath,
  computeSummaryStats,
  computeRtf,
  computeRealtimeX,
  parseProcStatusMemory,
  parsePsProcessTable,
  parseNvidiaSmiMemoryMiB,
  parseCliArgs,
  classifyProcRole,
  stageReadOnlyMlxModel,
  createIsolatedTrialWorkspace,
  collectHostSnapshot,
  summarizeColdStart,
  summarizeE2e,
  summarizeWhisper,
  benchWaitForQueueReady,
  benchWaitForElement,
  summarizePythonCmdline,
};
