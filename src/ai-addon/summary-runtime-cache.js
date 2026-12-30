'use strict';

// Checks of the installed or bundled llama.cpp runtime against its pins.

const fs = require('fs');
const path = require('path');
const {
  AI_MODEL_CATALOG,
  getAiAddonPaths,
  getCompatibleLegacySummaryRuntimes,
  getSummaryArtifactForPlatform,
  getSummaryRuntimeArtifactForPlatform,
  getSummaryRuntimeCudaMajor,
  isLegacyCuda12SummaryRuntime,
} = require('../ai-addon-state');
const { getManagedLinuxCudaRuntimeTarget } = require('../main-process/cuda-runtime-helpers');
const {
  resolveRequiredLinuxCudaLibraryPath,
  validateLinuxCudaManagedRoot,
} = require('../main-process/linux-cuda-runtime-helpers');
const { getLinuxCudaRequiredLibraries } = require('../main-process/linux-cuda-runtime-catalog');
const { isAllowedDownloadUrl } = require('./download-helpers');
const { STORE_BUNDLED_RUNTIME_MISSING } = require('../main/distribution-mode');
const { MICROSOFT_STORE_ADVICE } = require('../renderer/app-repair-helpers');
const {
  safePathSegment,
  linuxAllowlistedLibraryExists,
  getBundledSummaryRuntimeDir,
  isStoreSummaryDistribution,
  getLegacySummaryRuntimeDir,
  getSummaryRuntimeDir,
  findRuntimeExecutablePath,
  bindFsMethod,
  hashFileSha256,
  isPinnedSha256,
  isPinnedByteSize,
} = require('./manifest-paths');

function validateBundledLinuxSummaryCuda(runtimeArtifact) {
  const cudaMajor = Number(runtimeArtifact.cudaMajor) === 13 ? 13 : 12;
  const cudaArchive = runtimeArtifact.artifacts.find((archive) => archive.kind === 'cuda-runtime-archive');
  if (!cudaArchive?.dynamicLibraryDir || !Array.isArray(cudaArchive.requiredFiles)) {
    return cudaMajor === 13
      ? 'Linux summary runtime must include a pinned CUDA 13.5 archive.'
      : 'Linux summary runtime must include a pinned CUDA 12.8 archive.';
  }
  const libraries = runtimeArtifact.requiredDynamicLibraries;
  for (const fileName of [`libcudart.so.${cudaMajor}`, `libcublas.so.${cudaMajor}`, `libcublasLt.so.${cudaMajor}`]) {
    const relativePath = `${cudaArchive.dynamicLibraryDir}/${fileName}`;
    if (!libraries.some((library) => library.fileName === fileName
      && library.source === 'summary-runtime' && library.relativePath === relativePath)
      || !cudaArchive.requiredFiles.some((file) => file.path === relativePath)) {
      return `Linux summary runtime must declare and pin its bundled CUDA dependency: ${fileName}`;
    }
  }
  if (!libraries.some((library) => library.fileName === 'libcuda.so.1' && library.source === 'nvidia-driver')) {
    return 'Linux summary runtime must declare its NVIDIA driver dependency.';
  }
  return null;
}

// One CUDA source (H-6): a CUDA 13 runtime must carry exactly the catalog's
// pinned archives and must not reference a CUDA 12 or managed-tree library.
function validateLinuxCuda13SummaryRuntimePins(runtimeArtifact, auditedRuntimes) {
  const audited = auditedRuntimes.find((candidate) => candidate.id === runtimeArtifact.id);
  const archiveIdentity = (archive) => [archive?.kind, archive?.fileName, archive?.downloadUrl, archive?.sha256, archive?.sizeBytes];
  if (!audited
    || audited.artifacts.length !== runtimeArtifact.artifacts.length
    || audited.artifacts.some((archive, index) => (
      JSON.stringify(archiveIdentity(archive)) !== JSON.stringify(archiveIdentity(runtimeArtifact.artifacts[index]))
      || JSON.stringify(archive.requiredFiles || []) !== JSON.stringify(runtimeArtifact.artifacts[index].requiredFiles || [])
    ))) {
    return 'Linux CUDA 13 summary runtime does not match its pinned archives.';
  }
  const wrongMajor = /\.so\.12(?:\.|$)|cuda-12\./;
  for (const library of runtimeArtifact.requiredDynamicLibraries || []) {
    if (library?.source === 'managed-cuda12' || wrongMajor.test(String(library?.fileName || '')) || wrongMajor.test(String(library?.relativePath || ''))) {
      return `Linux CUDA 13 summary runtime must not load CUDA 12 libraries: ${library?.fileName || 'unknown'}`;
    }
  }
  return null;
}

function getAuditedLinuxSummaryRuntimes() {
  return [
    AI_MODEL_CATALOG.summary.currentRuntimeArtifacts?.['linux-x64'],
    AI_MODEL_CATALOG.summary.b13171RuntimeArtifacts?.['linux-x64'],
    AI_MODEL_CATALOG.summary.b13023RuntimeArtifacts?.['linux-x64'],
    AI_MODEL_CATALOG.summary.cuda13RuntimeArtifacts?.['linux-x64'],
    AI_MODEL_CATALOG.summary.b12631RuntimeArtifacts?.['linux-x64'],
  ].filter(Boolean);
}

function validateSummaryRuntimeArtifact(runtimeArtifact) {
  if (!runtimeArtifact) {
    return 'Pinned llama.cpp runtime artifact is not configured for this platform.';
  }
  if (!runtimeArtifact.executableName) {
    return 'Pinned llama.cpp runtime executable name is not configured.';
  }
  if (!Array.isArray(runtimeArtifact.artifacts) || runtimeArtifact.artifacts.length === 0) {
    return 'Pinned llama.cpp runtime archives are not configured.';
  }
  if (runtimeArtifact.platform === 'linux') {
    const auditedRuntimes = getAuditedLinuxSummaryRuntimes();
    const usesAuditedClosure = auditedRuntimes.some((audited) => (
      runtimeArtifact.id === audited.id
      && runtimeArtifact.repository === audited.repository
      && runtimeArtifact.version === audited.version
      && runtimeArtifact.commit === audited.commit
      && runtimeArtifact.cudaMajor === audited.cudaMajor
    ));
    if (runtimeArtifact.arch !== 'x64' || runtimeArtifact.acceleration !== 'cuda'
      || (runtimeArtifact.cudaMajor !== 12 && !(runtimeArtifact.cudaMajor === 13 && usesAuditedClosure))) {
      return 'Linux summary runtime must be a pinned x86_64 CUDA build.';
    }
    const libraries = runtimeArtifact.requiredDynamicLibraries;
    if (!Array.isArray(libraries) || libraries.length === 0
      || libraries.some((library) => !library?.fileName || !library.source)) {
      return 'Linux summary runtime must declare its required shared-library dependencies.';
    }
    if (usesAuditedClosure) {
      if (libraries.some((library) => library.fileName === 'libnccl.so.2')) {
        return 'The audited Linux summary runtime does not use NCCL.';
      }
      const error = validateBundledLinuxSummaryCuda(runtimeArtifact)
        || (runtimeArtifact.cudaMajor === 13 ? validateLinuxCuda13SummaryRuntimePins(runtimeArtifact, auditedRuntimes) : null);
      if (error) return error;
    } else {
      if (!runtimeArtifact.artifacts.some((archive) => archive.kind === 'nccl-wheel')) {
        return 'Linux summary runtime must include a pinned NCCL CUDA 12 dependency.';
      }
      if (!libraries.some((library) => library.fileName === 'libnccl.so.2')) {
        return 'Linux summary runtime must declare its NCCL shared-library dependency.';
      }
    }
    const pinnedRuntimeFiles = getSummaryRuntimeRequiredFiles(runtimeArtifact);
    const managedLibraries = new Map(getLinuxCudaRequiredLibraries().map((library) => [library.fileName, library]));
    for (const library of libraries) {
      if (library.source === 'summary-runtime') {
        if (!library.relativePath) {
          return 'Linux summary runtime dependency metadata is incomplete.';
        }
        if (!pinnedRuntimeFiles.some((file) => file.path === library.relativePath)) {
          return `Linux summary runtime dependency is not pinned: ${library.fileName}`;
        }
      } else if (library.source === 'managed-cuda12') {
        if (!library.relativePath) {
          return 'Linux summary runtime dependency metadata is incomplete.';
        }
        const managedPin = managedLibraries.get(library.fileName);
        if (!managedPin || managedPin.relativePath !== library.relativePath) {
          return `Linux summary runtime dependency is not pinned in the managed CUDA catalog: ${library.fileName}`;
        }
      } else if (library.source !== 'nvidia-driver' && library.source !== 'system') {
        return `Unknown Linux summary runtime dependency source: ${library.source}`;
      }
    }
  }
  for (const archive of runtimeArtifact.artifacts) {
    if (!archive.fileName || !archive.downloadUrl || !isPinnedSha256(archive.sha256) || !isPinnedByteSize(archive.sizeBytes)) {
      return 'Pinned llama.cpp runtime archive metadata is incomplete.';
    }
    if (!isAllowedDownloadUrl(archive.downloadUrl)) {
      return 'Pinned llama.cpp runtime archive host is not allowed.';
    }
    if (!['zip', 'tar.gz'].includes(archive.archiveFormat)) {
      return 'Pinned llama.cpp runtime archive format is not supported.';
    }
    for (const file of archive.requiredFiles || []) {
      if (!file.path || !isPinnedSha256(file.sha256) || !isPinnedByteSize(file.sizeBytes)) {
        return 'Pinned llama.cpp runtime extracted-file metadata is incomplete.';
      }
    }
    for (const [fileName, file] of Object.entries(archive.extractedFiles || {})) {
      if (!fileName || !file.path || !isPinnedSha256(file.sha256) || !isPinnedByteSize(file.sizeBytes)) {
        return 'Pinned llama.cpp runtime library metadata is incomplete.';
      }
    }
  }

  return null;
}

function getSummaryRuntimeRequiredFiles(runtimeArtifact) {
  const files = [];
  for (const archive of runtimeArtifact?.artifacts || []) {
    for (const file of archive.requiredFiles || []) {
      files.push({ ...file });
    }
    for (const [fileName, file] of Object.entries(archive.extractedFiles || {})) {
      files.push({
        path: file.path || `${archive.dynamicLibraryDir || ''}/${fileName}`,
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
      });
    }
  }
  return files;
}

const summaryRuntimeChecksumFingerprintCache = new Map();
const summaryRuntimeDependencyFingerprintCache = new Map();

/** A drive that keeps no change time gives 0, which proves nothing: its files are always hashed. */
function hasChangeTime(stats) {
  return Number(stats.ctimeMs) > 0;
}

function getSummaryRuntimeLoaderDirectories(rootPath, runtimeArtifact, requiredFiles, executablePath) {
  const directories = new Map();
  const addDirectory = (relativeDirectory, expectedNames = [], allowRoot = false) => {
    const normalized = String(relativeDirectory || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if ((!normalized && !allowRoot) || normalized.startsWith('/') || normalized.split('/').some((part) => part === '..')) {
      throw new Error('Summary runtime loader directory is unsafe.');
    }
    const directoryPath = path.resolve(rootPath, ...normalized.split('/'));
    if (!directories.has(directoryPath)) {
      directories.set(directoryPath, new Set());
    }
    for (const name of expectedNames) {
      if (name) {
        directories.get(directoryPath).add(name);
      }
    }
  };

  for (const file of requiredFiles || []) {
    const relativePath = String(file.path || '').replace(/\\/g, '/');
    const baseName = path.posix.basename(relativePath);
    if (!isSummaryRuntimeLoaderLibraryName(baseName)) {
      continue;
    }
    const relativeDirectory = path.posix.dirname(relativePath) === '.' ? '' : path.posix.dirname(relativePath);
    // The Windows archives keep their DLLs at the top of extract/.
    addDirectory(relativeDirectory, [baseName], true);
  }
  for (const archive of runtimeArtifact?.artifacts || []) {
    if (archive.dynamicLibraryDir) {
      addDirectory(archive.dynamicLibraryDir);
    }
  }
  if (executablePath) {
    const relativeExecutableDir = path.relative(rootPath, path.dirname(executablePath));
    addDirectory(relativeExecutableDir, [], true);
  }

  return directories;
}

// Names a dynamic loader can resolve: ELF .so on Linux, .dylib on macOS and .dll
// on Windows. Windows and macOS file systems usually ignore case.
function isSummaryRuntimeLoaderLibraryName(name) {
  return /\.so(?:\.|$)/.test(name) || /\.(?:dylib|dll)$/i.test(name);
}

function isCaseInsensitiveSummaryRuntimePlatform(platform) {
  return platform === 'win32' || platform === 'darwin';
}

function readSummaryRuntimeFileIdentity(filePath, fsModule) {
  const statSync = bindFsMethod(fsModule, 'statSync');
  try {
    const stats = statSync(filePath, { bigint: true });
    const ino = stats?.ino;
    if (ino === undefined || ino === null || ino === 0 || ino === 0n) return null;
    return `${String(stats.dev)}:${String(ino)}`;
  } catch (_error) {
    return null;
  }
}

// The real paths and file identities of every pinned file, for deciding whether
// a symbolic link or a differently cased name is one of them.
function getPinnedSummaryRuntimeFileSet(rootPath, requiredFiles, fsModule) {
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  const realPaths = new Set();
  const identities = new Set();
  for (const file of requiredFiles || []) {
    const relativePath = String(file.path || '').replace(/\\/g, '/');
    if (!relativePath) continue;
    try {
      const realFile = path.resolve(realpathSync(path.join(rootPath, ...relativePath.split('/'))));
      realPaths.add(realFile);
      const identity = readSummaryRuntimeFileIdentity(realFile, fsModule);
      if (identity) identities.add(identity);
    } catch (_error) {
      // A missing pinned file has already failed verification.
    }
  }
  return {
    has(realFile) {
      if (realPaths.has(realFile)) return true;
      const identity = readSummaryRuntimeFileIdentity(realFile, fsModule);
      return Boolean(identity && identities.has(identity));
    },
  };
}

// Windows and macOS: every symbolic link under the extract root must resolve to
// a pinned file inside it. A link to an unpinned file, a link out of the root and
// a directory link are all refused. Links are not followed.
function collectUnpinnedSummaryRuntimeSymlinks({ runtimeDir, requiredFiles, fsModule = fs } = {}) {
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  if (!readdirSync || !lstatSync || !realpathSync) {
    throw new Error('File system cannot inspect the summary runtime links.');
  }
  const rootPath = path.resolve(runtimeDir);
  const realRoot = path.resolve(realpathSync(rootPath));
  const pinned = getPinnedSummaryRuntimeFileSet(rootPath, requiredFiles, fsModule);
  const refused = [];
  const queue = [rootPath];
  while (queue.length) {
    const currentDir = queue.shift();
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const entryPath = path.join(currentDir, String(entry.name));
      const stats = lstatSync(entryPath);
      if (stats.isSymbolicLink?.()) {
        let realTarget = null;
        try {
          realTarget = path.resolve(realpathSync(entryPath));
        } catch (_error) {
          realTarget = null;
        }
        if (!realTarget || !isContainedRealPath(realRoot, realTarget) || !pinned.has(realTarget)) {
          refused.push(path.relative(rootPath, entryPath).split(path.sep).join('/'));
        }
        continue;
      }
      if (stats.isDirectory?.()) {
        queue.push(entryPath);
      }
    }
  }
  return refused;
}

function getSummaryRuntimeAllowedSymlinkNames(expectedNames) {
  const aliases = new Set();
  for (const name of expectedNames) {
    const match = String(name).match(/^(.*\.so)(?:\.\d.*)?$/);
    if (!match) {
      continue;
    }
    aliases.add(match[1]);
    const major = String(name).match(/\.so\.(\d+)/)?.[1];
    if (major) aliases.add(`${match[1]}.${major}`);
  }
  return aliases;
}

function collectUnexpectedSummaryRuntimeLoaderFiles({
  runtimeDir,
  runtimeArtifact,
  requiredFiles,
  executablePath,
  fsModule = fs,
} = {}) {
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  if (!readdirSync || !lstatSync || !realpathSync) {
    throw new Error('File system cannot inspect the summary runtime loader directories.');
  }
  const rootPath = path.resolve(runtimeDir);
  const realRoot = path.resolve(realpathSync(rootPath));
  const directories = getSummaryRuntimeLoaderDirectories(rootPath, runtimeArtifact, requiredFiles, executablePath);
  const caseInsensitive = isCaseInsensitiveSummaryRuntimePlatform(runtimeArtifact?.platform);
  const pinned = caseInsensitive ? getPinnedSummaryRuntimeFileSet(rootPath, requiredFiles, fsModule) : null;
  const unexpected = [];

  for (const [directoryPath, expectedNames] of directories) {
    let directoryStats;
    try {
      directoryStats = lstatSync(directoryPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    if (!directoryStats?.isDirectory?.()) {
      throw new Error(`Summary runtime loader directory is not a directory: ${path.basename(directoryPath)}`);
    }
    const allowedAliases = getSummaryRuntimeAllowedSymlinkNames(expectedNames);
    for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
      const name = String(entry.name || '');
      if (!isSummaryRuntimeLoaderLibraryName(name) || expectedNames.has(name)) {
        continue;
      }
      const candidate = path.join(directoryPath, name);
      const stats = lstatSync(candidate);
      if (caseInsensitive) {
        // A differently cased name is allowed only when it is a pinned file
        // itself; a link only when it resolves to a pinned file inside the root.
        let realCandidate = null;
        try {
          realCandidate = path.resolve(realpathSync(candidate));
        } catch (_error) {
          realCandidate = null;
        }
        if (realCandidate && isContainedRealPath(realRoot, realCandidate) && pinned.has(realCandidate)) {
          continue;
        }
        unexpected.push(path.relative(rootPath, candidate).split(path.sep).join('/'));
        continue;
      }
      if (allowedAliases.has(name) && stats.isSymbolicLink?.()) {
        const realCandidate = path.resolve(realpathSync(candidate));
        const relative = path.relative(realRoot, realCandidate);
        if (!relative.startsWith('..') && !path.isAbsolute(relative) && expectedNames.has(path.basename(realCandidate))) {
          continue;
        }
      }
      unexpected.push(path.relative(rootPath, candidate).split(path.sep).join('/'));
    }
  }
  return unexpected;
}

async function verifySummaryPinnedFile({
  filePath,
  pin,
  fsModule,
  verifyChecksum,
  verifyChecksumIfChanged,
} = {}) {
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  const statSync = bindFsMethod(fsModule, 'statSync');
  if (!lstatSync || !realpathSync || !statSync) {
    return 'File system cannot validate the summary runtime dependency.';
  }
  try {
    const lstat = lstatSync(filePath);
    if (lstat.isSymbolicLink?.()) {
      return `Summary runtime dependency must not be a symbolic link: ${path.basename(filePath)}`;
    }
    const stats = statSync(realpathSync(filePath));
    if (!stats?.isFile?.() || Number(stats.size) !== Number(pin.sizeBytes)) {
      return `Summary runtime dependency size mismatch: ${path.basename(filePath)}`;
    }
    if (!verifyChecksum) {
      return null;
    }
    const realFile = path.resolve(realpathSync(filePath));
    const fingerprint = `${realFile}\0${Number(stats.size)}\0${Number(stats.mtimeMs)}\0${Number(stats.ctimeMs)}`;
    const reusesHashes = verifyChecksumIfChanged && hasChangeTime(stats);
    if (reusesHashes) {
      const cached = summaryRuntimeDependencyFingerprintCache.get(fingerprint);
      if (cached && cached.expectedSha256 === pin.sha256 && cached.actualSha256 === pin.sha256) {
        return null;
      }
    }
    const actualSha256 = await hashFileSha256(realFile, fsModule);
    if (actualSha256 !== pin.sha256) {
      summaryRuntimeDependencyFingerprintCache.delete(fingerprint);
      return `Summary runtime dependency hash mismatch: ${path.basename(filePath)}`;
    }
    if (reusesHashes) {
      summaryRuntimeDependencyFingerprintCache.set(fingerprint, {
        expectedSha256: pin.sha256,
        actualSha256,
      });
    }
    return null;
  } catch (error) {
    return error.message || `Summary runtime dependency is missing: ${path.basename(filePath)}`;
  }
}

async function verifySummaryRuntimeDynamicLibraries({
  userDataDir,
  runtimeDir,
  runtimeArtifact,
  requiredFiles,
  fsModule = fs,
  verifyChecksum = false,
  verifyChecksumIfChanged = false,
} = {}) {
  const runtimeLibraries = runtimeArtifact?.requiredDynamicLibraries || [];
  const managedLibraries = getLinuxCudaRequiredLibraries();
  const requiredByPath = new Map((requiredFiles || []).map((file) => [
    String(file.path || '').replace(/\\/g, '/'),
    file,
  ]));
  let managedRoot = null;

  for (const library of runtimeLibraries) {
    const name = String(library.fileName || '');
    if (!name || !library.source) {
      return 'Linux summary runtime dependency metadata is incomplete.';
    }
    if (library.source === 'summary-runtime') {
      const relativePath = String(library.relativePath || '').replace(/\\/g, '/');
      if (!relativePath || relativePath.startsWith('/') || relativePath.split('/').some((part) => part === '..')) {
        return `Unsafe Linux summary runtime dependency path: ${name}`;
      }
      const pin = requiredByPath.get(relativePath);
      if (!pin) {
        return `Summary runtime dependency is not pinned: ${name}`;
      }
      const error = await verifySummaryPinnedFile({
        filePath: path.join(runtimeDir, ...relativePath.split('/')),
        pin,
        fsModule,
        verifyChecksum,
        verifyChecksumIfChanged,
      });
      if (error) {
        return error;
      }
      continue;
    }
    if (library.source === 'managed-cuda12') {
      const pin = managedLibraries.find((entry) => entry.fileName === name);
      if (!pin) {
        return `Summary runtime dependency is not pinned in the managed CUDA catalog: ${name}`;
      }
      if (!managedRoot) {
        managedRoot = getManagedLinuxCudaRuntimeTarget(userDataDir);
        try {
          managedRoot = validateLinuxCudaManagedRoot(managedRoot, fsModule);
        } catch (error) {
          return error.message;
        }
      }
      let filePath;
      try {
        filePath = resolveRequiredLinuxCudaLibraryPath(managedRoot, pin, fsModule);
      } catch (error) {
        return error.message;
      }
      const error = await verifySummaryPinnedFile({
        filePath,
        pin,
        fsModule,
        verifyChecksum,
        verifyChecksumIfChanged,
      });
      if (error) {
        return error;
      }
      continue;
    }
    if (library.source === 'nvidia-driver' || library.source === 'system') {
      if (!linuxAllowlistedLibraryExists(name, fsModule)) {
        return `Required Linux summary system library is not available: ${name}`;
      }
      continue;
    }
    return `Unknown Linux summary runtime dependency source: ${library.source}`;
  }
  return null;
}

// Every launcher (main, Chat, the Python runner) finds the executable by name
// under extract/, so a pinned runtime must hold exactly one file of that name,
// at its pinned path.
function findPinnedSummaryRuntimeExecutableError(rootPath, runtimeArtifact, requiredFiles, fsModule) {
  const executableName = String(runtimeArtifact?.executableName || '');
  const pin = requiredFiles.find((file) => path.posix.basename(String(file.path || '').replace(/\\/g, '/')) === executableName);
  if (!executableName || !pin) {
    return 'Summary runtime pins do not include its executable.';
  }
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const pinnedPath = path.join(rootPath, ...String(pin.path).replace(/\\/g, '/').split('/'));
  const found = [];
  const queue = [rootPath];
  while (queue.length) {
    const currentDir = queue.shift();
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const entryPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        queue.push(entryPath);
      } else if (String(entry.name).toLowerCase() === executableName.toLowerCase()) {
        found.push(entryPath);
      }
    }
  }
  return found.length === 1 && found[0] === pinnedPath ? null : `Summary runtime does not run the pinned ${executableName}.`;
}

async function verifySummaryRuntimeFiles(runtimeDir, runtimeArtifact, fsModule = fs, verifyChecksum = false, verifyChecksumIfChanged = false) {
  const requiredFiles = getSummaryRuntimeRequiredFiles(runtimeArtifact);
  if (requiredFiles.length === 0) {
    return { ok: true, checksumSkippedUnchanged: false, error: null };
  }
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  const statSync = bindFsMethod(fsModule, 'statSync');
  if (!existsSync || !lstatSync || !realpathSync || !statSync || !bindFsMethod(fsModule, 'readdirSync')) {
    return { ok: false, checksumSkippedUnchanged: false, error: 'File system cannot validate the summary runtime files.' };
  }

  const rootPath = path.resolve(runtimeDir);
  let realRoot;
  try {
    realRoot = path.resolve(realpathSync(rootPath));
  } catch (error) {
    return { ok: false, checksumSkippedUnchanged: false, error: 'Summary runtime extraction directory is not available.' };
  }
  try {
    const executableError = findPinnedSummaryRuntimeExecutableError(rootPath, runtimeArtifact, requiredFiles, fsModule);
    if (executableError) {
      return { ok: false, checksumSkippedUnchanged: false, error: executableError };
    }
  } catch (error) {
    return { ok: false, checksumSkippedUnchanged: false, error: 'Summary runtime extraction directory cannot be read.' };
  }
  let skippedAll = true;
  for (const file of requiredFiles) {
    const relativePath = String(file.path || '').replace(/\\/g, '/');
    if (!relativePath || relativePath.startsWith('/') || relativePath.split('/').some((part) => part === '..')) {
      return { ok: false, checksumSkippedUnchanged: false, error: `Unsafe summary runtime file path: ${relativePath}` };
    }
    const filePath = path.join(rootPath, ...relativePath.split('/'));
    try {
      const lstat = lstatSync(filePath);
      if (lstat.isSymbolicLink?.()) {
        return { ok: false, checksumSkippedUnchanged: false, error: `Summary runtime file must not be a symbolic link: ${path.basename(filePath)}` };
      }
      const realFile = path.resolve(realpathSync(filePath));
      const relative = path.relative(realRoot, realFile);
      if (relative.startsWith('..') || path.isAbsolute(relative)) {
        return { ok: false, checksumSkippedUnchanged: false, error: 'Summary runtime file escapes its managed extraction directory.' };
      }
      const stats = statSync(realFile);
      if (!stats?.isFile?.() || Number(stats.size) !== Number(file.sizeBytes)) {
        return { ok: false, checksumSkippedUnchanged: false, error: `Summary runtime file size mismatch: ${path.basename(filePath)}` };
      }
      if (!verifyChecksum) {
        continue;
      }
      const fingerprint = `${realFile}\0${Number(stats.size)}\0${Number(stats.mtimeMs)}\0${Number(stats.ctimeMs)}`;
      const reusesHashes = verifyChecksumIfChanged && hasChangeTime(stats);
      if (reusesHashes) {
        const cached = summaryRuntimeChecksumFingerprintCache.get(fingerprint);
        if (cached && cached.expectedSha256 === file.sha256 && cached.actualSha256 === file.sha256) {
          continue;
        }
      }
      skippedAll = false;
      const actualSha256 = await hashFileSha256(realFile, fsModule);
      if (actualSha256 !== file.sha256) {
        return { ok: false, checksumSkippedUnchanged: false, error: `Summary runtime file hash mismatch: ${path.basename(filePath)}` };
      }
      if (reusesHashes) {
        summaryRuntimeChecksumFingerprintCache.set(fingerprint, {
          expectedSha256: file.sha256,
          actualSha256,
        });
      }
    } catch (error) {
      const missing = `Summary runtime file is missing: ${path.basename(filePath)}`;
      return { ok: false, checksumSkippedUnchanged: false, error: (error.code !== 'ENOENT' && error.message) || missing };
    }
  }
  if (!verifyChecksum) {
    return { ok: true, checksumSkippedUnchanged: false, error: null };
  }
  let unexpectedLoaderFiles;
  try {
    unexpectedLoaderFiles = collectUnexpectedSummaryRuntimeLoaderFiles({
      runtimeDir: rootPath,
      runtimeArtifact,
      requiredFiles,
      executablePath: requiredFiles
        .map((file) => path.join(rootPath, ...String(file.path || '').replace(/\\/g, '/').split('/')))
        .find((filePath) => path.basename(filePath) === runtimeArtifact?.executableName),
      fsModule,
    });
  } catch (_error) {
    // Fail closed: a scan that cannot finish leaves the runtime invalid.
    return { ok: false, checksumSkippedUnchanged: false, error: 'Summary runtime loader directories cannot be read.' };
  }
  if (unexpectedLoaderFiles.length > 0) {
    return {
      ok: false,
      checksumSkippedUnchanged: false,
      error: `Unexpected summary runtime loader files: ${unexpectedLoaderFiles.join(', ')}`,
    };
  }
  if (isCaseInsensitiveSummaryRuntimePlatform(runtimeArtifact?.platform)) {
    let unpinnedLinks;
    try {
      unpinnedLinks = collectUnpinnedSummaryRuntimeSymlinks({ runtimeDir: rootPath, requiredFiles, fsModule });
    } catch (_error) {
      return { ok: false, checksumSkippedUnchanged: false, error: 'Summary runtime extraction directory cannot be read.' };
    }
    if (unpinnedLinks.length > 0) {
      return {
        ok: false,
        checksumSkippedUnchanged: false,
        error: `Summary runtime links do not point at pinned files: ${unpinnedLinks.join(', ')}`,
      };
    }
  }
  return { ok: true, checksumSkippedUnchanged: verifyChecksumIfChanged && skippedAll, error: null };
}

async function evaluateSummaryRuntimeCacheAtDir({
  userDataDir,
  platform,
  runtimeDir,
  runtimeArtifact,
  fsModule = fs,
  verifyChecksum = false,
  verifyChecksumIfChanged = false,
} = {}) {
  const expectedExecutablePath = runtimeDir && runtimeArtifact?.executableName
    ? path.join(runtimeDir, runtimeArtifact.executableName)
    : null;
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  const validationError = validateSummaryRuntimeArtifact(runtimeArtifact);
  const executablePath = findRuntimeExecutablePath(runtimeDir, runtimeArtifact && runtimeArtifact.executableName, fsModule)
    || (expectedExecutablePath && existsSync && existsSync(expectedExecutablePath) ? expectedExecutablePath : null);
  const installed = Boolean(executablePath && existsSync && existsSync(executablePath));
  const partial = Boolean(runtimeDir && existsSync && existsSync(runtimeDir) && !installed);
  const runtimeIntegrity = installed
    ? await verifySummaryRuntimeFiles(path.join(runtimeDir, 'extract'), runtimeArtifact, fsModule, verifyChecksum, verifyChecksumIfChanged)
    : { ok: false, checksumSkippedUnchanged: false, error: null };
  const runtimeDependencyError = installed && runtimeIntegrity.ok && platform === 'linux'
    ? await verifySummaryRuntimeDynamicLibraries({
      userDataDir,
      runtimeDir: path.join(runtimeDir, 'extract'),
      runtimeArtifact,
      requiredFiles: getSummaryRuntimeRequiredFiles(runtimeArtifact),
      fsModule,
      verifyChecksum,
      verifyChecksumIfChanged,
    })
    : null;

  return {
    installed,
    partial,
    valid: installed && !validationError && runtimeIntegrity.ok && !runtimeDependencyError,
    validationStatus: validationError
      ? 'pendingPinnedRuntime'
      : installed ? (runtimeIntegrity.ok && !runtimeDependencyError ? 'ready' : 'error') : 'notConfigured',
    reason: validationError || (installed
      ? (runtimeIntegrity.error || runtimeDependencyError)
      : 'llama.cpp runtime is not installed.'),
    checksumSkippedUnchanged: runtimeIntegrity.checksumSkippedUnchanged,
    estimatedDownloadBytes: Array.isArray(runtimeArtifact?.artifacts)
      ? runtimeArtifact.artifacts.reduce((total, runtimeArchive) => total + (Number(runtimeArchive.sizeBytes) || 0), 0)
      : null,
    runtimeDir,
    expectedExecutablePath,
    executablePath,
    runtimeArtifact,
  };
}

function isContainedRealPath(realRoot, realCandidate) {
  const relative = path.relative(realRoot, realCandidate);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function isAllowedBundledLibrarySymlink(name, platform) {
  if (platform === 'win32') {
    return false;
  }
  return /\.so(?:\.\d+)*$/.test(name) || /\.dylib$/.test(name);
}

function inspectBundledSummaryRuntimeTree({
  bundledDir,
  platform = process.platform,
  executableName,
  serverExecutableName,
  fsModule = fs,
} = {}) {
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const statSync = bindFsMethod(fsModule, 'statSync');
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const existsSync = bindFsMethod(fsModule, 'existsSync');
  if (!bundledDir || !lstatSync || !statSync || !realpathSync || !readdirSync || !existsSync) {
    return { ok: false, reason: 'The bundled Store llama.cpp runtime is missing or invalid.' };
  }

  let rootLstat;
  try {
    rootLstat = lstatSync(bundledDir);
  } catch (_error) {
    return { ok: false, reason: 'The bundled Store llama.cpp runtime directory is missing.' };
  }
  if (!rootLstat || rootLstat.isSymbolicLink?.() || !rootLstat.isDirectory?.()) {
    return { ok: false, reason: 'The bundled Store llama.cpp runtime directory is invalid.' };
  }

  let realRoot;
  try {
    realRoot = path.resolve(realpathSync(bundledDir));
  } catch (_error) {
    return { ok: false, reason: 'Could not resolve the bundled Store llama.cpp runtime directory.' };
  }

  const visitedDirs = new Set();
  const executableMatches = [];
  const serverMatches = [];
  const queue = [bundledDir];

  while (queue.length > 0) {
    const currentDir = queue.shift();
    let realCurrentDir;
    try {
      realCurrentDir = path.resolve(realpathSync(currentDir));
    } catch (_error) {
      return { ok: false, reason: 'Bundled Store llama.cpp runtime directory could not be resolved.' };
    }
    if (realCurrentDir !== realRoot && !isContainedRealPath(realRoot, realCurrentDir)) {
      return { ok: false, reason: 'Bundled Store llama.cpp runtime directory escaped its bundled root.' };
    }
    if (visitedDirs.has(realCurrentDir)) {
      continue;
    }
    visitedDirs.add(realCurrentDir);

    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (_error) {
      return { ok: false, reason: 'Could not inspect the bundled Store llama.cpp runtime directory.' };
    }

    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name);
      let entryLstat;
      try {
        entryLstat = lstatSync(entryPath);
      } catch (_error) {
        return { ok: false, reason: `Could not inspect bundled llama.cpp runtime entry: ${entry.name}` };
      }
      if (entryLstat.isSymbolicLink?.()) {
        if (
          entry.name === executableName
          || entry.name === serverExecutableName
          || !isAllowedBundledLibrarySymlink(entry.name, platform)
        ) {
          return { ok: false, reason: `Bundled llama.cpp runtime must not contain symbolic links: ${entry.name}` };
        }
        let realTarget;
        try {
          realTarget = path.resolve(realpathSync(entryPath));
        } catch (_error) {
          return { ok: false, reason: `Bundled llama.cpp runtime symlink is broken: ${entry.name}` };
        }
        if (!isContainedRealPath(realRoot, realTarget)) {
          return { ok: false, reason: `Bundled llama.cpp runtime symlink escaped the bundled directory: ${entry.name}` };
        }
        if (statSync) {
          let targetStat;
          try {
            targetStat = statSync(realTarget);
          } catch (_error) {
            return { ok: false, reason: `Bundled llama.cpp runtime symlink target is unreadable: ${entry.name}` };
          }
          if (!targetStat?.isFile?.()) {
            return { ok: false, reason: `Bundled llama.cpp runtime symlink target must be a regular file: ${entry.name}` };
          }
        }
        continue;
      }
      if (entryLstat.isDirectory?.()) {
        queue.push(entryPath);
        continue;
      }
      if (!entryLstat.isFile?.()) {
        return { ok: false, reason: `Bundled llama.cpp runtime contains an unsupported file entry: ${entry.name}` };
      }
      let realFile;
      try {
        realFile = path.resolve(realpathSync(entryPath));
      } catch (_error) {
        return { ok: false, reason: `Could not resolve bundled llama.cpp runtime file: ${entry.name}` };
      }
      if (!isContainedRealPath(realRoot, realFile)) {
        return { ok: false, reason: `Bundled llama.cpp runtime file escaped the bundled directory: ${entry.name}` };
      }
      if (entry.name === executableName) {
        executableMatches.push(realFile);
      } else if (entry.name === serverExecutableName) {
        serverMatches.push(realFile);
      }
    }
  }

  const pickPreferred = (matches) => {
    if (!matches.length) {
      return null;
    }
    const extractPrefix = `${path.join(realRoot, 'extract')}${path.sep}`;
    const inExtract = matches.find((candidate) => candidate.startsWith(extractPrefix));
    if (inExtract) {
      return inExtract;
    }
    const direct = matches.find((candidate) => path.dirname(candidate) === realRoot);
    return direct || matches[0];
  };

  const executablePath = pickPreferred(executableMatches);
  if (!executablePath) {
    return { ok: false, reason: `Bundled Store llama.cpp runtime is missing ${executableName}.` };
  }

  const siblingServer = path.join(path.dirname(executablePath), serverExecutableName);
  const serverExecutablePath = serverMatches.includes(siblingServer)
    ? siblingServer
    : pickPreferred(serverMatches);

  return {
    ok: true,
    runtimeDir: realRoot,
    executablePath,
    serverExecutablePath: serverExecutablePath || null,
    reason: null,
  };
}

function evaluateBundledSummaryRuntimeCache({
  platform = process.platform,
  runtimeArtifact,
  resourcesPath = process.resourcesPath,
  fsModule = fs,
} = {}) {
  const bundledDir = getBundledSummaryRuntimeDir(resourcesPath);
  const executableName = (runtimeArtifact && runtimeArtifact.executableName)
    || (platform === 'win32' ? 'llama-cli.exe' : 'llama-cli');
  const serverExecutableName = platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const inspected = inspectBundledSummaryRuntimeTree({
    bundledDir,
    platform,
    executableName,
    serverExecutableName,
    fsModule,
  });

  if (!inspected.ok) {
    return {
      installed: false,
      partial: false,
      valid: false,
      bundledRuntime: true,
      errorCode: STORE_BUNDLED_RUNTIME_MISSING,
      validationStatus: 'error',
      reason: `The Summaries & Chat files that come with AvaNevis are missing or damaged. ${MICROSOFT_STORE_ADVICE} (${inspected.reason})`,
      checksumSkippedUnchanged: false,
      estimatedDownloadBytes: 0,
      runtimeDir: bundledDir,
      expectedExecutablePath: bundledDir ? path.join(bundledDir, executableName) : null,
      executablePath: null,
      serverExecutablePath: null,
      runtimeArtifact,
    };
  }

  return {
    installed: true,
    partial: false,
    valid: true,
    bundledRuntime: true,
    errorCode: null,
    validationStatus: 'ready',
    reason: null,
    checksumSkippedUnchanged: false,
    estimatedDownloadBytes: 0,
    runtimeDir: inspected.runtimeDir,
    expectedExecutablePath: path.join(inspected.runtimeDir, executableName),
    executablePath: inspected.executablePath,
    serverExecutablePath: inspected.serverExecutablePath,
    runtimeArtifact,
  };
}

function formatSummaryRuntimeDisplayName(runtimeArtifact) {
  if (runtimeArtifact?.runtime && runtimeArtifact?.version) {
    return `${runtimeArtifact.runtime} ${runtimeArtifact.version}`;
  }
  if (typeof runtimeArtifact?.label === 'string' && runtimeArtifact.label.trim()) {
    return runtimeArtifact.label.trim();
  }
  if (typeof runtimeArtifact?.version === 'string' && runtimeArtifact.version.trim()) {
    return runtimeArtifact.version.trim();
  }
  return null;
}

function buildLegacySummaryRuntimeRepairMessage({ isLegacyCuda12, isLegacyMacMetal, targetRuntimeArtifact }) {
  if (isLegacyCuda12) {
    const targetCudaMajor = getSummaryRuntimeCudaMajor(targetRuntimeArtifact) || 13;
    return `This model uses the older CUDA 12 runtime. Run Repair to move it to CUDA ${targetCudaMajor}.`;
  }
  const targetDisplayName = formatSummaryRuntimeDisplayName(targetRuntimeArtifact);
  const targetDescription = targetDisplayName
    ? (/\bruntime$/i.test(targetDisplayName) ? `the shared ${targetDisplayName}` : `the shared ${targetDisplayName} runtime`)
    : 'the latest shared runtime';
  if (isLegacyMacMetal) {
    return `This model uses an older macOS Metal runtime. Run Repair to upgrade to ${targetDescription}.`;
  }
  return `This model uses an older runtime. Run Repair to upgrade to ${targetDescription}.`;
}

// The runtime folder and extract/ are real directories (not links), and extract/
// holds exactly one file named like the executable in any case: a regular file
// whose real path stays inside extract/. Returns that file's path, or null.
function findContainedSummaryRuntimeExecutable(runtimeDir, executableName, fsModule) {
  const readdirSync = bindFsMethod(fsModule, 'readdirSync');
  const lstatSync = bindFsMethod(fsModule, 'lstatSync');
  const realpathSync = bindFsMethod(fsModule, 'realpathSync');
  if (!readdirSync || !lstatSync || !realpathSync || !executableName) {
    return null;
  }
  try {
    const runtimeStats = lstatSync(runtimeDir);
    if (runtimeStats.isSymbolicLink?.() || !runtimeStats.isDirectory?.()) {
      return null;
    }
    const extractDir = path.join(runtimeDir, 'extract');
    const extractStats = lstatSync(extractDir);
    if (extractStats.isSymbolicLink?.() || !extractStats.isDirectory?.()) {
      return null;
    }
    const realExtract = path.resolve(realpathSync(extractDir));
    const found = [];
    const queue = [extractDir];
    while (queue.length) {
      const currentDir = queue.shift();
      for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
        const entryPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          queue.push(entryPath);
        } else if (String(entry.name).toLowerCase() === executableName.toLowerCase()) {
          found.push(entryPath);
        }
      }
    }
    if (found.length !== 1) {
      return null;
    }
    const stats = lstatSync(found[0]);
    if (stats.isSymbolicLink?.() || !stats.isFile?.()) {
      return null;
    }
    return isContainedRealPath(realExtract, path.resolve(realpathSync(found[0]))) ? found[0] : null;
  } catch (_error) {
    return null;
  }
}

// The build in a per-model folder is not recorded. A pinned legacy build is
// accepted only when its files match. Windows and macOS builds from before
// b13171 have no extracted-file pins, so the folder is taken as the oldest of
// them: it never gets launch flags a newer build would need.
async function evaluatePerModelLegacySummaryRuntime({
  userDataDir,
  platform,
  arch,
  modelId,
  runtimeDir,
  fsModule,
  catalog,
  verifyChecksum,
  verifyChecksumIfChanged,
}) {
  const candidates = getCompatibleLegacySummaryRuntimes(platform, arch, catalog, modelId);
  const pinned = candidates.filter((candidate) => getSummaryRuntimeRequiredFiles(candidate).length > 0);
  const unpinned = candidates.filter((candidate) => !pinned.includes(candidate));
  for (const legacyRuntime of [...pinned, ...unpinned.slice(-1)]) {
    const containedExecutable = findContainedSummaryRuntimeExecutable(runtimeDir, legacyRuntime.executableName, fsModule);
    if (!containedExecutable) {
      continue;
    }
    const legacyResult = await evaluateSummaryRuntimeCacheAtDir({
      userDataDir,
      platform,
      runtimeDir,
      runtimeArtifact: legacyRuntime,
      fsModule,
      verifyChecksum,
      verifyChecksumIfChanged,
    });
    // Every launcher must start the very file checked above.
    if (legacyResult.valid && legacyResult.executablePath
      && path.resolve(legacyResult.executablePath) === path.resolve(containedExecutable)) {
      return legacyResult;
    }
  }
  return null;
}

async function checkSummaryRuntimeCache({
  userDataDir,
  platform = process.platform,
  arch = process.arch,
  modelId,
  fsModule = fs,
  catalog = AI_MODEL_CATALOG,
  verifyChecksum = false,
  verifyChecksumIfChanged = false,
  runtimeDirOverride = null,
  distributionMode = null,
  resourcesPath = process.resourcesPath,
} = {}) {
  const sourceArtifact = getSummaryArtifactForPlatform(modelId, platform, arch, catalog);
  const runtimeArtifact = getSummaryRuntimeArtifactForPlatform(platform, arch, catalog, modelId);
  if (isStoreSummaryDistribution(distributionMode) && !runtimeDirOverride) {
    const bundled = evaluateBundledSummaryRuntimeCache({
      platform,
      runtimeArtifact,
      resourcesPath,
      fsModule,
    });
    return {
      supported: Boolean(sourceArtifact && runtimeArtifact),
      ...bundled,
    };
  }
  const artifact = sourceArtifact && { ...sourceArtifact, runtimeArtifactId: runtimeArtifact?.id, ...(runtimeDirOverride ? { runtimeDirOverride } : {}) };
  const runtimeDir = artifact ? getSummaryRuntimeDir(userDataDir, artifact, fsModule, catalog) : null;
  const primary = await evaluateSummaryRuntimeCacheAtDir({
    userDataDir,
    platform,
    runtimeDir,
    runtimeArtifact,
    fsModule,
    verifyChecksum,
    verifyChecksumIfChanged,
  });

  // A per-model folder from before shared runtimes is never the current runtime.
  // It runs as a legacy runtime that needs Repair, like a legacy shared folder.
  if (primary.installed && !primary.valid && !runtimeDirOverride && sourceArtifact && runtimeArtifact
    && runtimeDir === getLegacySummaryRuntimeDir(userDataDir, artifact)) {
    const legacyResult = await evaluatePerModelLegacySummaryRuntime({
      userDataDir,
      platform,
      arch,
      modelId,
      runtimeDir,
      fsModule,
      catalog,
      verifyChecksum,
      verifyChecksumIfChanged,
    });
    if (legacyResult) {
      const isLegacyCuda12 = (platform === 'win32' || platform === 'linux')
        && isLegacyCuda12SummaryRuntime(legacyResult.runtimeArtifact);
      return {
        supported: true,
        ...legacyResult,
        legacyPerModelRuntime: true,
        runtimeOutdated: true,
        ...(isLegacyCuda12 ? { legacyCudaMajor: 12 } : {}),
        repairMessage: buildLegacySummaryRuntimeRepairMessage({
          isLegacyCuda12,
          isLegacyMacMetal: platform === 'darwin',
          targetRuntimeArtifact: runtimeArtifact,
        }),
      };
    }
  }

  if (!primary.installed && !runtimeDirOverride && sourceArtifact) {
    const existsSync = bindFsMethod(fsModule, 'existsSync');
    const legacyCandidates = getCompatibleLegacySummaryRuntimes(platform, arch, catalog, modelId);
    for (const legacyRuntime of legacyCandidates) {
      const legacySharedDir = path.join(
        getAiAddonPaths(userDataDir).rootDir,
        'runtimes',
        'llama-cpp',
        safePathSegment(legacyRuntime.id),
      );
      if (!existsSync?.(legacySharedDir)) {
        continue;
      }
      const legacyResult = await evaluateSummaryRuntimeCacheAtDir({
        userDataDir,
        platform,
        runtimeDir: legacySharedDir,
        runtimeArtifact: legacyRuntime,
        fsModule,
        verifyChecksum,
        verifyChecksumIfChanged,
      });
      if (legacyResult.installed) {
        // Every earlier runtime stays installed and is flagged outdated so Repair
        // upgrades it to the pinned one. Jobs wait behind the Repair gate while
        // Repair is reachable. Only CUDA 12 builds set legacyCudaMajor:
        // a v0.5.0 install is already CUDA 13 and needs an ordinary Repair.
        const isLegacyCuda12 = (platform === 'win32' || platform === 'linux')
          && isLegacyCuda12SummaryRuntime(legacyRuntime);
        const isLegacyMacMetal = platform === 'darwin';
        const runtimeOutdated = isLegacyCuda12
          || Boolean(runtimeArtifact?.id && legacyRuntime.id !== runtimeArtifact.id);
        return {
          supported: Boolean(sourceArtifact && legacyRuntime),
          ...legacyResult,
          legacyRuntimeFallback: true,
          ...(runtimeOutdated ? {
            runtimeOutdated: true,
            ...(isLegacyCuda12 ? { legacyCudaMajor: 12 } : {}),
            repairMessage: buildLegacySummaryRuntimeRepairMessage({
              isLegacyCuda12,
              isLegacyMacMetal,
              targetRuntimeArtifact: runtimeArtifact,
            }),
          } : {}),
        };
      }
    }
  }

  return {
    supported: Boolean(artifact && runtimeArtifact),
    ...primary,
  };
}

module.exports = {
  validateSummaryRuntimeArtifact,
  getSummaryRuntimeRequiredFiles,
  collectUnexpectedSummaryRuntimeLoaderFiles,
  inspectBundledSummaryRuntimeTree,
  checkSummaryRuntimeCache,
};
