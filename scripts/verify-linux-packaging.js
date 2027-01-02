#!/usr/bin/env node
'use strict';

/**
 * Verify a packaged Linux AvaNevis layout (unpacked dir, AppImage, pacman, or deb).
 *
 * Core Beta capture plus installer-bundled Linux speakrs-cli. Setup-time Speakrs
 * ORT/CUDA, llama.cpp, and build-time pip stay out of the package. CI Speakrs
 * checks are structural/non-GPU only.
 */

const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  inspectPackagedSpeakrsLayout,
  SPEAKRS_VALIDATE_WAV_NAME,
} = require('../build/shared/speakrs-cli-integrity');
const { inspectPackagedTinyAsrCli } = require('../build/shared/tinyasr-cli-integrity');
const { findLinuxPythonTrimViolations } = require('../build/linux-python-trim');
const transcriptionCatalog = require('../build/shared/transcription-engine-catalog');
const {
  BUNDLED_BASE_RUNTIME_SEGMENTS,
  verifyRuntimeTree,
} = require('../build/shared/parakeet-runtime-files');
const {
  LINUX_PYTHON_PYC_MAGIC_HEX,
  findLinuxPythonBytecodeHashMismatches,
  inspectLinuxPythonBytecode,
} = require('../build/linux-python-bytecode');
const {
  assertPackagedBackendLoads,
  describePackagedAppCodeProblems,
  findPackagedAppCodeProblemsInDir,
} = require('./lib/packaged-app-code');
const { assertUpdateMetadata } = require('./lib/update-metadata');

const REPO_ROOT = path.join(__dirname, '..');
const DEFAULT_UNPACKED = path.join(REPO_ROOT, 'dist', 'linux-unpacked');

const FORBIDDEN_DEPEND_SUBSTRINGS = Object.freeze([
  'libappindicator',
  'appindicator',
]);

const FORBIDDEN_PACMAN_PACKAGES = Object.freeze(['ffmpeg']);
const FORBIDDEN_DEB_PACKAGES = Object.freeze(['ffmpeg']);

const FORBIDDEN_BASENAME_PATTERNS = Object.freeze([
  /^speakrs-cli\.exe$/i,
  /^llama-cli(\.exe)?$/i,
  /^audiocapture-helper$/i,
]);

const FORBIDDEN_PATH_SUBSTRINGS = Object.freeze([
  'onnxruntime-linux-x64-gpu',
  'onnxruntime-win-x64-gpu',
  'nvidia_cublas',
  'nvidia-cublas',
  'nvidia_cudnn',
  'nvidia-cudnn',
  'nvidia_cuda_runtime',
  'nvidia_cufft',
  'nvidia_curand',
  'nvidia_cuda_nvrtc',
  'nvidia_nvrtc',
  'nvidia_nvjitlink',
  'llama.cpp',
  'pyannote.audio',
]);

// The notices need this text. It is the only path with a forbidden name that may ship.
const LLAMA_CPP_LICENCE_TEXT = 'legal/llama.cpp-LICENSE.txt';

// Retired setup-time archives (the pre-native Speakrs ONNX Runtime packs and
// the managed CUDA 12 wheels retired in H-7) must never ship either.
const FORBIDDEN_SETUP_TIME_ARCHIVE_BASENAME_PATTERNS = Object.freeze([
  /^onnxruntime-.*-gpu/i,
  /^nvidia_cufft/i,
  /^nvidia_cuda_runtime/i,
  /^nvidia_cublas/i,
  /^nvidia_cudnn/i,
  /^nvidia_curand/i,
  /^nvidia_cuda_nvrtc/i,
  /^nvidia_nvrtc/i,
  /^nvidia_nvjitlink/i,
]);

// Whisper left every build in H-3; its Python packages must not ship again.
const RETIRED_WHISPER_PYTHON_PACKAGES = Object.freeze([
  'faster_whisper',
  'ctranslate2',
  'ctranslate2.libs',
  'mlx_whisper',
]);

const LINUX_PARAKEET_BASE_ADAPTER_ID = 'parakeet-onnx-linux-cpu-v1';

const REQUIRED_LINUX_LEGAL_FILES = Object.freeze([
  'THIRD_PARTY_NOTICES.md',
  'LICENSE.txt',
  'FFMPEG-COMPLIANCE.json',
  'ffmpeg-SOURCE-OFFER.txt',
  'soxr-SOURCE-OFFER.txt',
  'PYTHON-BUNDLED-PACKAGES.md',
]);

const FUSE2_RUNTIME_MARKERS = Object.freeze([
  'AppImages require FUSE to run',
  'dlopen(): error loading libfuse.so.2',
]);

function fail(message) {
  throw new Error(message);
}

function posixJoin(...parts) {
  return parts.join('/').replace(/\\/g, '/');
}

function getJustifiedPacmanDepends(pkg = require('../package.json')) {
  const depends = pkg.build && pkg.build.pacman && pkg.build.pacman.depends;
  if (!Array.isArray(depends) || depends.length === 0) {
    fail('package.json build.pacman.depends must be an explicit non-empty list');
  }
  const forbidden = depends.filter((name) => {
    const lower = String(name).toLowerCase();
    return FORBIDDEN_PACMAN_PACKAGES.includes(lower)
      || FORBIDDEN_DEPEND_SUBSTRINGS.some((marker) => lower.includes(marker));
  });
  if (forbidden.length > 0) {
    fail(`pacman.depends contains unjustified packages: ${forbidden.join(', ')}`);
  }
  return depends.slice();
}

function getJustifiedDebDepends(pkg = require('../package.json')) {
  const depends = pkg.build && pkg.build.deb && pkg.build.deb.depends;
  if (!Array.isArray(depends) || depends.length === 0) {
    fail('package.json build.deb.depends must be an explicit non-empty list');
  }
  const forbidden = depends.filter((name) => {
    const lower = String(name).toLowerCase();
    return FORBIDDEN_DEB_PACKAGES.includes(lower)
      || FORBIDDEN_DEPEND_SUBSTRINGS.some((marker) => lower.includes(marker));
  });
  if (forbidden.length > 0) {
    fail(`deb.depends contains unjustified packages: ${forbidden.join(', ')}`);
  }
  const recommends = pkg.build.deb.recommends;
  if (!Array.isArray(recommends) || recommends.length !== 0) {
    fail('package.json build.deb.recommends must be [] so tray integration is not a package requirement');
  }
  return depends.slice();
}

function listFilesRecursive(rootDir) {
  const results = [];
  if (!fs.existsSync(rootDir)) {
    return results;
  }
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
}

function assertNotForbiddenPackagedPath(relativePath) {
  const rel = String(relativePath || '').replace(/\\/g, '/');
  const base = path.posix.basename(rel);
  for (const pattern of FORBIDDEN_BASENAME_PATTERNS) {
    if (pattern.test(base)) {
      fail(`Linux package must not contain deferred add-on binary: ${rel}`);
    }
  }
  for (const pattern of FORBIDDEN_SETUP_TIME_ARCHIVE_BASENAME_PATTERNS) {
    if (pattern.test(base)) {
      fail(`Linux package must not contain deferred add-on path: ${rel}`);
    }
  }
  if (rel === LLAMA_CPP_LICENCE_TEXT) return;
  const lower = rel.toLowerCase();
  for (const marker of FORBIDDEN_PATH_SUBSTRINGS) {
    if (lower.includes(marker.toLowerCase())) {
      fail(`Linux package must not contain deferred add-on path: ${rel}`);
    }
  }
}

function findLinuxResourcesRoot(startDir) {
  const candidates = [
    path.join(startDir, 'resources'),
    path.join(startDir, 'usr', 'lib', 'avanevis', 'resources'),
    path.join(startDir, 'opt', 'AvaNevis', 'resources'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, 'python', 'bin', 'python3'))) {
      return candidate;
    }
  }

  const entries = listFilesRecursive(startDir);
  for (const filePath of entries) {
    const rel = path.relative(startDir, filePath).replace(/\\/g, '/');
    if (rel.endsWith('python/bin/python3') || rel.endsWith('python/bin/python')) {
      return path.dirname(path.dirname(path.dirname(filePath)));
    }
  }
  return null;
}

function assertExecutableFile(filePath, label) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    fail(`Missing ${label}: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size <= 0) {
    fail(`${label} is empty: ${filePath}`);
  }
  if (process.platform !== 'win32' && (stat.mode & 0o111) === 0) {
    fail(`${label} is not executable: ${filePath}`);
  }
}

function walkPackagedBytecode(resourcesRoot, tops, onPycacheDir) {
  for (const top of tops) {
    const stack = [path.join(resourcesRoot, top)];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!fs.existsSync(current)) {
        continue;
      }
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        const fullPath = path.join(current, entry.name);
        if (entry.name === '__pycache__') {
          onPycacheDir(fullPath);
        } else {
          stack.push(fullPath);
        }
      }
    }
  }
}

/** `__pycache__` directories under `backend/`, which has never shipped bytecode. */
function findPackagedBackendBytecodeDirectories(resourcesRoot) {
  const found = [];
  walkPackagedBytecode(resourcesRoot, ['backend'], (dir) => {
    found.push(path.relative(resourcesRoot, dir).replace(/\\/g, '/'));
  });
  return found.sort();
}

/** Every bytecode file under python/ and backend/ with its size and mtime. */
function snapshotPackagedBytecode(resourcesRoot) {
  const snapshot = new Map();
  walkPackagedBytecode(resourcesRoot, ['python', 'backend'], (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const filePath = path.join(dir, name);
      const stat = fs.lstatSync(filePath);
      snapshot.set(
        path.relative(resourcesRoot, filePath).replace(/\\/g, '/'),
        `${stat.size}:${stat.mtimeMs}`,
      );
    }
  });
  return snapshot;
}

function diffPackagedBytecode(before, after) {
  const changed = [];
  for (const [rel, signature] of after) {
    if (before.get(rel) !== signature) {
      changed.push(rel);
    }
  }
  return changed.sort();
}

/**
 * Workstream E build-time trims must hold in every packaged layout: stripped
 * debug info (symbol tables kept), no backend bytecode, no site-packages tests/,
 * no setuptools, and no unused stdlib GUI/dev trees. Workstream B (L-2b): every
 * shipped .pyc is an optimization-0, CPython 3.14, unchecked-hash file beside
 * its source, and every stdlib/site-packages source has one. The runtime probe
 * additionally re-hashes each source with the packaged interpreter.
 */
function assertLinuxPackagedPythonTrims(resourcesRoot) {
  const violations = findLinuxPythonTrimViolations(path.join(resourcesRoot, 'python'));
  violations.push(...inspectLinuxPythonBytecode(path.join(resourcesRoot, 'python')).violations);
  for (const rel of findPackagedBackendBytecodeDirectories(resourcesRoot)) {
    violations.push(`backend __pycache__ bytecode must not ship: ${rel}`);
  }
  if (violations.length > 0) {
    const preview = violations.slice(0, 10).join('; ');
    const more = violations.length > 10 ? ` (+${violations.length - 10} more)` : '';
    fail(`Linux package Python trims do not hold (${violations.length}): ${preview}${more}`);
  }
}

function isRealDirectory(targetPath) {
  try {
    const stat = fs.lstatSync(targetPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch (_error) {
    return false;
  }
}

function sha256FileSync(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * H-1/H-3: the direct Linux package ships exactly one bundled Parakeet base
 * runtime at runtimes/parakeet-base/<adapterId>/<lockDigest>, with no links,
 * and every file matching the pinned lock's paths, sizes and SHA-256.
 */
function assertLinuxParakeetBaseRuntime(resourcesRoot, {
  lock = transcriptionCatalog.loadLock(LINUX_PARAKEET_BASE_ADAPTER_ID),
  adapterId = LINUX_PARAKEET_BASE_ADAPTER_ID,
} = {}) {
  let root = resourcesRoot;
  for (const segment of BUNDLED_BASE_RUNTIME_SEGMENTS) {
    root = path.join(root, segment);
    if (!isRealDirectory(root)) {
      fail(`Linux package is missing the bundled Parakeet base runtime (or it is a link): ${root}`);
    }
  }
  const adapters = fs.readdirSync(root);
  if (adapters.length !== 1 || adapters[0] !== adapterId) {
    fail(`Linux package must bundle only the ${adapterId} Parakeet base runtime; found: ${adapters.join(', ') || '(none)'}`);
  }
  const adapterDir = path.join(root, adapterId);
  if (!isRealDirectory(adapterDir)) {
    fail(`Bundled Parakeet base adapter directory is missing or a link: ${adapterDir}`);
  }
  const digests = fs.readdirSync(adapterDir);
  if (!lock || !/^[a-f0-9]{64}$/.test(String(lock.lockDigest || ''))) {
    fail(`Parakeet base lock for ${adapterId} has no valid lockDigest.`);
  }
  if (digests.length !== 1 || digests[0] !== lock.lockDigest) {
    fail(`Bundled Parakeet base runtime must be exactly ${adapterId}/${lock.lockDigest}; found: ${digests.join(', ') || '(none)'}`);
  }
  const runtimeDir = path.join(adapterDir, lock.lockDigest);
  if (!isRealDirectory(runtimeDir)) {
    fail(`Bundled Parakeet base runtime directory is missing or a link: ${runtimeDir}`);
  }
  let expected;
  try {
    expected = verifyRuntimeTree(runtimeDir, lock, fs);
  } catch (error) {
    fail(`Bundled Parakeet base runtime does not match its lock: ${error.message}`);
  }
  if (!Array.isArray(expected) || expected.length === 0) {
    fail(`Parakeet base lock for ${adapterId} pins no files.`);
  }
  for (const record of expected) {
    const filePath = path.join(runtimeDir, ...record.relativePath.split('/'));
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      fail(`Bundled Parakeet base runtime file is not a regular file: ${record.relativePath}`);
    }
    if (Number.isFinite(record.sizeBytes) && stat.size !== record.sizeBytes) {
      fail(`Bundled Parakeet base runtime file size does not match the lock: ${record.relativePath}`);
    }
    if (sha256FileSync(filePath) !== record.sha256) {
      fail(`Bundled Parakeet base runtime file hash does not match the lock: ${record.relativePath}`);
    }
  }
  return { adapterId, lockDigest: lock.lockDigest, runtimeDir, fileCount: expected.length };
}

/** H-3: no retired Whisper package may remain in the packaged Python tree. */
function assertNoRetiredWhisperPythonPackages(resourcesRoot) {
  const sitePackages = path.join(resourcesRoot, 'python', 'lib', 'python3.14', 'site-packages');
  if (!fs.existsSync(sitePackages)) {
    return;
  }
  const retired = new Set(RETIRED_WHISPER_PYTHON_PACKAGES.map((name) => name.toLowerCase()));
  const distInfo = /^(faster[_-]whisper|ctranslate2|mlx[_-]whisper)-[^/]+\.(?:dist|egg)-info$/i;
  const found = fs.readdirSync(sitePackages)
    .filter((entry) => retired.has(entry.toLowerCase()) || distInfo.test(entry));
  if (found.length > 0) {
    fail(`Linux package still bundles retired Whisper Python packages: ${found.sort().join(', ')}`);
  }
}

function assertLinuxPackagedLayout(resourcesRoot, { requireRequirements = true, parakeetBaseLock = undefined } = {}) {
  if (!resourcesRoot || !fs.existsSync(resourcesRoot)) {
    fail(`Linux resources root is missing: ${resourcesRoot}`);
  }

  const pythonPath = path.join(resourcesRoot, 'python', 'bin', 'python3');
  const ffmpegPath = path.join(resourcesRoot, 'ffmpeg', 'ffmpeg');
  const backendPath = path.join(resourcesRoot, 'backend');
  const recorderPath = path.join(backendPath, 'audio', 'linux_recorder.py');
  const transcriberPath = path.join(backendPath, 'transcription', 'parakeet_transcriber.py');
  const legalDir = path.join(resourcesRoot, 'legal');
  const noticesPath = path.join(legalDir, 'THIRD_PARTY_NOTICES.md');

  assertExecutableFile(pythonPath, 'bundled Python');
  assertExecutableFile(ffmpegPath, 'bundled ffmpeg');

  if (!fs.existsSync(recorderPath)) {
    fail(`Missing bundled Linux recorder: ${recorderPath}`);
  }
  if (!fs.existsSync(transcriberPath)) {
    fail(`Missing bundled Parakeet transcriber: ${transcriberPath}`);
  }
  for (const name of REQUIRED_LINUX_LEGAL_FILES) {
    const legalPath = path.join(legalDir, name);
    if (!fs.existsSync(legalPath) || fs.statSync(legalPath).size <= 0) {
      fail(`Missing packaged legal notices: ${legalPath}`);
    }
  }

  if (requireRequirements) {
    for (const name of ['requirements-linux.txt', 'requirements-linux-build.txt']) {
      const reqPath = path.join(resourcesRoot, name);
      if (!fs.existsSync(reqPath) || fs.statSync(reqPath).size <= 0) {
        fail(`Missing packaged ${name} at ${reqPath}`);
      }
    }
  }

  const speakrsLayout = inspectPackagedSpeakrsLayout({
    platform: 'linux',
    resourcesPath: resourcesRoot,
  });
  if (!speakrsLayout.ok) {
    const target = speakrsLayout.kind === 'fixture' ? speakrsLayout.wavPath : speakrsLayout.cliPath;
    fail(
      `Linux package Speakrs ${speakrsLayout.kind || 'layout'} is ${speakrsLayout.reason}: ${target}`,
    );
  }

  const tinyAsr = inspectPackagedTinyAsrCli({ platform: 'linux', resourcesPath: resourcesRoot });
  if (!tinyAsr.ok) {
    fail(`Linux package TinyASR program is ${tinyAsr.reason}: ${tinyAsr.cliPath}`);
  }

  const packagedFiles = listFilesRecursive(resourcesRoot);
  const fixtureMatches = packagedFiles
    .filter((filePath) => path.basename(filePath) === SPEAKRS_VALIDATE_WAV_NAME)
    .map((filePath) => path.relative(resourcesRoot, filePath).replace(/\\/g, '/'));
  if (fixtureMatches.length !== 1 || fixtureMatches[0] !== `bin/${SPEAKRS_VALIDATE_WAV_NAME}`) {
    fail(
      `Linux package must contain exactly one ${SPEAKRS_VALIDATE_WAV_NAME} at bin/${SPEAKRS_VALIDATE_WAV_NAME}; found: ${fixtureMatches.join(', ') || '(none)'}`,
    );
  }

  for (const name of ['speakrs-cli.exe', 'tinyasr-cli.exe']) {
    const staleWinCli = path.join(resourcesRoot, 'bin', name);
    if (fs.existsSync(staleWinCli)) {
      fail(`Linux package contains a stale Windows program: ${staleWinCli}`);
    }
  }

  for (const filePath of packagedFiles) {
    const rel = path.relative(resourcesRoot, filePath).replace(/\\/g, '/');
    if (
      /^python\/lib\/python3\.14\/site-packages\/pip(?:\/|-[^/]+\.(?:dist|egg)-info\/|(?:-[^/]+)?\.pth$)/i.test(rel)
      || /^python\/lib\/python3\.14\/ensurepip(?:\/|$)/i.test(rel)
      || /^python\/bin\/pip(?:\d+(?:\.\d+)*)?$/i.test(rel)
    ) {
      fail(`Linux package must not bundle pip: ${rel}`);
    }
    assertNotForbiddenPackagedPath(rel);
  }

  assertLinuxPackagedPythonTrims(resourcesRoot);
  assertNoRetiredWhisperPythonPackages(resourcesRoot);
  const parakeetBase = assertLinuxParakeetBaseRuntime(
    resourcesRoot,
    parakeetBaseLock === undefined ? {} : { lock: parakeetBaseLock },
  );

  assertExecutableFile(path.join(path.dirname(resourcesRoot), 'avanevis'), 'app program');
  const appCodeProblems = findPackagedAppCodeProblemsInDir(resourcesRoot);
  if (appCodeProblems.length > 0) {
    fail(describePackagedAppCodeProblems(appCodeProblems));
  }

  return {
    parakeetBase,
    pythonPath,
    ffmpegPath,
    backendPath,
    noticesPath,
  };
}

function assertLinuxPackagedRuntimeIsolation(resourcesRoot, { env = {}, spawnSyncFn = spawnSync, parakeetBaseLock = undefined } = {}) {
  const layout = assertLinuxPackagedLayout(resourcesRoot, { parakeetBaseLock });
  const pythonRoot = path.join(resourcesRoot, 'python');
  const bytecodeEntries = inspectLinuxPythonBytecode(pythonRoot).entries;
  const hostileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-hostile-pythonpath-'));
  const bytecodeBefore = snapshotPackagedBytecode(resourcesRoot);
  try {
    fs.writeFileSync(path.join(hostileDir, 'pulsectl.py'), 'raise RuntimeError("hostile PYTHONPATH won")\n');
    const result = spawnSyncFn(layout.pythonPath, ['-c', [
      'import os, sys',
      'assert sys.version_info[:3] >= (3, 14, 11), sys.version',
      'assert os.environ.get("AVANEVIS_PACKAGED") == "1"',
      'assert os.environ.get("PYTHONNOUSERSITE") == "1"',
      'assert os.environ.get("PYTHONDONTWRITEBYTECODE") == "1" and sys.dont_write_bytecode',
      'assert "PYTHONHOME" not in os.environ',
      'assert "PYTHONUSERBASE" not in os.environ',
      'backend = os.environ["PYTHONPATH"].split(os.pathsep)[0]',
      'assert os.path.isdir(os.path.join(backend, "audio"))',
      'import audio, transcription.parakeet_transcriber, onnxruntime',
      'import importlib.util as u',
      'assert all(u.find_spec(n) is None for n in ("faster_whisper", "ctranslate2", "mlx_whisper")), "retired Whisper package importable"',
      'assert onnxruntime.__version__ == "1.32.0", onnxruntime.__version__',
      'print(sys.executable)',
      'print(os.path.realpath(sys.executable))',
      // Re-hash every shipped .pyc's source with the packaged interpreter (stdin:
      // the python/ root and source paths relative to it) and report the magic number.
      'import json, importlib.util',
      'request = json.load(sys.stdin)',
      'hashes = {rel: importlib.util.source_hash(open(os.path.join(request["root"], rel), "rb").read()).hex() for rel in request["sources"]}',
      'print(json.dumps({"magic": importlib.util.MAGIC_NUMBER.hex(), "hashes": hashes}))',
    ].join('; ')], {
      input: JSON.stringify({ root: pythonRoot, sources: bytecodeEntries.map((entry) => entry.source) }),
      maxBuffer: 64 * 1024 * 1024,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: env.HOME || os.tmpdir(),
        AVANEVIS_PACKAGED: '1',
        PYTHONNOUSERSITE: '1',
        // Matches packaged buildPythonEnv(); the probe must not write bytecode into the package.
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONPATH: layout.backendPath,
        // Hostile extra must not be inherited by the isolation contract; the
        // verifier itself sets only the bundled backend path.
      },
      encoding: 'utf8',
      timeout: 60000,
    });
    if (result.status !== 0) {
      fail(
        `Bundled Python failed packaged isolation checks: ${result.stderr || result.stdout || result.error}`,
      );
    }
    const printedLines = String(result.stdout || '').trim().split('\n');
    const printed = printedLines[0];
    const resolvedPython = path.resolve(printed);
    const expectedRoot = path.resolve(pythonRoot);
    if (resolvedPython !== path.resolve(layout.pythonPath)
        && !resolvedPython.startsWith(expectedRoot + path.sep)) {
      fail(`Bundled Python resolved outside packaged resources: ${printed}`);
    }
    let bytecodeProbe;
    try {
      bytecodeProbe = JSON.parse(printedLines[printedLines.length - 1]);
    } catch (error) {
      fail(`Bundled Python did not report source hashes: ${error.message}`);
    }
    if (!bytecodeProbe || bytecodeProbe.magic !== LINUX_PYTHON_PYC_MAGIC_HEX || !bytecodeProbe.hashes) {
      fail(`Bundled Python bytecode magic is not ${LINUX_PYTHON_PYC_MAGIC_HEX}: ${bytecodeProbe && bytecodeProbe.magic}`);
    }
    const mismatches = findLinuxPythonBytecodeHashMismatches(bytecodeEntries, bytecodeProbe.hashes);
    if (mismatches.length > 0) {
      const more = mismatches.length > 5 ? ` (+${mismatches.length - 5} more)` : '';
      fail(`Shipped Python bytecode does not match its source (${mismatches.length}): ${mismatches.slice(0, 5).join('; ')}${more}`);
    }
    assertPackagedBackendLoads({
      pythonPath: layout.pythonPath,
      backendDir: layout.backendPath,
      spawnSyncFn,
      env: { PATH: '/usr/bin:/bin', HOME: env.HOME || os.tmpdir() },
    });
    const writtenBytecode = diffPackagedBytecode(bytecodeBefore, snapshotPackagedBytecode(resourcesRoot));
    if (writtenBytecode.length > 0) {
      fail(`Bundled Python wrote bytecode into the package: ${writtenBytecode.slice(0, 5).join(', ')}`);
    }

    const ffmpegResult = spawnSyncFn(layout.ffmpegPath, ['-version'], {
      env: { PATH: '/usr/bin:/bin', HOME: env.HOME || os.tmpdir() },
      encoding: 'utf8',
      timeout: 15000,
    });
    if (ffmpegResult.status !== 0 || !String(ffmpegResult.stdout || '').includes('ffmpeg version')) {
      fail(`Bundled ffmpeg failed: ${ffmpegResult.stderr || ffmpegResult.stdout || ffmpegResult.error}`);
    }
    return layout;
  } finally {
    fs.rmSync(hostileDir, { recursive: true, force: true });
  }
}

function assertAppImageUsesStaticRuntime(appImagePath, { spawnSyncFn = spawnSync } = {}) {
  if (!fs.existsSync(appImagePath) || !fs.statSync(appImagePath).isFile()) {
    fail(`AppImage is missing: ${appImagePath}`);
  }
  const fd = fs.openSync(appImagePath, 'r');
  const buf = Buffer.alloc(2 * 1024 * 1024);
  let bytesRead;
  try {
    bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (bytesRead < 4 || buf[0] !== 0x7f || buf.toString('ascii', 1, 4) !== 'ELF') {
    fail(`AppImage is not an ELF runtime: ${appImagePath}`);
  }
  const head = buf.slice(0, bytesRead).toString('latin1');
  for (const marker of FUSE2_RUNTIME_MARKERS) {
    if (head.includes(marker)) {
      fail(`AppImage embeds the legacy FUSE2 runtime (found ${JSON.stringify(marker)})`);
    }
  }
  const fileResult = spawnSyncFn('file', ['-b', appImagePath], {
    encoding: 'utf8',
    timeout: 15000,
  });
  const fileOutput = `${fileResult.stdout || ''}${fileResult.stderr || ''}`.trim();
  if (fileResult.status !== 0) {
    fail(`Could not inspect AppImage ELF runtime: ${fileOutput || fileResult.error}`);
  }
  if (!/ELF 64-bit/i.test(fileOutput)
      || !/(?:x86-64|x86_64)/i.test(fileOutput)
      || !/(?:static-pie linked|statically linked)/i.test(fileOutput)) {
    fail(`AppImage runtime is not a valid x86_64 static PIE ELF: ${fileOutput || '(empty file output)'}`);
  }
  return appImagePath;
}

function parsePkginfo(pkginfoText) {
  const depends = [];
  const fields = {};
  for (const line of String(pkginfoText || '').split(/\r?\n/)) {
    const match = line.match(/^([a-z]+)\s*=\s*(.*)$/);
    if (!match) {
      continue;
    }
    const key = match[1];
    const value = match[2];
    if (key === 'depend') {
      depends.push(value);
    } else if (fields[key] == null) {
      fields[key] = value;
    }
  }
  return { fields, depends };
}

function isExpectedPacmanPkgver(actual, version) {
  const base = String(version || '');
  const value = String(actual || '');
  if (!base) {
    return false;
  }
  if (value === base) {
    return true;
  }
  // Arch .PKGINFO pkgver is version-pkgrel. electron-builder emits "2.7.0-1".
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}-[1-9][0-9]*$`).test(value);
}

function assertPacmanPkginfo(pkginfoText, pkg = require('../package.json')) {
  const expected = getJustifiedPacmanDepends(pkg);
  const { fields, depends } = parsePkginfo(pkginfoText);
  const expectedFields = {
    pkgname: pkg.name,
    arch: 'x86_64',
  };
  for (const [key, expectedValue] of Object.entries(expectedFields)) {
    if (fields[key] !== expectedValue) {
      fail(`pacman .PKGINFO ${key} must be ${expectedValue}, got ${fields[key] || '(missing)'}`);
    }
  }
  if (!isExpectedPacmanPkgver(fields.pkgver, pkg.version)) {
    fail(
      `pacman .PKGINFO pkgver must be ${pkg.version} or ${pkg.version}-<pkgrel>, got ${fields.pkgver || '(missing)'}`,
    );
  }
  if (depends.length === 0) {
    fail('pacman .PKGINFO has no depend entries');
  }
  const unexpected = depends.filter((name) => !expected.includes(name));
  if (unexpected.length > 0) {
    fail(`pacman .PKGINFO has unjustified depends: ${unexpected.join(', ')}`);
  }
  const missing = expected.filter((name) => !depends.includes(name));
  if (missing.length > 0) {
    fail(`pacman .PKGINFO is missing justified depends: ${missing.join(', ')}`);
  }
  for (const name of depends) {
    const lower = name.toLowerCase();
    if (FORBIDDEN_PACMAN_PACKAGES.includes(lower)
        || FORBIDDEN_DEPEND_SUBSTRINGS.some((marker) => lower.includes(marker))) {
      fail(`pacman .PKGINFO must not depend on ${name}`);
    }
  }
  return depends;
}

function parseDebControl(controlText) {
  const fields = {};
  let currentKey = null;
  for (const line of String(controlText || '').split(/\r?\n/)) {
    const continuation = line.match(/^\s+(.*)$/);
    if (continuation && currentKey) {
      fields[currentKey] += ` ${continuation[1].trim()}`;
      continue;
    }
    const match = line.match(/^([A-Za-z][A-Za-z0-9-]*):\s*(.*)$/);
    if (!match) {
      currentKey = null;
      continue;
    }
    currentKey = match[1].toLowerCase();
    fields[currentKey] = match[2].trim();
  }
  return fields;
}

// Whole entries, with alternatives and versions: which sound library apt picks depends on them.
function parseDebDependencies(value) {
  return String(value || '')
    .split(',')
    .map((entry) => entry.trim().replace(/\s+/g, ' '))
    .filter(Boolean);
}

function assertDebControl(controlText, pkg = require('../package.json')) {
  const expected = getJustifiedDebDepends(pkg);
  const fields = parseDebControl(controlText);
  const expectedFields = {
    package: pkg.name,
    version: pkg.version,
    architecture: 'amd64',
  };
  for (const [key, expectedValue] of Object.entries(expectedFields)) {
    if (fields[key] !== expectedValue) {
      fail(`deb control ${key} must be ${expectedValue}, got ${fields[key] || '(missing)'}`);
    }
  }
  const depends = parseDebDependencies(fields.depends);
  if (depends.length === 0) {
    fail('deb control has no Depends entries');
  }
  const unexpected = depends.filter((name) => !expected.includes(name));
  if (unexpected.length > 0) {
    fail(`deb control has unjustified depends: ${unexpected.join(', ')}`);
  }
  const missing = expected.filter((name) => !depends.includes(name));
  if (missing.length > 0) {
    fail(`deb control is missing justified depends: ${missing.join(', ')}`);
  }
  return depends;
}

function isMissingCommand(result) {
  return Boolean(result && result.error && result.error.code === 'ENOENT');
}

function listArMembers(archivePath, spawnSyncFn) {
  const listed = spawnSyncFn('ar', ['t', archivePath], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (isMissingCommand(listed)) {
    fail(`Failed to read deb archive ${archivePath}: ar is not available (install binutils)`);
  }
  if (listed.status !== 0) {
    fail(`Failed to list deb members in ${archivePath}: ${listed.stderr || listed.error}`);
  }
  return String(listed.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function findDebArchiveMember(members, prefix) {
  return members.find((name) => name === prefix || name.startsWith(`${prefix}.`)) || null;
}

function extractArMember(archivePath, memberName, destDir, spawnSyncFn) {
  fs.mkdirSync(destDir, { recursive: true });
  const extracted = spawnSyncFn('ar', ['x', archivePath, memberName], {
    cwd: destDir,
    encoding: 'utf8',
    timeout: 120000,
  });
  if (isMissingCommand(extracted)) {
    fail(`Failed to extract ${memberName} from ${archivePath}: ar is not available (install binutils)`);
  }
  if (extracted.status !== 0) {
    fail(`Failed to extract ${memberName} from ${archivePath}: ${extracted.stderr || extracted.error}`);
  }
  const memberPath = path.join(destDir, memberName);
  if (!fs.existsSync(memberPath)) {
    fail(`ar did not extract ${memberName} from ${archivePath}`);
  }
  return memberPath;
}

function readTarMember(archivePath, memberNames, spawnSyncFn) {
  const errors = [];
  for (const memberName of memberNames) {
    const result = spawnSyncFn('tar', ['-xOf', archivePath, memberName], {
      encoding: 'utf8',
      timeout: 30000,
    });
    if (!isMissingCommand(result) && result.status === 0) {
      return result.stdout;
    }
    errors.push(`${memberName}: ${result.stderr || result.error || `status ${result.status}`}`);
  }
  fail(`Failed to read ${memberNames.join(' or ')} from ${archivePath} (${errors.join('; ')})`);
}

function readDebControlWithAr(archivePath, spawnSyncFn) {
  const members = listArMembers(archivePath, spawnSyncFn);
  const controlMember = findDebArchiveMember(members, 'control.tar');
  if (!controlMember) {
    fail(`deb archive ${archivePath} has no control.tar* member`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-deb-control-'));
  try {
    const controlTar = extractArMember(archivePath, controlMember, tmp, spawnSyncFn);
    return readTarMember(controlTar, ['./control', 'control'], spawnSyncFn);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function extractDebWithAr(archivePath, destDir, spawnSyncFn) {
  const members = listArMembers(archivePath, spawnSyncFn);
  const dataMember = findDebArchiveMember(members, 'data.tar');
  if (!dataMember) {
    fail(`deb archive ${archivePath} has no data.tar* member`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-deb-data-'));
  try {
    const dataTar = extractArMember(archivePath, dataMember, tmp, spawnSyncFn);
    fs.mkdirSync(destDir, { recursive: true });
    const extracted = spawnSyncFn('tar', ['-xf', dataTar, '-C', destDir], {
      encoding: 'utf8',
      timeout: 120000,
    });
    if (extracted.status !== 0) {
      fail(
        `Failed to extract deb data from ${archivePath}: `
        + `${extracted.stderr || extracted.stdout || extracted.error}`,
      );
    }
    return destDir;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function readDebControlFromArchive(archivePath, { spawnSyncFn = spawnSync } = {}) {
  const result = spawnSyncFn('dpkg-deb', ['-f', archivePath], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (!isMissingCommand(result) && result.status === 0) {
    return result.stdout;
  }
  if (!isMissingCommand(result)) {
    fail(`Failed to read deb control from ${archivePath}: ${result.stderr || result.error}`);
  }
  return readDebControlWithAr(archivePath, spawnSyncFn);
}

function extractDebArchive(archivePath, destDir, { spawnSyncFn = spawnSync } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  const result = spawnSyncFn('dpkg-deb', ['-x', archivePath, destDir], {
    encoding: 'utf8',
    timeout: 120000,
  });
  if (!isMissingCommand(result) && result.status === 0) {
    return destDir;
  }
  if (!isMissingCommand(result)) {
    fail(`Failed to extract deb archive ${archivePath}: ${result.stderr || result.stdout || result.error}`);
  }
  return extractDebWithAr(archivePath, destDir, spawnSyncFn);
}

function verifyDebArchivePayload(
  archivePath,
  pkg = require('../package.json'),
  { spawnSyncFn = spawnSync } = {},
) {
  const control = readDebControlFromArchive(archivePath, { spawnSyncFn });
  const depends = assertDebControl(control, pkg);
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-deb-'));
  try {
    extractDebArchive(archivePath, extractDir, { spawnSyncFn });
    const resourcesRoot = findLinuxResourcesRoot(extractDir);
    if (!resourcesRoot) {
      fail(`Could not find packaged resources in deb archive ${archivePath}`);
    }
    assertLinuxPackagedLayout(resourcesRoot);
    return { depends };
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
}

function readPkginfoFromPacmanArchive(archivePath, { spawnSyncFn = spawnSync } = {}) {
  const result = spawnSyncFn('tar', ['-xOf', archivePath, '.PKGINFO'], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (result.status !== 0) {
    fail(`Failed to read .PKGINFO from ${archivePath}: ${result.stderr || result.error}`);
  }
  return result.stdout;
}

function extractPacmanArchive(archivePath, destDir, { spawnSyncFn = spawnSync } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  const result = spawnSyncFn('tar', ['-xf', archivePath, '-C', destDir], {
    encoding: 'utf8',
    timeout: 120000,
  });
  if (result.status !== 0) {
    fail(`Failed to extract pacman archive ${archivePath}: ${result.stderr || result.stdout || result.error}`);
  }
  return destDir;
}

function verifyPacmanArchivePayload(
  archivePath,
  pkg = require('../package.json'),
  { spawnSyncFn = spawnSync } = {},
) {
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-pacman-'));
  try {
    extractPacmanArchive(archivePath, extractDir, { spawnSyncFn });
    const pkginfoPath = path.join(extractDir, '.PKGINFO');
    if (!fs.existsSync(pkginfoPath)) {
      fail(`pacman archive is missing .PKGINFO: ${archivePath}`);
    }
    const pkginfo = fs.readFileSync(pkginfoPath, 'utf8');
    const depends = assertPacmanPkginfo(pkginfo, pkg);
    const resourcesRoot = findLinuxResourcesRoot(extractDir);
    if (!resourcesRoot) {
      fail(`Could not find packaged resources in pacman archive ${archivePath}`);
    }
    assertLinuxPackagedLayout(resourcesRoot);
    return { depends };
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
}

function assertLinuxUpdateMetadata(distDir, appImagePath) {
  return assertUpdateMetadata(distDir, 'latest-linux.yml', appImagePath);
}

function findLinuxArtifact(distDir, suffix) {
  if (!fs.existsSync(distDir)) {
    return null;
  }
  const { version } = require('../package.json');
  const artifact = path.join(distDir, `AvaNevis-Setup-${version}${suffix}`);
  return fs.existsSync(artifact) ? artifact : null;
}

function extractAppImage(appImagePath, destDir, { spawnSyncFn = spawnSync } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  const result = spawnSyncFn(appImagePath, ['--appimage-extract'], {
    cwd: destDir,
    encoding: 'utf8',
    timeout: 120000,
  });
  if (result.status !== 0) {
    fail(`AppImage extract failed: ${result.stderr || result.stdout || result.error}`);
  }
  const extracted = path.join(destDir, 'squashfs-root');
  if (!fs.existsSync(extracted)) {
    fail(`AppImage extract did not produce squashfs-root in ${destDir}`);
  }
  return extracted;
}

function proveAppImageRuntimeLaunchesWithoutFuse(
  appImagePath,
  { spawnSyncFn = spawnSync, assertStaticRuntimeFn = assertAppImageUsesStaticRuntime } = {},
) {
  assertStaticRuntimeFn(appImagePath);
  const result = spawnSyncFn(appImagePath, ['--appimage-help'], {
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      PATH: '/usr/bin:/bin',
    },
  });
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  if (/libfuse\.so\.2/i.test(output) || /AppImages require FUSE/i.test(output)) {
    fail(`AppImage runtime still requires FUSE2: ${output}`);
  }
  if (result.status !== 0) {
    fail(
      `AppImage runtime launch failed with status ${result.status == null ? 'none' : result.status}: `
      + `${output || result.error || '(no output)'}`,
    );
  }
  return output;
}

/** Refuses what it does not know: a misspelt option must not end in "passed" with nothing checked. */
function parseArgs(argv) {
  const wanted = new Set();
  let unpackedDir = null;
  let runIsolation = true;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-runtime') {
      runIsolation = false;
    } else if (arg === '--unpacked-dir') {
      unpackedDir = argv[i += 1];
      if (!unpackedDir || unpackedDir.startsWith('--')) fail('--unpacked-dir requires a directory');
      wanted.add('--unpacked');
    } else if (['--unpacked', '--appimage', '--pacman', '--deb'].includes(arg)) {
      wanted.add(arg);
    } else {
      fail(`Unknown option: ${arg}`);
    }
  }
  const wants = (name) => wanted.size === 0 || wanted.has(name);
  return {
    unpackedDir,
    runIsolation,
    wantUnpacked: wants('--unpacked'),
    wantAppImage: wants('--appimage'),
    wantPacman: wants('--pacman'),
    wantDeb: wants('--deb'),
  };
}

function main(argv = process.argv.slice(2)) {
  const distDir = path.join(REPO_ROOT, 'dist');
  const {
    unpackedDir, wantUnpacked, wantAppImage, wantPacman, wantDeb, runIsolation,
  } = parseArgs(argv);

  if (wantUnpacked) {
    const unpacked = unpackedDir || DEFAULT_UNPACKED;
    if (!fs.existsSync(unpacked)) {
      fail(`Unpacked Linux app not found: ${unpacked}`);
    }
    const resourcesRoot = findLinuxResourcesRoot(unpacked);
    if (!resourcesRoot) {
      fail(`Could not find packaged resources under ${unpacked}`);
    }
    console.log(`Verifying unpacked Linux resources: ${resourcesRoot}`);
    const layout = runIsolation && process.platform === 'linux'
      ? assertLinuxPackagedRuntimeIsolation(resourcesRoot)
      : assertLinuxPackagedLayout(resourcesRoot);
    console.log(`Bundled Parakeet base runtime verified: ${layout.parakeetBase.adapterId}/${layout.parakeetBase.lockDigest} (${layout.parakeetBase.fileCount} files)`);
  }

  if (wantAppImage) {
    const appImage = findLinuxArtifact(distDir, '.AppImage');
    if (!appImage) {
      fail('No AvaNevis-Setup-*.AppImage found in dist/');
    }
    console.log(`Verifying AppImage: ${appImage}`);
    assertAppImageUsesStaticRuntime(appImage);
    if (process.platform === 'linux') {
      proveAppImageRuntimeLaunchesWithoutFuse(appImage);
    }
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-appimage-'));
    try {
      const extracted = extractAppImage(appImage, extractDir);
      const resourcesRoot = findLinuxResourcesRoot(extracted);
      if (!resourcesRoot) {
        fail(`Could not find packaged resources in extracted AppImage ${extracted}`);
      }
      assertLinuxPackagedLayout(resourcesRoot);
    } finally {
      fs.rmSync(extractDir, { recursive: true, force: true });
    }
    assertLinuxUpdateMetadata(distDir, appImage);
  }

  if (wantPacman) {
    const pacman = findLinuxArtifact(distDir, '.pkg.tar.zst')
      || findLinuxArtifact(distDir, '.pacman');
    if (!pacman) {
      fail('No AvaNevis-Setup-*.pkg.tar.zst (or .pacman) found in dist/');
    }
    console.log(`Verifying pacman package: ${pacman}`);
    const verified = verifyPacmanArchivePayload(pacman);
    console.log('pacman .PKGINFO depends:', verified.depends.join(', '));
  }

  if (wantDeb) {
    const deb = findLinuxArtifact(distDir, '.deb');
    if (!deb) {
      fail('No AvaNevis-Setup-*.deb found in dist/');
    }
    console.log(`Verifying deb package: ${deb}`);
    const verified = verifyDebArchivePayload(deb);
    console.log('deb control depends:', verified.depends.join(', '));
  }

  console.log('✓ Linux packaging verification passed');
}

module.exports = {
  FORBIDDEN_BASENAME_PATTERNS,
  FORBIDDEN_DEPEND_SUBSTRINGS,
  FORBIDDEN_DEB_PACKAGES,
  FORBIDDEN_PACMAN_PACKAGES,
  FORBIDDEN_SETUP_TIME_ARCHIVE_BASENAME_PATTERNS,
  FUSE2_RUNTIME_MARKERS,
  REQUIRED_LINUX_LEGAL_FILES,
  RETIRED_WHISPER_PYTHON_PACKAGES,
  assertAppImageUsesStaticRuntime,
  assertDebControl,
  assertLinuxPackagedLayout,
  assertLinuxParakeetBaseRuntime,
  assertLinuxPackagedPythonTrims,
  assertNoRetiredWhisperPythonPackages,
  assertLinuxPackagedRuntimeIsolation,
  assertLinuxUpdateMetadata,
  assertNotForbiddenPackagedPath,
  assertPacmanPkginfo,
  extractAppImage,
  extractDebArchive,
  findLinuxArtifact,
  findLinuxResourcesRoot,
  getJustifiedPacmanDepends,
  getJustifiedDebDepends,
  parseDebControl,
  parseArgs,
  parsePkginfo,
  proveAppImageRuntimeLaunchesWithoutFuse,
  readPkginfoFromPacmanArchive,
  readDebControlFromArchive,
  verifyDebArchivePayload,
  verifyPacmanArchivePayload,
};

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
