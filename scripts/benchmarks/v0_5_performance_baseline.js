#!/usr/bin/env node
'use strict';

/**
 * Repeatable v0.5.0 performance baseline harness (Workstream B — measure first).
 *
 * Measures on an isolated clean profile (never touching user config or HF cache):
 *   1. Deterministic 5m and 15m 16 kHz mono PCM S16LE speech fixtures (outside git)
 *   2. Metric 1: Packaged Electron cold start + idle process-tree RSS (3 trials)
 *   3. Metric 2: End-to-end time-to-first-transcript via live Electron IPC over CDP
 *                with Parakeet v3
 *
 * Pure helpers are exported for focused unit tests in
 * tests/js/v0-5-performance-baseline.test.js.
 */

const crypto = require('node:crypto');
const { execFile, execFileSync, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const REPO_ROOT = path.resolve(__dirname, '../..');
const { assertPackagedParakeetRenderer } = require('../../build/check-packaged-transcription');
const { resolvePythonRuntimeLayout } = require('../../src/main/python-runtime');
const { listSupportedTargets, PARAKEET_MODEL_ID } = require('../../src/main/transcription-engine-catalog');

function resolvePackagedPaths(platform, repoRoot, appPath) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const layout = resolvePythonRuntimeLayout(platform);
  const dist = paths.join(repoRoot, 'dist');
  const defaultApp = {
    darwin: paths.join(dist, 'mac-arm64', 'AvaNevis.app', 'Contents', 'MacOS', 'AvaNevis'),
    linux: paths.join(dist, 'linux-unpacked', 'avanevis'),
    win32: paths.join(dist, 'win-unpacked', 'AvaNevis.exe'),
  }[platform];
  const executable = appPath || defaultApp;
  const executableDir = paths.dirname(executable);
  const resources = platform === 'darwin'
    ? paths.join(executableDir, '..', 'Resources')
    : paths.join(executableDir, 'resources');
  return {
    appPath: executable,
    resourcesDir: resources,
    pythonExe: paths.join(resources, ...layout.packagedPythonSegments),
    backendDir: paths.join(resources, 'backend'),
    packagedFfmpeg: paths.join(resources, ...layout.packagedFfmpegSegments),
    buildFfmpeg: paths.join(repoRoot, 'build', 'resources', ...layout.packagedFfmpegSegments),
  };
}

function resolveBenchmarkTargets(platform, arch, modes = null) {
  const targets = listSupportedTargets()
    .filter((target) => target.platform === platform && target.arch === arch)
    .map(({ adapterId, device }) => ({
      mode: device === 'metal' ? 'mps' : device,
      selection: { engine: 'parakeet', adapterId, device, language: 'auto' },
    }))
    .sort((a, b) => a.mode.localeCompare(b.mode));
  const selected = modes ? targets.filter(({ mode }) => modes.includes(mode)) : targets;
  if (!selected.length || (modes && selected.length !== modes.length)) {
    const supported = targets.map(({ mode }) => mode).join(', ') || 'none';
    throw new Error(`Unsupported E2E modes on ${platform} ${arch} (supported: ${supported})`);
  }
  return selected;
}

const DEFAULT_SOURCE_WAV = path.join(REPO_ROOT, 'tests', 'fixtures', 'speakrs-two-speaker-16k.wav');
const VALID_SUITES = new Set(['all', 'fixtures', 'cold-start', 'e2e']);
const VALID_MODES = new Set(['cpu', 'cuda', 'mps']);
const UNAVAILABLE = 'unavailable';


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
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Refuse --output-dir inside or containing the git repository root or user profile caches.
 */
function validateOutputDirOutsideRepo(outputDir, {
  repoRoot = REPO_ROOT,
  homeDir = os.homedir(),
  env = process.env,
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
    path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'avanevis'),
    path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'AvaNevis'),
    path.join(env.XDG_CACHE_HOME || path.join(homeDir, '.cache'), 'huggingface'),
    path.join(env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'AvaNevis'),
    path.join(env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local'), 'AvaNevis'),
    ...[env.HF_HOME, env.HF_HUB_CACHE, env.HUGGINGFACE_HUB_CACHE].filter(Boolean),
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
    appPath: defaults.appPath,
    pythonExe: defaults.pythonExe,
    backendDir: defaults.backendDir,
    ffmpegPath: defaults.ffmpegPath,
    sourceWav: defaults.sourceWav || DEFAULT_SOURCE_WAV,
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
  const packaged = resolvePackagedPaths(process.platform, REPO_ROOT, options.appPath);
  options.appPath = packaged.appPath;
  options.pythonExe ??= packaged.pythonExe;
  options.backendDir ??= packaged.backendDir;
  options.ffmpegPath ??= fs.existsSync(packaged.packagedFfmpeg) ? packaged.packagedFfmpeg : packaged.buildFfmpeg;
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

function generateDeterministicFixtures(outputDir, ffmpegPath, sourceWav, { include15m = true } = {}) {
  if (!fs.existsSync(ffmpegPath)) {
    throw new Error(`Missing ffmpeg binary: ${ffmpegPath}`);
  }
  if (!fs.existsSync(sourceWav)) {
    throw new Error(`Missing source speech WAV fixture: ${sourceWav}`);
  }

  const fixturesDir = path.join(outputDir, 'fixtures');
  fs.mkdirSync(fixturesDir, { recursive: true });
  if (fs.lstatSync(fixturesDir).isSymbolicLink()) {
    throw new Error('The benchmark fixtures directory must not be a symlink or junction.');
  }

  const specs = [
    { id: '5m', fileName: 'speech-5m-16k-mono.wav', durationSeconds: 300 },
  ];
  if (include15m) {
    specs.push({ id: '15m', fileName: 'speech-15m-16k-mono.wav', durationSeconds: 900 });
  }

  const generated = {};
  for (const spec of specs) {
    const targetPath = path.join(fixturesDir, spec.fileName);
    const temporaryDir = fs.mkdtempSync(path.join(fixturesDir, 'fixture-'));
    const temporaryPath = path.join(temporaryDir, spec.fileName);
    let meta;
    try {
      execFileSync(ffmpegPath, [
        '-v', 'error',
        '-y',
        '-stream_loop', '-1',
        '-i', sourceWav,
        '-t', String(spec.durationSeconds),
        '-ar', '16000',
        '-ac', '1',
        '-c:a', 'pcm_s16le',
        temporaryPath,
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

      meta = inspectWavHeader(temporaryPath);
      const expectedMs = spec.durationSeconds * 1000;
      if (meta.sampleRate !== 16000 || meta.channels !== 1 || meta.bitsPerSample !== 16) {
        throw new Error(`Unexpected WAV format for ${spec.fileName}: ${JSON.stringify(meta)}`);
      }
      if (Math.abs(meta.durationMs - expectedMs) > 1) {
        throw new Error(`Unexpected WAV duration for ${spec.fileName}: ${meta.durationMs} ms != ${expectedMs} ms`);
      }
      fs.renameSync(temporaryPath, targetPath);
    } finally {
      fs.rmSync(temporaryDir, { recursive: true, force: true });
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

function createIsolatedTrialWorkspace(outputDir, label) {
  const safeLabel = process.platform === 'win32'
    ? String(label || 't')
      .replace(/^e2e-/, 'e')
      .replace(/^cold-start-/, 'cs')
      .replace(/^stage-/, 's')
    : label;
  const baseDir = fs.mkdtempSync(path.join(outputDir, `${safeLabel}-`));
  const userDataDir = path.join(baseDir, process.platform === 'win32' ? 'u' : 'userData');
  const trialHome = path.join(baseDir, 'home');
  const hfHome = path.join(trialHome, '.cache', 'huggingface');
  const hfHubDir = path.join(hfHome, 'hub');
  const xdgConfig = path.join(baseDir, 'xdg-config');
  const xdgCache = path.join(baseDir, 'xdg-cache');
  const xdgData = path.join(baseDir, 'xdg-data');
  const xdgState = path.join(baseDir, 'xdg-state');
  const appData = path.join(trialHome, 'AppData', 'Roaming');
  const localAppData = path.join(trialHome, 'AppData', 'Local');
  const tempDir = path.join(baseDir, 'temp');
  const dirs = [path.join(userDataDir, 'recordings'), hfHubDir, xdgConfig, xdgCache,
    xdgData, xdgState, appData, localAppData, tempDir];
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });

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
    appData,
    localAppData,
    tempDir,
  };
}

function buildIsolatedElectronEnv(
  workspace,
  realHome = os.homedir(),
  { platform = process.platform, baseEnv = process.env, fsModule = fs } = {},
) {
  const env = {
    PATH: baseEnv.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: workspace.trialHome,
    TMPDIR: workspace.tempDir,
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
    if (baseEnv[key]) {
      env[key] = baseEnv[key];
    }
  }

  if (platform === 'win32') {
    env.USERPROFILE = workspace.trialHome;
    env.APPDATA = workspace.appData;
    env.LOCALAPPDATA = workspace.localAppData;
    env.TEMP = workspace.tempDir;
    env.TMP = workspace.tempDir;
    for (const key of [
      'SystemRoot',
      'SystemDrive',
      'WINDIR',
      'ComSpec',
      'PATHEXT',
      'ProgramData',
      'ProgramFiles',
      'ProgramFiles(x86)',
      'ProgramW6432',
      'CUDA_PATH',
      'CUDNN_PATH',
    ]) {
      if (baseEnv[key]) env[key] = baseEnv[key];
    }
    for (const [key, value] of Object.entries(baseEnv)) {
      if (value && /^CUDA_PATH_V(?:12|13)_\d+$/i.test(key)) {
        env[key] = value;
      }
    }
    return env;
  }

  const xauth = baseEnv.XAUTHORITY || path.join(realHome, '.Xauthority');
  if (fsModule.existsSync(xauth)) {
    env.XAUTHORITY = xauth;
  }
  return env;
}

function classifyProcRole(pid, rootPid, cmdline, name = '') {
  if (pid === rootPid) return 'main';
  if (/--type=renderer\b/.test(cmdline)) return 'renderer';
  if (/--type=gpu-process\b/.test(cmdline)) return 'gpu';
  if (/--type=utility\b/.test(cmdline)) return 'utility';
  if (/--type=zygote\b/.test(cmdline)) return 'zygote';
  const python = name
    ? /^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(name)
    : /(?:^|[\\/])python(?:\d+(?:\.\d+)*)?(?:\.exe)?(?=["\s]|$)/i.test(cmdline);
  return python ? 'python' : 'other';
}

function parsePsProcessTable(psOutput, rootPid) {
  const entries = [];
  for (const line of String(psOutput || '').split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const cmdline = match[4].trim();
    // macOS ps can report only the parenthesized executable name without argv.
    const name = cmdline.match(/^\(([^()]+)\)$/)?.[1];
    entries.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      vmRssBytes: Number(match[3]) * 1024,
      vmHwmBytes: null,
      cmdline,
      name,
    });
  }
  return summarizeProcessTree(entries, rootPid);
}

function parseWindowsProcessTable(output, rootPid) {
  let rows;
  try {
    rows = JSON.parse(String(output || '').replace(/^\uFEFF/, ''));
  } catch (_error) {
    return summarizeProcessTree([], rootPid);
  }
  const entries = [];
  const parseBytes = (value, scale = 1) => {
    if (!/^\d+$/.test(String(value))) return null;
    const bytes = Number(value) * scale;
    return Number.isSafeInteger(bytes) ? bytes : null;
  };
  for (const row of Array.isArray(rows) ? rows : [rows]) {
    const pid = row?.ProcessId;
    const ppid = row?.ParentProcessId;
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue;
    entries.push({
      pid,
      ppid,
      name: String(row.Name || ''),
      cmdline: String(row.CommandLine || ''),
      createdAt: parseBytes(row.CreatedAt),
      // Win32_Process reports current working set in bytes and peak in KiB.
      vmRssBytes: parseBytes(row.WorkingSetSize),
      vmHwmBytes: parseBytes(row.PeakWorkingSetSize, 1024),
    });
  }
  return summarizeProcessTree(entries, rootPid);
}

function summarizeProcessTree(entries, rootPid) {
  const byPid = new Map(entries.map((entry) => [entry.pid, entry]));
  const childrenByPpid = new Map();
  for (const entry of byPid.values()) {
    const parent = byPid.get(entry.ppid);
    if (!parent || (entry.createdAt != null && parent.createdAt != null && entry.createdAt < parent.createdAt)) {
      continue;
    }
    if (!childrenByPpid.has(entry.ppid)) childrenByPpid.set(entry.ppid, []);
    childrenByPpid.get(entry.ppid).push(entry.pid);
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
    const role = classifyProcRole(pid, rootPid, entry.cmdline, entry.name);
    if (role === 'python') {
      pythonRssBytes += entry.vmRssBytes ?? 0;
    } else {
      electronRssBytes += entry.vmRssBytes ?? 0;
    }
    processes.push({
      pid,
      role,
      cmdline: entry.cmdline,
      vmRssBytes: entry.vmRssBytes,
      vmHwmBytes: entry.vmHwmBytes,
      createdAt: entry.createdAt,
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

function resolvePowerShellExecutable(env = process.env) {
  const systemRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const candidate = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return process.platform === 'win32' && fs.existsSync(candidate) ? candidate : 'powershell.exe';
}

function resolveNvidiaSmiExecutable(platform = process.platform, env = process.env, fsModule = fs) {
  if (platform === 'win32') {
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const systemRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
    for (const candidate of [
      path.win32.join(programFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'),
      path.win32.join(systemRoot, 'System32', 'nvidia-smi.exe'),
    ]) {
      if (fsModule.existsSync(candidate)) return candidate;
    }
  }
  return 'nvidia-smi';
}

const WINDOWS_CIM_QUERY_EXPR = [
  'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate,WorkingSetSize,PeakWorkingSetSize |',
  "Select-Object ProcessId,ParentProcessId,Name,CommandLine,WorkingSetSize,PeakWorkingSetSize,@{Name='CreatedAt';Expression={ if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } }} |",
  'ConvertTo-Json -Compress',
].join(' ');

function queryWindowsProcessTable() {
  // PowerShell emits UTF-8 JSON so spaces, Unicode paths, and commas in command
  // lines survive intact. Capture creation times to exclude reused parent PIDs.
  const script = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    WINDOWS_CIM_QUERY_EXPR,
  ].join('\n');
  return new Promise((resolve, reject) => {
    execFile(resolvePowerShellExecutable(), ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) {
        reject(new Error(`Windows CIM process query failed (${error.code ?? error.signal ?? error.name})`));
        return;
      }
      resolve(stdout);
    });
  });
}

// Persistent PowerShell worker avoids cold-starting .NET CLR every 500 ms during
// CPU-bound Windows VM benchmarks.
function createWindowsProcessTableClient() {
  const loopScript = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    'while (($line = [Console]::In.ReadLine()) -ne $null) {',
    '  if ($line -eq "QUIT") { break }',
    `  $json = (${WINDOWS_CIM_QUERY_EXPR})`,
    '  if (-not $json) { $json = "[]" }',
    '  [Console]::Out.WriteLine($json)',
    '  [Console]::Out.Flush()',
    '}',
  ].join('\n');
  const proc = spawn(resolvePowerShellExecutable(), ['-NoProfile', '-NonInteractive', '-Command', loopScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  let closed = false;
  let pending = null;

  const failPending = (reason) => {
    if (!pending) return;
    const current = pending;
    pending = null;
    clearTimeout(current.timer);
    current.reject(new Error(reason));
  };

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buffer += chunk;
    const nl = buffer.indexOf('\n');
    if (nl === -1) return;
    const line = buffer.slice(0, nl).replace(/\r$/, '');
    buffer = buffer.slice(nl + 1);
    if (pending) {
      const current = pending;
      pending = null;
      clearTimeout(current.timer);
      current.resolve(line);
    }
  });
  proc.once('error', (err) => {
    closed = true;
    failPending(`Persistent Windows CIM sampler error: ${err.message}`);
  });
  proc.once('exit', (code, signal) => {
    closed = true;
    failPending(`Persistent Windows CIM sampler exited (code=${code}, signal=${signal})`);
  });

  return {
    query(timeoutMs = 5000) {
      if (closed) return queryWindowsProcessTable();
      if (pending) return Promise.reject(new Error('Concurrent Windows CIM query'));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending = null;
          reject(new Error('Windows CIM process query timed out'));
        }, timeoutMs);
        pending = { resolve, reject, timer };
        try {
          proc.stdin.write('SAMPLE\n');
        } catch (err) {
          failPending(`Persistent Windows CIM write failed: ${err.message}`);
        }
      });
    },
    close() {
      if (closed) return;
      closed = true;
      failPending('Persistent Windows CIM sampler closed');
      try {
        proc.stdin.end('QUIT\n');
      } catch (_error) {
        // ignore
      }
      try {
        proc.kill();
      } catch (_error) {
        // ignore
      }
    },
  };
}

async function sampleWindowsProcessTree(rootPid, queryFn = queryWindowsProcessTable) {
  const snapshot = parseWindowsProcessTable(await queryFn(), rootPid);
  if (snapshot.processes[0]?.vmRssBytes == null) {
    throw new Error('Windows CIM process query returned no working set for the benchmark app');
  }
  return snapshot;
}

function sampleProcessTree(rootPid, { winQueryFn = queryWindowsProcessTable } = {}) {
  if (process.platform === 'win32') return sampleWindowsProcessTree(rootPid, winQueryFn);
  if (process.platform === 'darwin') {
    const stdout = execFileSync('ps', ['-ww', '-axo', 'pid=,ppid=,rss=,command='], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return parsePsProcessTable(stdout, rootPid);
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
    execFile(resolveNvidiaSmiExecutable(), [
      '--query-gpu=memory.used',
      '--format=csv,noheader,nounits',
    ], { timeout: 3000, encoding: 'utf8', windowsHide: true }, (error, stdout) => {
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

function startProcTreeSampler(rootPid, t0MonoNs, modelProcesses) {
  const intervalMs = process.platform === 'win32' ? 500 : 50;
  const winClient = process.platform === 'win32' ? createWindowsProcessTableClient() : null;
  let peakTotalRssBytes = 0;
  let peakElectronRssBytes = 0;
  let peakPythonRssBytes = 0;
  let sampleCount = 0;
  let sampleError = null;
  const maxHwmByRole = {};
  let firstPythonSpawnMs = null;
  let firstTranscriberPythonMs = null;
  const pythonTimeline = new Map();

  const sampleOnce = async () => {
    const snap = await sampleProcessTree(rootPid, {
      winQueryFn: winClient ? () => winClient.query(5000) : queryWindowsProcessTable,
    });
    const nowMs = Number(process.hrtime.bigint() - t0MonoNs) / 1e6;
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
        // On macOS, ps can report only "(python3.14)" without argv; track any
        // Python child on darwin so detached model groups are still cleaned up.
        if (
          process.platform === 'darwin'
          || /(?:^|\s)transcription\.parakeet_bootstrap(?:\s|$)/.test(proc.cmdline)
        ) {
          modelProcesses.set(proc.pid, proc);
        }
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
        if (firstTranscriberPythonMs === null && /parakeet_transcriber/.test(proc.cmdline)) {
          firstTranscriberPythonMs = nowMs;
        }
      }
    }
    return snap;
  };

  const sampleBestEffort = () => sampleOnce().catch((error) => { sampleError = error.message; });
  let inFlight = null;
  const timer = setInterval(() => {
    if (inFlight) return;
    inFlight = sampleBestEffort().finally(() => { inFlight = null; });
  }, intervalMs);
  return {
    async stop() {
      clearInterval(timer);
      await inFlight;
      try {
        await sampleBestEffort();
      } finally {
        winClient?.close();
      }
      return {
        sampleCount,
        sampleError,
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

// Injected into the renderer via toString(): track per-meeting queue phases and
// terminal states even when queue events arrive before finalizeRecordingTranscription returns.
function createBenchQueueTracker() {
  const state = {
    t0Perf: null,
    firstProgressMs: null,
    progressEvents: 0,
    queueReadyMs: null,
    visibleMs: null,
    meetingId: null,
    error: null,
    onSettle: null,
    latestJobsById: new Map(),
  };

  const applyJob = (observed) => {
    if (!observed) return;
    state.firstProgressMs = observed.firstProgressAt === null ? null : observed.firstProgressAt - state.t0Perf;
    state.progressEvents = observed.progressEvents;
    if (observed.status === 'ready' && state.queueReadyMs === null) {
      state.queueReadyMs = observed.seenAtMs - state.t0Perf;
    } else if (observed.status === 'failed' || observed.status === 'cancelled') {
      state.error = 'Job ended in ' + observed.status + ' (' + observed.phase + ')';
    }
    if (typeof state.onSettle === 'function') state.onSettle();
  };

  const onQueuePayload = (payload, nowMs) => {
    if (state.t0Perf === null || !Array.isArray(payload?.jobs)) return;
    for (const job of payload.jobs) {
      if (job?.meetingId == null) continue;
      const id = String(job.meetingId);
      const previous = state.latestJobsById.get(id);
      const progress = job.status === 'active'
        && (job.phase === 'transcribing' || job.phase === 'persisting')
        && job.phase !== previous?.phase;
      const observed = {
        status: job.status,
        phase: job.phase,
        seenAtMs: previous?.status === job.status ? previous.seenAtMs : nowMs,
        firstProgressAt: previous?.firstProgressAt ?? (progress ? nowMs : null),
        progressEvents: (previous?.progressEvents ?? 0) + Number(progress),
      };
      state.latestJobsById.set(id, observed);
      if (id === state.meetingId) applyJob(observed);
    }
  };

  return { state, applyJob, onQueuePayload };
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
  const verbMatch = text.match(/--recordings-dir\s+(?:"[^"]*"|\S+)\s+([a-z][a-z0-9_-]*)/);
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
      const cleanup = () => {
        this.ws.removeEventListener('open', onOpen);
        this.ws.removeEventListener('error', onError);
      };
      const timer = setTimeout(() => {
        cleanup();
        try {
          this.ws.close();
        } catch (_error) {
          // ignore
        }
        reject(new Error('CDP WebSocket open timeout'));
      }, timeoutMs);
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
    cwd: workspace.baseDir,
    env,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let devtoolsReadyMs = null;
  let port = null;
  let cdp = null;

  try {
    const portPromise = new Promise((resolve, reject) => {
      let portFileTimer;
      const clearTimers = () => {
        clearTimeout(timer);
        clearInterval(portFileTimer);
      };
      const onPort = (value) => {
        if (!Number.isInteger(value) || value < 1 || value > 65535 || port !== null) return;
        devtoolsReadyMs = Number(process.hrtime.bigint() - t0MonoNs) / 1e6;
        port = value;
        clearTimers();
        resolve({ port, devtoolsReadyMs });
      };
      const timer = setTimeout(() => {
        clearTimers();
        reject(new Error(`Timed out waiting for DevTools listening URL.\nstderr:\n${stderr}`));
      }, timeoutMs);

      const onStderr = (chunk) => {
        stderr += chunk.toString();
        const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\/devtools\/browser\/[^\s]+/);
        if (match) onPort(Number(match[1]));
      };
      if (process.platform === 'win32') {
        // Windows GUI builds may not write Chromium's listening URL to stderr.
        const portFile = path.join(workspace.userDataDir, 'DevToolsActivePort');
        portFileTimer = setInterval(() => {
          try {
            const match = fs.readFileSync(portFile, 'utf8').match(/^(\d+)\r?\n\/devtools\/browser\//);
            if (match) onPort(Number(match[1]));
          } catch (error) {
            if (error.code !== 'ENOENT') {
              clearTimers();
              reject(error);
            }
          }
        }, 25);
      }
      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
      child.stderr.on('data', onStderr);
      child.once('error', (error) => {
        if (port === null) {
          clearTimers();
          reject(error);
        }
      });
      child.once('exit', (code, signal) => {
        if (port === null) {
          clearTimers();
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
    await terminateElectronTree(child, cdp);
    throw error;
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

function taskkillTree(pid) {
  return new Promise((resolve, reject) => {
    execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }, (error) => {
      // taskkill exits with code 128 when the target PID has already exited.
      if (!error || error.code === 128) resolve();
      else reject(new Error(`Windows process tree termination failed (${error.code ?? error.signal})`));
    });
  });
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function signalPosixGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

function isMacParenthesizedPythonName(command) {
  return /^\(python[^()]*\)$/i.test(String(command || '').trim());
}

async function terminateElectronTree(
  child,
  cdp,
  modelProcesses = new Map(),
  {
    platform = process.platform,
    taskkillTreeFn = taskkillTree,
    queryWindowsProcessTableFn = queryWindowsProcessTable,
    isPidAliveFn = isPidAlive,
    signalPosixGroupFn = signalPosixGroup,
    sampleProcessTreeFn = sampleProcessTree,
    readDarwinCommandFn = (pid) => {
      const result = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
      if (result.error) throw result.error;
      return result.stdout.trim();
    },
  } = {},
) {
  if (!child?.pid) {
    cdp?.close();
    return;
  }
  const exited = hasExited(child) ? Promise.resolve() : new Promise((resolve) => child.once('exit', resolve));

  try {
    if (cdp && !hasExited(child)) {
      // Electron routes this through app.quit(), including its model drain.
      await cdp.send('Browser.close', {}, 2000).catch(() => {});
      await Promise.race([exited, delay(8000, undefined, { ref: false })]);
      if (child.exitCode === 0 && modelProcesses.size === 0) return;
    }
  } finally {
    cdp?.close();
  }

  if (platform === 'win32') {
    if (!hasExited(child)) {
      let killError = null;
      try {
        await taskkillTreeFn(child.pid);
      } catch (error) {
        killError = error;
      }
      await Promise.race([exited, delay(killError ? 500 : 2000, undefined, { ref: false })]);
      if (!hasExited(child)) {
        throw killError || new Error('Windows benchmark app did not exit after taskkill');
      }
    }
    const aliveModels = [...modelProcesses.values()].filter((model) => isPidAliveFn(model.pid));
    if (aliveModels.length > 0) {
      const table = await queryWindowsProcessTableFn();
      for (const model of aliveModels) {
        const current = parseWindowsProcessTable(table, model.pid).processes[0];
        if (model.createdAt != null && current?.createdAt === model.createdAt && current.cmdline === model.cmdline) {
          await taskkillTreeFn(model.pid).catch((error) => {
            if (isPidAliveFn(model.pid)) throw error;
          });
        }
      }
    }
    return;
  }

  if (!hasExited(child)) {
    // Snapshot before killing Electron so a detached model group still has its parent.
    const snapshot = await sampleProcessTreeFn(child.pid);
    for (const proc of snapshot.processes) {
      if (proc.role === 'python') modelProcesses.set(proc.pid, proc);
    }
  }
  const groups = [child.pid];
  for (const [pid, model] of modelProcesses) {
    if (!signalPosixGroupFn(pid, 0)) continue;
    // Verify a live group leader before signaling a PID remembered from an
    // earlier sample. The leader can exit before the rest of its group.
    let command;
    if (platform === 'linux') {
      try {
        command = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ').trim();
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
      }
    } else {
      command = readDarwinCommandFn(pid);
    }
    const matchesDarwinAccountingName = platform === 'darwin'
      && (isMacParenthesizedPythonName(command) || isMacParenthesizedPythonName(model.cmdline));
    if (!command || command === model.cmdline || matchesDarwinAccountingName) {
      groups.push(pid);
    }
  }
  for (const pid of groups) signalPosixGroupFn(pid, 'SIGKILL');

  const deadline = Date.now() + 3000;
  while (groups.some((pid) => signalPosixGroupFn(pid, 0))) {
    if (Date.now() >= deadline) throw new Error('A benchmark process group did not exit after SIGKILL');
    await delay(50);
  }
  await Promise.race([exited, delay(2000, undefined, { ref: false })]);
  if (!hasExited(child)) throw new Error('Benchmark app did not exit after SIGKILL');
}

const activeTrials = new Set();

function registerActiveTrial(entry) {
  activeTrials.add(entry);
  return () => activeTrials.delete(entry);
}

let signalHandlersInstalled = false;
function installSignalCleanupHandlers() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  let cleaningUp = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      if (cleaningUp) return;
      cleaningUp = true;
      for (const entry of [...activeTrials]) {
        try {
          if (entry.procSampler) await entry.procSampler.stop().catch(() => {});
          if (entry.vramPoller) await entry.vramPoller.stop().catch(() => {});
          if (entry.session) {
            await terminateElectronTree(entry.session.child, entry.session.cdp, entry.modelProcesses).catch(() => {});
          }
        } finally {
          if (entry.cleanupDir && !entry.keepDir) {
            try {
              fs.rmSync(entry.cleanupDir, { recursive: true, force: true, maxRetries: 5 });
            } catch (_error) {
              // ignore cleanup errors during forced signal exit
            }
          }
        }
      }
      const sigNum = os.constants?.signals?.[signal];
      process.exit(process.platform !== 'win32' && sigNum ? 128 + sigNum : 1);
    });
  }
}

async function runColdStartTrial(trialIndex, options) {
  const workspace = createIsolatedTrialWorkspace(options.outputDir, `cold-start-${trialIndex + 1}`);
  const activeEntry = { session: null, modelProcesses: new Map(), cleanupDir: workspace.baseDir, keepDir: false };
  const unregister = registerActiveTrial(activeEntry);

  try {
    activeEntry.session = await launchElectronWithCdp(options.appPath, workspace, 45000);
    const { child, cdp, t0EpochMs, t0MonoNs, devtoolsReadyMs } = activeEntry.session;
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
    const treeSnap = await sampleProcessTree(child.pid);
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
    unregister();
    try {
      if (activeEntry.session) await terminateElectronTree(activeEntry.session.child, activeEntry.session.cdp);
    } finally {
      fs.rmSync(workspace.baseDir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

async function waitForRendererInit(cdp) {
  await cdp.evaluate(`(async () => {
    const deadline = performance.now() + 45000;
    while (performance.now() < deadline) {
      const loading = document.getElementById('loading-screen');
      const loadingHidden = !loading || loading.classList.contains('hidden');
      const hydrated = typeof recordingHydrated === 'undefined' || Boolean(recordingHydrated);
      const cudaSettled = typeof startupCudaCheckPromise === 'undefined' || startupCudaCheckPromise === null;
      if (
        document.readyState === 'complete'
        && window.electronAPI
        && loadingHidden
        && typeof isInitializing !== 'undefined'
        && !isInitializing
        && hydrated
        && cudaSettled
      ) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('Timed out waiting for renderer init');
  })()`, { timeoutMs: 50000 });
}

async function stageParakeet(workspace, selection, options) {
  const modelProcesses = new Map();
  const activeEntry = { session: null, modelProcesses, procSampler: null, cleanupDir: workspace.baseDir, keepDir: false };
  const unregister = registerActiveTrial(activeEntry);
  activeEntry.session = await launchElectronWithCdp(options.appPath, workspace, 45000);
  const { child, cdp } = activeEntry.session;
  activeEntry.procSampler = startProcTreeSampler(child.pid, process.hrtime.bigint(), modelProcesses);
  try {
    await waitForRendererInit(cdp);
    const status = await cdp.evaluate(`(async () => {
      const target = ${JSON.stringify(selection)};
      const setup = await window.electronAPI.setupTranscriptionEngine({ ...target, operation: 'install' });
      if (setup?.ok === false) {
        throw new Error('Parakeet setup failed (' + setup.code + '): ' + setup.message);
      }
      const status = await window.electronAPI.getTranscriptionEngineStatus(target);
      return { status: status?.status, code: status?.code, adapterId: status?.adapterId,
        device: status?.device, modelId: status?.modelId, executionPrecision: status?.executionPrecision };
    })()`, { timeoutMs: options.timeoutMs });
    if (status.status !== 'ready' || status.adapterId !== selection.adapterId
        || status.device !== selection.device || status.modelId !== PARAKEET_MODEL_ID) {
      throw new Error(`Parakeet setup did not make the requested adapter ready: ${JSON.stringify(status)}`);
    }
    return status;
  } finally {
    unregister();
    try {
      await activeEntry.procSampler.stop();
    } finally {
      await terminateElectronTree(child, cdp, modelProcesses);
    }
  }
}

function copyStagedParakeet(stagedUserData, trialUserData) {
  for (const parts of [['models', 'transcription', 'parakeet'], ['runtimes', 'parakeet']]) {
    const relative = path.join('ai-addons', ...parts);
    const source = path.join(stagedUserData, relative);
    if (fs.existsSync(source)) {
      // Copy immutable artifacts and device evidence, with no links across profiles.
      fs.cpSync(source, path.join(trialUserData, relative), { recursive: true, dereference: true });
    }
  }
}

async function runE2eTrial(trialIndex, target, fixture5m, options, stagedUserData, expectedPrecision) {
  const { mode, selection } = target;
  const workspace = createIsolatedTrialWorkspace(options.outputDir, `e2e-${mode}-${trialIndex + 1}`);
  const trialDir = workspace.baseDir;
  const modelProcesses = new Map();
  const activeEntry = {
    session: null,
    modelProcesses,
    procSampler: null,
    vramPoller: null,
    cleanupDir: trialDir,
    keepDir: Boolean(options.keepTrials),
  };
  const unregister = registerActiveTrial(activeEntry);

  try {
    copyStagedParakeet(stagedUserData, workspace.userDataDir);

    activeEntry.session = await launchElectronWithCdp(options.appPath, workspace, 45000);
    const { child, cdp } = activeEntry.session;
    // Wait for startup scanRecordings(), recording hydration, and startup CUDA
    // detection to finish before staging the WAV or starting measurement timers.
    await waitForRendererInit(cdp);

    const recordingAudioPath = path.join(workspace.userDataDir, 'recordings', 'bench-5m-16k-mono.wav');
    fs.copyFileSync(fixture5m.path, recordingAudioPath);

    const baselineVramMiB = mode === 'cuda' ? await queryNvidiaSmiMiB() : null;

    // Parakeet publishes phase and terminal updates on the meeting queue.
    await cdp.evaluate(`(() => {
      const createTracker = ${createBenchQueueTracker.toString()};
      const tracker = createTracker();
      window.__benchE2e = tracker.state;
      window.__benchApplyQueueJob = tracker.applyJob;
      if (window.__benchUnsubQueue) window.__benchUnsubQueue();
      window.__benchUnsubQueue = window.electronAPI.onTranscriptionQueueState((payload) => {
        tracker.onQueuePayload(payload, performance.now());
      });
      return true;
    })()`);

    const t0MonoNs = process.hrtime.bigint();
    activeEntry.procSampler = startProcTreeSampler(child.pid, t0MonoNs, modelProcesses);
    if (mode === 'cuda') {
      activeEntry.vramPoller = startVramPoller(150);
    }

    const escapedAudioPath = JSON.stringify(recordingAudioPath);
    const elementWaitTimeoutMs = Math.min(options.timeoutMs, 60000);
    const outerCdpTimeoutMs = options.timeoutMs + elementWaitTimeoutMs;
    const e2eResult = await cdp.evaluate(`(async () => {
      const b = window.__benchE2e;
      b.t0Perf = performance.now();
      b.visibilityAtEnqueue = document.visibilityState;
      const enqueueResp = await window.electronAPI.finalizeRecordingTranscription({
        audioPath: ${escapedAudioPath},
        duration: ${fixture5m.durationSeconds},
        transcriptionSelection: ${JSON.stringify(selection)},
      });
      const enqueueMs = performance.now() - b.t0Perf;
      if (!enqueueResp || !enqueueResp.success || !enqueueResp.meeting || !enqueueResp.meeting.id) {
        throw new Error('finalizeRecordingTranscription failed: ' + JSON.stringify(enqueueResp));
      }
      b.meetingId = String(enqueueResp.meeting.id);
      window.__benchApplyQueueJob(b.latestJobsById.get(b.meetingId));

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
      await waitForElement(document, '#meeting-transcript .history-transcript-segment', ${elementWaitTimeoutMs});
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
        transcriptionEngine: meetingRecord?.transcriptionResult?.engine || null,
        transcriptionModelId: meetingRecord?.transcriptionResult?.modelId || null,
        transcriptionAdapterId: meetingRecord?.transcriptionResult?.adapterId || null,
      };
    })()`, { timeoutMs: outerCdpTimeoutMs });

    const procStats = await activeEntry.procSampler.stop();
    activeEntry.procSampler = null;
    const vramStats = activeEntry.vramPoller ? await activeEntry.vramPoller.stop() : null;
    activeEntry.vramPoller = null;

    if (e2eResult.transcriptionStatus !== 'completed' || e2eResult.transcriptionEngine !== 'parakeet'
        || e2eResult.transcriptionModelId !== PARAKEET_MODEL_ID
        || e2eResult.transcriptionAdapterId !== selection.adapterId
        || e2eResult.transcriptionDevice !== mode
        || e2eResult.transcriptionComputeType !== expectedPrecision) {
      throw new Error(`Unexpected Parakeet result for ${selection.adapterId}: ${JSON.stringify(e2eResult)}`);
    }

    const wallRtf = computeRtf(e2eResult.queueReadyMs, fixture5m.durationSeconds);
    const realtimeX = computeRealtimeX(e2eResult.queueReadyMs, fixture5m.durationSeconds);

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
        wall_rtf: wallRtf,
        realtime_x: realtimeX,
        post_ready_phases_ms: e2eResult.postReadyPhasesMs || UNAVAILABLE,
      },
      python_timeline_ms: procStats.pythonTimeline,
      resources: {
        proc_samples: procStats.sampleCount,
        peak_combined_rss_bytes: procStats.sampleCount ? procStats.peakTotalRssBytes : UNAVAILABLE,
        peak_electron_rss_bytes: procStats.sampleCount ? procStats.peakElectronRssBytes : UNAVAILABLE,
        peak_python_rss_bytes: procStats.sampleCount ? procStats.peakPythonRssBytes : UNAVAILABLE,
        ...(procStats.sampleError ? { proc_sample_error: procStats.sampleError } : {}),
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
        engine: e2eResult.transcriptionEngine,
        model_id: e2eResult.transcriptionModelId,
        adapter_id: e2eResult.transcriptionAdapterId,
      },
    };
  } finally {
    unregister();
    try {
      if (activeEntry.procSampler) await activeEntry.procSampler.stop().catch(() => {});
      if (activeEntry.vramPoller) await activeEntry.vramPoller.stop().catch(() => {});
      if (activeEntry.session) await terminateElectronTree(activeEntry.session.child, activeEntry.session.cdp, modelProcesses);
    } finally {
      if (options.keepTrials) {
        // Diagnostic mode: keep the isolated profile and the app's stdout/stderr.
        if (activeEntry.session?.getLogs) {
          const logs = activeEntry.session.getLogs();
          fs.mkdirSync(trialDir, { recursive: true });
          fs.writeFileSync(path.join(trialDir, 'electron-stdout.log'), logs.stdout, 'utf8');
          fs.writeFileSync(path.join(trialDir, 'electron-stderr.log'), logs.stderr, 'utf8');
        }
        console.error(`[baseline] Kept trial directory: ${trialDir}`);
      } else {
        fs.rmSync(trialDir, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  }
}

function collectHostSnapshot(options) {
  const safeExec = (cmd, args) => {
    try {
      return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();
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
      os_page_cache_state: 'not dropped (isolated userData; warm OS page cache caveat documented)',
    };
  }

  const isLinux = process.platform === 'linux';
  return {
    os_release: isLinux ? safeRead('/etc/os-release') : os.version(),
    kernel: os.release(),
    arch: process.arch,
    platform: process.platform,
    cpu_model: (os.cpus()[0] && os.cpus()[0].model) || UNAVAILABLE,
    cpu_logical_cores: os.cpus().length,
    total_ram_bytes: os.totalmem(),
    cpu_governor: isLinux ? safeRead('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor') : UNAVAILABLE,
    cpu_epp: isLinux ? safeRead('/sys/devices/system/cpu/cpu0/cpufreq/energy_performance_preference') : UNAVAILABLE,
    acpi_platform_profile: isLinux ? safeRead('/sys/firmware/acpi/platform_profile') : UNAVAILABLE,
    gpu_info: safeExec(resolveNvidiaSmiExecutable(), ['--query-gpu=name,driver_version,memory.total', '--format=csv,noheader']),
    node_version: process.version,
    git_commit: safeExec('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD']),
    ffmpeg_version: safeExec(options.ffmpegPath, ['-version']).split('\n')[0] || UNAVAILABLE,
    os_page_cache_state: 'not dropped (isolated userData; warm OS page cache caveat documented)',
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
      wall_rtf: computeSummaryStats(ok.map((t) => t.measurements_ms.wall_rtf)),
      realtime_x: computeSummaryStats(ok.map((t) => t.measurements_ms.realtime_x)),
      peak_combined_rss_bytes: computeSummaryStats(ok.map((t) => t.resources.peak_combined_rss_bytes)),
      peak_electron_rss_bytes: computeSummaryStats(ok.map((t) => t.resources.peak_electron_rss_bytes)),
      peak_python_rss_bytes: computeSummaryStats(ok.map((t) => t.resources.peak_python_rss_bytes)),
      peak_vram_mib: computeSummaryStats(ok.map((t) => t.resources.peak_vram_mib)),
      delta_vram_mib: computeSummaryStats(ok.map((t) => t.resources.delta_vram_mib)),
    };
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
      '  --suite <name>           all | fixtures | cold-start | e2e (default: all)',
      '  --timeout-ms <n>         Per-trial timeout in ms (default: 1200000)',
      '  --app-path <path>        Packaged Electron executable path',
      '  --python-exe <path>      Packaged Python 3 executable to check before launch',
      '  --backend-dir <path>     Packaged backend directory to check before launch',
      '  --ffmpeg <path>          Bundled ffmpeg executable path',
      '  --source-wav <path>      Source WAV fixture used to loop 5m/15m fixtures',
      '  --modes <list>           Comma-separated subset of cpu,cuda,mps (default: all for the platform)',
      '  --keep-trials            Keep E2E trial directories and app stdout/stderr for diagnosis',
      '',
      'The E2E suite explicitly downloads the requested Parakeet v3 artifacts into disposable profiles.',
    ].join('\n'));
    return 0;
  }

  options.outputDir = validateOutputDirOutsideRepo(options.outputDir);
  installSignalCleanupHandlers();
  if (options.suite !== 'fixtures') {
    for (const item of [options.appPath, options.pythonExe, options.backendDir]) {
      if (!fs.existsSync(item)) throw new Error(`Missing packaged resource: ${item}`);
    }
    const { resourcesDir } = resolvePackagedPaths(process.platform, REPO_ROOT, options.appPath);
    assertPackagedParakeetRenderer(resourcesDir);
  }
  fs.mkdirSync(options.outputDir, { recursive: true });

  console.error(`[baseline] Output dir: ${options.outputDir}`);
  const host = collectHostSnapshot(options);
  let fixtureManifest = null;
  if (options.suite !== 'cold-start') {
    const include15m = options.suite === 'fixtures';
    console.error(`[baseline] Generating deterministic ${include15m ? '5m and 15m' : '5m'} speech fixture(s)...`);
    fixtureManifest = generateDeterministicFixtures(options.outputDir, options.ffmpegPath, options.sourceWav, { include15m });
  }

  if (options.suite === 'fixtures') {
    const out = { host, fixtures: fixtureManifest };
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }

  const runE2e = options.suite === 'all' || options.suite === 'e2e';
  const targets = runE2e ? resolveBenchmarkTargets(process.platform, process.arch, options.modes) : [];
  const coldStartTrials = [];
  if (options.suite === 'all' || options.suite === 'cold-start') {
    for (let i = 0; i < options.trials; i += 1) {
      console.error(`[baseline] Cold start trial ${i + 1}/${options.trials}...`);
      coldStartTrials.push(await runColdStartTrial(i, options));
    }
  }

  const e2eTrials = [];
  for (const target of targets) {
    const staged = createIsolatedTrialWorkspace(options.outputDir, `setup-${target.mode}`);
    try {
      console.error(`[baseline] Setting up Parakeet v3 (${target.mode}) in a disposable profile...`);
      const status = await stageParakeet(staged, target.selection, options);
      for (let i = 0; i < options.trials; i += 1) {
        console.error(`[baseline] E2E TTFT (${target.mode}) trial ${i + 1}/${options.trials}...`);
        e2eTrials.push(await runE2eTrial(
          i, target, fixtureManifest.fixtures['5m'], options, staged.userDataDir, status.executionPrecision,
        ));
      }
    } finally {
      fs.rmSync(staged.baseDir, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  const report = {
    report_version: 2,
    generated_at_iso: new Date().toISOString(),
    host,
    fixtures: fixtureManifest || UNAVAILABLE,
    trials: {
      cold_start: coldStartTrials,
      e2e_ttft: e2eTrials,
    },
    summaries: {
      cold_start: summarizeColdStart(coldStartTrials),
      e2e_ttft: summarizeE2e(e2eTrials),
    },
  };

  const reportPath = path.join(options.outputDir, 'v0_5_performance_baseline_report.json');
  const reportTempPath = path.join(options.outputDir, `report-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(reportTempPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
    fs.renameSync(reportTempPath, reportPath);
  } finally {
    fs.rmSync(reportTempPath, { force: true });
  }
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
  parseWindowsProcessTable,
  resolvePackagedPaths,
  resolveBenchmarkTargets,
  parseNvidiaSmiMemoryMiB,
  parseCliArgs,
  classifyProcRole,
  createIsolatedTrialWorkspace,
  buildIsolatedElectronEnv,
  resolveNvidiaSmiExecutable,
  terminateElectronTree,
  createBenchQueueTracker,
  collectHostSnapshot,
  summarizeColdStart,
  summarizeE2e,
  benchWaitForQueueReady,
  benchWaitForElement,
  summarizePythonCmdline,
};
