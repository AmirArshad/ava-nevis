const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const https = require('https');
const { pipeline } = require('stream/promises');
const { execFileSync, execSync, spawnSync } = require('child_process');
const AdmZip = require('adm-zip');
const { stageParakeetBaseRuntime } = require('./parakeet-base-runtime');
const { BUILD_DOWNLOADS, getBuildDownload, hashString, verifyFileChecksum } = require('./download-manifest');

const PYTHON_VERSION = '3.14.11';

const BUILD_DIR = path.join(__dirname, 'resources');
const PYTHON_DIR = path.join(BUILD_DIR, 'python');
const FFMPEG_DIR = path.join(BUILD_DIR, 'ffmpeg');
const LEGAL_DIR = path.join(BUILD_DIR, 'legal');
const BIN_DIR = path.join(BUILD_DIR, 'bin');
const REPO_ROOT = path.join(__dirname, '..');
const RESOURCE_MANIFEST_PATH = path.join(BUILD_DIR, 'resource-manifest.json');
const RESOURCE_MANIFEST_VERSION = 13;
const REQUIREMENTS_MACOS_BUILD = path.join(__dirname, '..', 'requirements-macos-build.txt');
const REQUIREMENTS_WINDOWS_BUILD = path.join(__dirname, '..', 'requirements-windows-build.txt');
const REQUIREMENTS_LINUX_BUILD = path.join(__dirname, '..', 'requirements-linux-build.txt');
const MACOS_PYTHON_WHEEL_PLATFORM = 'macosx_14_0_arm64';
// Swift AudioCaptureHelper paths
const SWIFT_HELPER_DIR = path.join(__dirname, '..', 'swift', 'AudioCaptureHelper');
const SWIFT_HELPER_BINARY = 'audiocapture-helper';

const {
  MACHO_CPU_TYPE_ARM64,
  WINDOWS_PE_MACHINE_AMD64,
  assertSpeakrsCliArchitecture: assertSpeakrsCliArchitectureHeaders,
  inspectSpeakrsCliFile,
  inspectSpeakrsValidateWavFile,
  isLinuxX64ElfExecutableFileOutput,
  readElfMachine,
  readMachOCpuType,
  readWindowsPeMachine,
  SPEAKRS_PACKAGED_INTEGRITY_MANIFEST_NAME,
  SPEAKRS_VALIDATE_WAV_NAME,
} = require('../src/ai-addon/speakrs-cli-integrity');
const { trimLinuxPackagedPython } = require('./linux-python-trim');
const { trimMacOSPackagedPython } = require('./macos-python-trim');
const { trimWindowsPackagedPython } = require('./windows-python-trim');
const { compileLinuxPackagedPythonBytecode } = require('./linux-python-bytecode');
const LINUX_PYTHON_TRIM_SOURCE = path.join(__dirname, 'linux-python-trim.js');
const MACOS_PYTHON_TRIM_SOURCE = path.join(__dirname, 'macos-python-trim.js');
const WINDOWS_PYTHON_TRIM_SOURCES = Object.freeze([
  path.join(__dirname, 'windows-trim-engine.js'),
  path.join(__dirname, 'windows-python-trim.js'),
]);

const SPEAKRS_CLI_DIR = path.join(REPO_ROOT, 'native', 'speakrs-cli');
const SPEAKRS_VALIDATE_WAV_SOURCE = path.join(REPO_ROOT, 'tests', 'fixtures', SPEAKRS_VALIDATE_WAV_NAME);
const SPEAKRS_MACOS_DEPLOYMENT_TARGET = '15.0';

const IS_MAC = process.platform === 'darwin';
const IS_WINDOWS = process.platform === 'win32';
const IS_LINUX = process.platform === 'linux';

function readTextOrEmpty(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
}

function listFilesRecursively(dirPath) {
  if (!fs.existsSync(dirPath)) {
    return [];
  }

  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const results = [];

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursively(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }

  return results.sort();
}

function hashFileContent(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function buildDirectoryManifest(dirPath, rootPath) {
  const files = listFilesRecursively(dirPath);
  return files.map((filePath) => ({
    path: path.relative(rootPath, filePath).replace(/\\/g, '/'),
    sha256: hashFileContent(filePath),
  }));
}

function ensureBuildDirectory() {
  if (!fs.existsSync(BUILD_DIR)) {
    fs.mkdirSync(BUILD_DIR, { recursive: true });
    console.log('Created build/resources/ directory\n');
  }
}

function copyFileIfExists(sourcePath, destPath) {
  if (!fs.existsSync(sourcePath)) {
    return false;
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(sourcePath, destPath);
  return true;
}

function copyWindowsFfmpegUpstreamLicense(ffmpegExtractRoot) {
  const licenseCandidates = ['LICENSE', 'COPYING.GPLv3', 'COPYING', 'license.txt'];

  for (const name of licenseCandidates) {
    const sourcePath = path.join(ffmpegExtractRoot, name);
    if (copyFileIfExists(sourcePath, path.join(LEGAL_DIR, `ffmpeg-upstream-${name}`))) {
      return name;
    }
  }

  return null;
}

function copyDirectoryContents(sourceDir, destinationDir) {
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    const sourcePath = path.join(sourceDir, entry.name);
    const destinationPath = path.join(destinationDir, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(destinationPath, { recursive: true });
      copyDirectoryContents(sourcePath, destinationPath);
    } else if (entry.isFile()) {
      copyFileIfExists(sourcePath, destinationPath);
    }
  }
}

function stageLegalBundle(targetDir = LEGAL_DIR) {
  fs.mkdirSync(targetDir, { recursive: true });

  copyFileIfExists(path.join(REPO_ROOT, 'THIRD_PARTY_NOTICES.md'), path.join(targetDir, 'THIRD_PARTY_NOTICES.md'));
  copyFileIfExists(path.join(REPO_ROOT, 'LICENSE.txt'), path.join(targetDir, 'LICENSE.txt'));

  const repoLegalDir = path.join(REPO_ROOT, 'legal');
  if (fs.existsSync(repoLegalDir)) {
    copyDirectoryContents(repoLegalDir, targetDir);
  }

  writeFfmpegComplianceManifest(targetDir);
}

function writeFfmpegComplianceManifest(targetDir = LEGAL_DIR) {
  const templatePath = path.join(REPO_ROOT, 'legal', 'FFMPEG-COMPLIANCE.json');
  const ffmpegSource = getBuildDownload('ffmpegSource');
  let template = {};

  if (fs.existsSync(templatePath)) {
    try {
      template = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
    } catch (error) {
      console.log(`Warning: Could not parse ${templatePath}: ${error.message}`);
    }
  }

  const templateProvenance = template.binaryProvenance || {};
  const compliance = {
    ffmpegVersion: template.ffmpegVersion || '8.1.2',
    license: template.license || 'GPL-3.0-or-later',
    binaryProvenance: {
      win32: {
        ...(templateProvenance.win32 || {}),
        label: BUILD_DOWNLOADS.ffmpegWin.label,
        downloadUrl: BUILD_DOWNLOADS.ffmpegWin.url,
        buildPage: 'https://www.gyan.dev/ffmpeg/builds/',
        sha256: BUILD_DOWNLOADS.ffmpegWin.sha256,
      },
      darwin: {
        ...(templateProvenance.darwin || {}),
        label: BUILD_DOWNLOADS.ffmpegMac.label,
        downloadUrl: BUILD_DOWNLOADS.ffmpegMac.url,
        sha256: BUILD_DOWNLOADS.ffmpegMac.sha256,
        requiredArch: BUILD_DOWNLOADS.ffmpegMac.requiredArch || 'arm64',
      },
      linux: {
        ...(templateProvenance.linux || {}),
        label: BUILD_DOWNLOADS.ffmpegLinux.label,
        downloadUrl: BUILD_DOWNLOADS.ffmpegLinux.url,
        sha256: BUILD_DOWNLOADS.ffmpegLinux.sha256,
        requiredArch: BUILD_DOWNLOADS.ffmpegLinux.requiredArch || 'x64',
      },
    },
    correspondingSource: {
      ...(template.correspondingSource || {}),
      label: ffmpegSource.label,
      downloadUrl: ffmpegSource.url,
      archiveFileName: ffmpegSource.archiveFileName,
      sha256: ffmpegSource.sha256,
    },
    usageInAvaNevis: template.usageInAvaNevis
      || 'ffmpeg is invoked as a separate subprocess for Opus compression after recording.',
    releaseDistribution: template.releaseDistribution,
  };

  fs.writeFileSync(
    path.join(targetDir, 'FFMPEG-COMPLIANCE.json'),
    `${JSON.stringify(compliance, null, 2)}\n`,
    'utf8'
  );
}

function writeFfmpegBinaryInfo(targetDir = LEGAL_DIR) {
  const ffmpegExe = IS_WINDOWS ? 'ffmpeg.exe' : 'ffmpeg';
  const ffmpegPath = path.join(FFMPEG_DIR, ffmpegExe);

  if (!fs.existsSync(ffmpegPath)) {
    return;
  }

  try {
    const output = execFileSync(ffmpegPath, ['-version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    fs.writeFileSync(path.join(targetDir, 'FFMPEG-BINARY-INFO.txt'), output, 'utf8');
  } catch (error) {
    console.log(`Warning: Could not capture ffmpeg -version: ${error.message}`);
  }
}

async function stageFfmpegSourceArchive(targetDir = LEGAL_DIR) {
  const download = getBuildDownload('ffmpegSource');
  const destPath = path.join(targetDir, download.archiveFileName || 'ffmpeg-8.1.2.tar.xz');

  if (!fs.existsSync(destPath)) {
    console.log(`Downloading ${download.label} for legal compliance...`);
    await downloadFile(download, destPath);
  }

  await verifyFileChecksum(destPath, download);
  console.log(`✓ FFmpeg source archive verified (${path.basename(destPath)})\n`);
  return destPath;
}

function ensureWindowsEmbeddedPythonPathConfig(pthFile = path.join(PYTHON_DIR, 'python314._pth')) {
  const dirPath = path.dirname(pthFile);
  fs.mkdirSync(dirPath, { recursive: true });
  const pthContent = fs.existsSync(pthFile) ? fs.readFileSync(pthFile, 'utf8') : '';
  const lines = pthContent.split(/\r?\n/);
  const cleanedLines = lines.filter((line) => line.trim() !== '');
  const hasZipEntry = cleanedLines.some((line) => line.trim().toLowerCase() === 'python314.zip');
  const isLegacyEmbed = hasZipEntry
    || (!fs.existsSync(path.join(dirPath, 'Lib')) && fs.existsSync(path.join(dirPath, 'python314.zip')));

  const normalizedLines = [];
  const seen = new Set();

  for (const line of cleanedLines) {
    const trimmed = line.trim();

    if (trimmed === '#import site' || trimmed === 'import site') {
      continue;
    }
    if (!isLegacyEmbed && trimmed.toLowerCase() === 'python314.zip') {
      continue;
    }

    if (!seen.has(trimmed)) {
      normalizedLines.push(trimmed);
      seen.add(trimmed);
    }
  }

  const requiredPaths = isLegacyEmbed
    ? ['../backend', './Lib/site-packages']
    : ['../backend', './Lib/site-packages', './Lib', './DLLs', '.'];
  for (const requiredPath of requiredPaths.reverse()) {
    if (!seen.has(requiredPath)) {
      normalizedLines.unshift(requiredPath);
      seen.add(requiredPath);
    }
  }

  normalizedLines.push('import site');

  const updatedContent = `${normalizedLines.join('\n')}\n`;
  if (updatedContent !== pthContent) {
    fs.writeFileSync(pthFile, updatedContent);
    console.log('  → Windows Python path configuration updated');
  } else {
    console.log('  → Windows Python path configuration already current');
  }
}

function buildResourceManifest() {
  return {
    version: RESOURCE_MANIFEST_VERSION,
    platform: process.platform,
    downloads: BUILD_DOWNLOADS,
    inputs: {
      pythonArchiveExtractor: hashString(readTextOrEmpty(path.join(__dirname, 'extract-python-archive.py'))),
      requirementsMacos: hashString(readTextOrEmpty(path.join(__dirname, '..', 'requirements-macos.txt'))),
      requirementsWindows: hashString(readTextOrEmpty(path.join(__dirname, '..', 'requirements-windows.txt'))),
      requirementsLinux: hashString(readTextOrEmpty(path.join(__dirname, '..', 'requirements-linux.txt'))),
      requirementsMacosBuild: hashString(readTextOrEmpty(REQUIREMENTS_MACOS_BUILD)),
      requirementsWindowsBuild: hashString(readTextOrEmpty(REQUIREMENTS_WINDOWS_BUILD)),
      requirementsLinuxBuild: hashString(readTextOrEmpty(REQUIREMENTS_LINUX_BUILD)),
      swiftPackage: hashString(readTextOrEmpty(path.join(__dirname, '..', 'swift', 'AudioCaptureHelper', 'Package.swift'))),
      swiftInfoPlist: hashString(readTextOrEmpty(path.join(__dirname, '..', 'swift', 'AudioCaptureHelper', 'Info.plist'))),
      swiftSources: buildDirectoryManifest(
        path.join(__dirname, '..', 'swift', 'AudioCaptureHelper', 'Sources'),
        path.join(__dirname, '..', 'swift', 'AudioCaptureHelper')
      ),
      inheritEntitlements: hashString(readTextOrEmpty(path.join(__dirname, 'entitlements.mac.inherit.plist'))),
      speakrsCargoToml: hashString(readTextOrEmpty(path.join(SPEAKRS_CLI_DIR, 'Cargo.toml'))),
      speakrsCargoLock: hashString(readTextOrEmpty(path.join(SPEAKRS_CLI_DIR, 'Cargo.lock'))),
      speakrsToolchain: hashString(readTextOrEmpty(path.join(SPEAKRS_CLI_DIR, 'rust-toolchain.toml'))),
      speakrsSources: buildDirectoryManifest(
        path.join(SPEAKRS_CLI_DIR, 'src'),
        SPEAKRS_CLI_DIR
      ),
      speakrsMacOSDeploymentTarget: IS_MAC ? SPEAKRS_MACOS_DEPLOYMENT_TARGET : null,
      speakrsCargoConfig: hashString(readTextOrEmpty(path.join(SPEAKRS_CLI_DIR, '.cargo', 'config.toml'))),
      speakrsCargoTarget: getSpeakrsResourceManifestTarget(),
      speakrsValidateWav: fs.existsSync(SPEAKRS_VALIDATE_WAV_SOURCE)
        ? hashFileContent(SPEAKRS_VALIDATE_WAV_SOURCE)
        : '',
      // Linux-only so other platforms keep their prepared resources; a trim
      // policy change re-stages Python so relaxed prunes come back. The bytecode
      // policy (linux-python-bytecode.js) is not an input: it reconciles on every run.
      ...(process.platform === 'linux'
        ? { linuxPythonTrim: hashString(readTextOrEmpty(LINUX_PYTHON_TRIM_SOURCE)) }
        : {}),
      ...(process.platform === 'darwin'
        ? { macosPythonTrim: hashString(readTextOrEmpty(MACOS_PYTHON_TRIM_SOURCE)) }
        : {}),
      // Windows-only for the same reason (L-3). The Store Parakeet trim policy is
      // applied at MSIX staging time and is not a prepared-resource input.
      ...(process.platform === 'win32'
        ? { windowsPythonTrim: hashString(WINDOWS_PYTHON_TRIM_SOURCES.map(readTextOrEmpty).join('\n')) }
        : {}),
    },
  };
}

function installPinnedPipWheel(pythonExe, pipWheelPath, pipTargetDir) {
  // Standalone Python already includes pip. Replace it too: its vendored
  // certificate bundle is independent of the application's certifi package.
  fs.mkdirSync(pipTargetDir, { recursive: true });
  for (const name of fs.readdirSync(pipTargetDir)) {
    if (name === 'pip' || /^pip-[^/]+\.dist-info$/.test(name)) {
      fs.rmSync(path.join(pipTargetDir, name), { recursive: true, force: true });
    }
  }
  execFileSync(pythonExe, ['-m', 'zipfile', '-e', pipWheelPath, pipTargetDir], { stdio: 'inherit' });
}

function ensurePipInstalled(pythonExe, pipTargetDir) {
  console.log('  Installing pinned pip wheel (including its certificate bundle)...');

  const pipWheelPath = path.join(BUILD_DIR, path.basename(getBuildDownload('pipWheel').url));

  return downloadFile(getBuildDownload('pipWheel'), pipWheelPath)
    .then(() => {
      installPinnedPipWheel(pythonExe, pipWheelPath, pipTargetDir);

      if (IS_WINDOWS) {
        ensureWindowsEmbeddedPythonPathConfig();
      }

      execSync(`"${pythonExe}" -m pip --version`, { stdio: 'inherit' });
    })
    .finally(() => {
      if (fs.existsSync(pipWheelPath)) {
        fs.unlinkSync(pipWheelPath);
      }
    });
}

function loadResourceManifest() {
  if (!fs.existsSync(RESOURCE_MANIFEST_PATH)) {
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(RESOURCE_MANIFEST_PATH, 'utf8'));
  } catch (error) {
    console.log(`Warning: Could not parse resource manifest: ${error.message}`);
    return null;
  }
}

function manifestsMatch(currentManifest, existingManifest) {
  return JSON.stringify(currentManifest) === JSON.stringify(existingManifest);
}

function getStaleResourceDirectories() {
  return [PYTHON_DIR, FFMPEG_DIR, BIN_DIR];
}

const PYTHON_DOWNLOAD_KEYS = new Set(['pythonWin', 'pythonMac', 'pythonLinux', 'pipWheel']);
const FFMPEG_DOWNLOAD_KEYS = new Set(['ffmpegWin', 'ffmpegMac', 'ffmpegLinux']);
const LEGAL_ONLY_DOWNLOAD_KEYS = new Set(['ffmpegSource']);
const PYTHON_INPUT_KEYS = new Set([
  'pythonArchiveExtractor',
  'requirementsMacos',
  'requirementsWindows',
  'requirementsLinux',
  'requirementsMacosBuild',
  'requirementsWindowsBuild',
  'requirementsLinuxBuild',
  'linuxPythonTrim',
  'macosPythonTrim',
  'windowsPythonTrim',
]);
const BIN_INPUT_KEYS = new Set([
  'swiftPackage',
  'swiftInfoPlist',
  'swiftSources',
  'inheritEntitlements',
  'speakrsCargoToml',
  'speakrsCargoLock',
  'speakrsToolchain',
  'speakrsSources',
  'speakrsMacOSDeploymentTarget',
  'speakrsCargoConfig',
  'speakrsCargoTarget',
  'speakrsValidateWav',
]);

const MANIFEST_TOP_LEVEL_KEYS = new Set(['version', 'platform', 'downloads', 'inputs']);

function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function getChangedResourceDirectories(currentManifest, existingManifest) {
  const allDirs = getStaleResourceDirectories();
  if (
    !isPlainRecord(currentManifest)
    || !isPlainRecord(existingManifest)
    || existingManifest.version !== currentManifest.version
    || existingManifest.platform !== currentManifest.platform
    || !isPlainRecord(currentManifest.downloads)
    || !isPlainRecord(existingManifest.downloads)
    || !isPlainRecord(currentManifest.inputs)
    || !isPlainRecord(existingManifest.inputs)
  ) {
    return allDirs;
  }

  for (const key of new Set([...Object.keys(currentManifest), ...Object.keys(existingManifest)])) {
    if (!MANIFEST_TOP_LEVEL_KEYS.has(key)) {
      return allDirs;
    }
  }

  const stale = new Set();

  const downloadKeys = new Set([
    ...Object.keys(currentManifest.downloads || {}),
    ...Object.keys(existingManifest.downloads || {}),
  ]);
  for (const key of downloadKeys) {
    if (JSON.stringify(currentManifest.downloads[key]) === JSON.stringify(existingManifest.downloads[key])) {
      continue;
    }
    if (key === 'vcRuntimeWin') {
      if (currentManifest.platform === 'win32') stale.add(PYTHON_DIR);
    } else if (PYTHON_DOWNLOAD_KEYS.has(key)) {
      stale.add(PYTHON_DIR);
    } else if (FFMPEG_DOWNLOAD_KEYS.has(key)) {
      stale.add(FFMPEG_DIR);
    } else if (!LEGAL_ONLY_DOWNLOAD_KEYS.has(key)) {
      return allDirs;
    }
  }

  const inputKeys = new Set([
    ...Object.keys(currentManifest.inputs || {}),
    ...Object.keys(existingManifest.inputs || {}),
  ]);
  for (const key of inputKeys) {
    if (JSON.stringify(currentManifest.inputs[key]) === JSON.stringify(existingManifest.inputs[key])) {
      continue;
    }
    if (PYTHON_INPUT_KEYS.has(key)) {
      stale.add(PYTHON_DIR);
    } else if (BIN_INPUT_KEYS.has(key)) {
      stale.add(BIN_DIR);
    } else {
      return allDirs;
    }
  }

  return allDirs.filter((dir) => stale.has(dir));
}

function invalidateStaleResources(staleDirs = getStaleResourceDirectories()) {
  for (const dir of staleDirs) {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
      console.log(`Removed stale resource directory: ${path.relative(BUILD_DIR, dir)}`);
    }
  }
}

function assertNoWindowsOnlyStaleHelper() {
  if (!IS_WINDOWS) {
    return;
  }

  const helperPath = path.join(BIN_DIR, SWIFT_HELPER_BINARY);
  if (fs.existsSync(helperPath)) {
    throw new Error('Windows resources contain stale macOS audiocapture-helper; rerun prepare-build after cleanup.');
  }
}

function ensureWindowsEmptyBinDirectory() {
  if (IS_WINDOWS && !fs.existsSync(BIN_DIR)) {
    fs.mkdirSync(BIN_DIR, { recursive: true });
  }
}

function ensureLinuxEmptyBinDirectory() {
  // extraResources copies build/resources/bin on every platform. Linux now
  // stages speakrs-cli into this directory; keep the mkdir as a safety net
  // so packaging does not fail closed on a missing from-path.
  if (IS_LINUX && !fs.existsSync(BIN_DIR)) {
    fs.mkdirSync(BIN_DIR, { recursive: true });
  }
}

function buildMacOSHelperVerificationCommands(helperPath) {
  return [
    { command: 'codesign', args: ['--verify', '--strict', '--verbose=2', helperPath] },
    { command: 'codesign', args: ['-d', '--entitlements', ':-', helperPath] },
  ];
}

function normalizePythonPackageName(name) {
  return String(name || '').trim().toLowerCase().replace(/[-_.]+/g, '-');
}

function buildMacOSPythonWheelhouseCommands(requirementsPath, wheelhousePath, { noDeps = true } = {}) {
  const depFlags = noDeps ? ['--no-deps'] : [];
  return {
    download: [
      '-m', 'pip', 'download', '--only-binary=:all:',
      ...depFlags,
      '--platform', MACOS_PYTHON_WHEEL_PLATFORM,
      '--implementation', 'cp',
      '--python-version', '3.14',
      '--abi', 'cp314',
      '--dest', wheelhousePath,
      '-r', requirementsPath,
    ],
    install: [
      '-m', 'pip', 'install', '--only-binary=:all:',
      ...depFlags,
      '--no-index', '--find-links', wheelhousePath,
      '-r', requirementsPath,
    ],
  };
}

function buildWindowsPythonInstallArgs(requirementsPath) {
  return ['-I', '-m', 'pip', '--isolated', 'install', '--only-binary=:all:', '-r', requirementsPath, '--no-warn-script-location'];
}

function macOSHelperEntitlementsIncludeInherit(entitlementsOutput) {
  return /<key>\s*com\.apple\.security\.inherit\s*<\/key>\s*<true\s*\/>/m.test(String(entitlementsOutput || ''));
}

function verifyMacOSHelperSignature(helperPath = path.join(BIN_DIR, SWIFT_HELPER_BINARY)) {
  if (!IS_MAC) {
    return;
  }

  if (!fs.existsSync(helperPath)) {
    throw new Error(`macOS audiocapture-helper missing at ${helperPath}`);
  }

  const [verifyCommand, entitlementsCommand] = buildMacOSHelperVerificationCommands(helperPath);
  execFileSync(verifyCommand.command, verifyCommand.args, { stdio: 'inherit' });

  const entitlementsOutput = execFileSync(entitlementsCommand.command, entitlementsCommand.args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (!macOSHelperEntitlementsIncludeInherit(entitlementsOutput)) {
    throw new Error('macOS audiocapture-helper is missing com.apple.security.inherit entitlement.');
  }
}

function assertMacOSFfmpegBinaryArchitecture(ffmpegPath) {
  const requiredArch = getBuildDownload('ffmpegMac').requiredArch || 'arm64';
  const fileOutput = execSync(`file "${ffmpegPath}"`, { encoding: 'utf8' });
  if (!fileOutput.includes(requiredArch)) {
    throw new Error(
      `Bundled macOS ffmpeg is not ${requiredArch}: ${fileOutput.trim()}`
    );
  }
}

function assertMacOSPythonRuntimeImports(pythonExe, { execFileSyncFn = execFileSync } = {}) {
  // The main runtime serves capture, history and Summaries downloads. Parakeet
  // MLX runs from its own bundled runtime, and Whisper left with H-3.
  const importCheck = [
    'import numpy, soxr, sounddevice, huggingface_hub',
    'import transcription.captions',
    'import importlib.util as u',
    "assert all(u.find_spec(n) is None for n in ('mlx_whisper', 'torch', 'faster_whisper', 'ctranslate2')), 'retired Whisper packages are bundled'",
  ].join('; ');

  // Do not pass -I: isolated mode implies -E, which ignores PYTHONPATH and
  // prevents importing backend/transcription.captions. Use -s (no user site),
  // -P (no cwd on sys.path), and -B (no bytecode) with a clean allowlisted env.
  execFileSyncFn(pythonExe, ['-s', '-P', '-B', '-c', importCheck], {
    stdio: 'inherit',
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin',
      AVANEVIS_PACKAGED: '1',
      PYTHONNOUSERSITE: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONPATH: path.join(REPO_ROOT, 'backend'),
    },
  });
}

function prunePackagedPip(pythonDir = PYTHON_DIR, { platform = process.platform, fsModule = fs } = {}) {
  const isWin = platform === 'win32';
  const sitePackagesDir = isWin
    ? path.join(pythonDir, 'Lib', 'site-packages')
    : path.join(pythonDir, 'lib', 'python3.14', 'site-packages');
  const ensurepipDir = isWin
    ? path.join(pythonDir, 'Lib', 'ensurepip')
    : path.join(pythonDir, 'lib', 'python3.14', 'ensurepip');
  const scriptsDir = isWin
    ? path.join(pythonDir, 'Scripts')
    : path.join(pythonDir, 'bin');

  const removed = [];
  if (fsModule.existsSync(ensurepipDir)) {
    fsModule.rmSync(ensurepipDir, { recursive: true, force: true });
    removed.push(ensurepipDir);
  }
  if (fsModule.existsSync(sitePackagesDir)) {
    for (const entry of fsModule.readdirSync(sitePackagesDir)) {
      if (entry === 'pip' || /^pip-[^/\\]+\.(?:dist|egg)-info$/.test(entry) || /^pip(?:-[^/\\]+)?\.pth$/i.test(entry)) {
        const target = path.join(sitePackagesDir, entry);
        fsModule.rmSync(target, { recursive: true, force: true });
        removed.push(target);
      }
    }
  }
  if (fsModule.existsSync(scriptsDir)) {
    for (const entry of fsModule.readdirSync(scriptsDir)) {
      if (/^pip(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(entry)) {
        const target = path.join(scriptsDir, entry);
        fsModule.rmSync(target, { recursive: true, force: true });
        removed.push(target);
      }
    }
  }
  return removed;
}

function applyLinuxPythonTrims(pythonDir = PYTHON_DIR) {
  console.log('Trimming Linux packaged Python (debug info, tests, build/GUI dead weight)...');
  const { strip, prune } = trimLinuxPackagedPython(pythonDir);
  for (const result of strip) {
    console.log(result.stripped
      ? `  → strip --strip-debug ${result.path}: ${result.beforeBytes} → ${result.afterBytes} bytes`
      : `  → ${result.path} already carries no debug sections (${result.afterBytes} bytes)`);
  }
  for (const category of prune) {
    if (category.removed.length > 0) {
      console.log(`  → Removed ${category.label}: ${category.removed.length} paths, ${category.bytes} bytes`);
    }
  }
  console.log('✓ Linux packaged Python trims applied\n');
}

// Python already supplies the two vcruntime DLLs. ONNX Runtime also
// imports the C++ standard library, including in the isolated GPU copy.
async function stageWindowsCppRuntime() {
  const archive = path.join(BUILD_DIR, 'vc-runtime.vsix');
  await downloadFile(getBuildDownload('vcRuntimeWin'), archive);
  try {
    const zip = new AdmZip(archive);
    const root = 'Contents/VC/Redist/MSVC/14.44.35112/x64/Microsoft.VC143.';
    for (const [component, name] of [
      ['CRT', 'msvcp140.dll'],
      ['CRT', 'msvcp140_1.dll'],
      ['OpenMP', 'vcomp140.dll'],
    ]) {
      const bytes = zip.readFile(root + component + '/' + name);
      if (!bytes?.length) throw new Error(`Missing x64 CRT entry: ${name}`);
      fs.writeFileSync(path.join(PYTHON_DIR, name), bytes);
    }
  } finally {
    fs.unlinkSync(archive);
  }
}

function applyWindowsPythonTrims(pythonDir = PYTHON_DIR) {
  console.log('Trimming Windows packaged Python (PDB symbols, tests, build/GUI dead weight)...');
  for (const category of trimWindowsPackagedPython(pythonDir)) {
    if (category.removed.length > 0) {
      console.log(`  → Removed ${category.label}: ${category.removed.length} paths, ${category.bytes} bytes`);
    }
  }
  console.log('✓ Windows packaged Python trims applied\n');
}

function applyMacOSPythonTrims(pythonDir = PYTHON_DIR) {
  console.log('Trimming macOS packaged Python (Tcl/Tk)...');
  for (const category of trimMacOSPackagedPython(pythonDir)) {
    if (category.removed.length > 0) {
      console.log(`  → Removed ${category.label}: ${category.removed.length} paths, ${category.bytes} bytes`);
    }
  }
  console.log('✓ macOS packaged Python trims applied\n');
}

function applyLinuxPythonBytecode(pythonDir = PYTHON_DIR, options = {}) {
  console.log('Compiling Linux packaged Python bytecode (unchecked-hash, optimization 0)...');
  const summary = compileLinuxPackagedPythonBytecode(pythonDir, options);
  console.log(`  → ${summary.compiled}/${summary.sources} sources compiled, ${summary.pycBytes} bytecode bytes`);
  console.log(`  → ${summary.written} written, ${summary.unchanged} unchanged, ${summary.removed} stale __pycache__ entries removed`);
  for (const failure of summary.allowed) {
    console.log(`  → Allowlisted compile failure (no .pyc): ${failure.path} (${failure.error})`);
  }
  for (const rel of summary.unusedAllowlist) {
    console.log(`  → Allowlist entry no longer fails to compile; consider removing it: ${rel}`);
  }
  console.log('✓ Linux packaged Python bytecode reconciled\n');
  return summary;
}

function applyMacOSPythonBytecode(pythonDir = PYTHON_DIR, options = {}) {
  console.log('Compiling macOS packaged Python bytecode (unchecked-hash, optimization 0)...');
  const summary = compileLinuxPackagedPythonBytecode(pythonDir, {
    platformLabel: 'macOS',
    ...options,
  });
  console.log(`  → ${summary.compiled}/${summary.sources} sources compiled, ${summary.pycBytes} bytecode bytes`);
  console.log(`  → ${summary.written} written, ${summary.unchanged} unchanged, ${summary.removed} stale __pycache__ entries removed`);
  for (const failure of summary.allowed) {
    console.log(`  → Allowlisted compile failure (no .pyc): ${failure.path} (${failure.error})`);
  }
  for (const rel of summary.unusedAllowlist) {
    console.log(`  → Allowlist entry no longer fails to compile; consider removing it: ${rel}`);
  }
  console.log('✓ macOS packaged Python bytecode reconciled\n');
  return summary;
}

function ensureFreshResourceManifest() {
  const currentManifest = buildResourceManifest();
  const existingManifest = loadResourceManifest();

  if (existingManifest && manifestsMatch(currentManifest, existingManifest)) {
    console.log('✓ Resource manifest matches current runtime inputs\n');
    return currentManifest;
  }

  if (existingManifest) {
    console.log('Runtime inputs changed; invalidating stale build/resources artifacts...');
  } else {
    console.log('No resource manifest found; preparing fresh build/resources artifacts...');
  }

  invalidateStaleResources(getChangedResourceDirectories(currentManifest, existingManifest));
  return currentManifest;
}

function writeResourceManifest(manifest) {
  fs.writeFileSync(RESOURCE_MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
}

function getBuildDownloadCachePath(download) {
  const cacheDir = process.env.AVANEVIS_DOWNLOAD_CACHE_DIR;
  if (!cacheDir || !/^[a-f0-9]{64}$/i.test(download.sha256)) {
    return null;
  }

  const archivePath = download.archiveFileName || new URL(download.url).pathname;
  const basename = path.posix.basename(archivePath.replaceAll('\\', '/'))
    .replace(/[^a-zA-Z0-9._+-]/g, '_')
    .replace(/\.+$/, '') || 'archive';
  return path.join(cacheDir, `${download.sha256.toLowerCase()}-${basename}`);
}

async function publishVerifiedDownloadCopy(download, destination, copyTo) {
  const stagingDir = await fs.promises.mkdtemp(path.join(path.dirname(destination), '.avanevis-download-'));
  const staged = path.join(stagingDir, 'archive');
  try {
    await copyTo(staged);
    // Verify the private snapshot that will be renamed, even if the source changed during copying.
    await verifyFileChecksum(staged, download);
    await fs.promises.rename(staged, destination);
  } finally {
    await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function restoreCachedDownload(download, cachePath, destination) {
  let entry;
  try {
    entry = await fs.promises.lstat(cachePath, { bigint: true });
    if (!entry.isFile()) {
      throw new Error('Cache entry is not a regular file');
    }

    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const input = await fs.promises.open(cachePath, O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
    try {
      const opened = await input.stat({ bigint: true });
      // Windows can report a device ID only for the open handle.
      if (!opened.isFile() || opened.ino !== entry.ino || (entry.dev !== 0n && opened.dev !== entry.dev)) {
        throw new Error('Cache entry changed before it could be opened');
      }
      await publishVerifiedDownloadCopy(download, destination, (staged) =>
        pipeline(input.createReadStream({ autoClose: false }), fs.createWriteStream(staged, { flags: 'wx' })));
    } finally {
      await input.close();
    }

    console.log(`Using verified cached download: ${download.label}`);
    return true;
  } catch (error) {
    if (entry) {
      await fs.promises.unlink(cachePath).catch(() => {});
    }
    if (error.code !== 'ENOENT') {
      console.warn(`Ignoring build download cache entry for ${download.label}: ${error.message}`);
    }
    return false;
  }
}

async function downloadFile(download, destination) {
  const cachePath = getBuildDownloadCachePath(download);
  if (cachePath && await restoreCachedDownload(download, cachePath, destination)) {
    return;
  }

  await downloadFileFromHttps(download, destination);

  if (cachePath) {
    try {
      await fs.promises.mkdir(path.dirname(cachePath), { recursive: true });
      await publishVerifiedDownloadCopy(download, cachePath, (staged) =>
        fs.promises.copyFile(destination, staged, fs.constants.COPYFILE_EXCL));
    } catch (error) {
      console.warn(`Could not cache verified download for ${download.label}: ${error.message}`);
    }
  }
}

async function downloadFileFromHttps(download, destination, redirectDepth = 0) {
  const maxRedirects = 5;
  const connectTimeoutMs = 30000;
  const idleTimeoutMs = 60000;

  return new Promise((resolve, reject) => {
    console.log(`Downloading: ${download.url}`);
    const file = fs.createWriteStream(destination);
    let settled = false;
    let clearIdleTimer = () => {};

    const fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearIdleTimer();
      file.close(() => {
        if (fs.existsSync(destination)) {
          try {
            fs.unlinkSync(destination);
          } catch (_unlinkError) {
            // Best-effort cleanup.
          }
        }
        reject(error);
      });
    };

    const req = https.get(download.url, { timeout: connectTimeoutMs }, (response) => {
      // Handle redirects (301, 302, 303, 307, 308)
      if (response.statusCode >= 300 && response.statusCode < 400) {
        file.close();
        if (fs.existsSync(destination)) {
          fs.unlinkSync(destination);
        }

        if (redirectDepth >= maxRedirects) {
          return fail(new Error(`Too many redirects (max ${maxRedirects}) while downloading ${download.url}`));
        }

        // Handle both absolute and relative redirect URLs
        let redirectUrl = response.headers.location;
        if (!redirectUrl) {
          return fail(new Error(`Redirect response missing Location header for ${download.url}`));
        }
        if (redirectUrl.startsWith('/')) {
          // Relative URL - construct absolute URL from original request
          const parsedUrl = new URL(download.url);
          redirectUrl = `${parsedUrl.protocol}//${parsedUrl.host}${redirectUrl}`;
        }

        settled = true;
        return downloadFileFromHttps({ ...download, url: redirectUrl }, destination, redirectDepth + 1)
          .then(resolve).catch(reject);
      }

      if (response.statusCode !== 200) {
        return fail(new Error(`Failed to download: ${response.statusCode}`));
      }

      const totalSize = parseInt(response.headers['content-length'], 10);
      const hasTotalSize = Number.isFinite(totalSize) && totalSize > 0;
      let downloadedSize = 0;
      let lastPercent = 0;
      let lastByteLog = 0;
      let idleTimer = null;

      clearIdleTimer = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const armIdleTimer = () => {
        clearIdleTimer();
        idleTimer = setTimeout(() => {
          req.destroy();
          fail(new Error(`Download stalled after ${idleTimeoutMs}ms with no data: ${download.url}`));
        }, idleTimeoutMs);
      };

      armIdleTimer();

      response.on('data', (chunk) => {
        armIdleTimer();
        downloadedSize += chunk.length;
        if (hasTotalSize) {
          const percent = Math.floor((downloadedSize / totalSize) * 100);
          if (percent > lastPercent && percent % 10 === 0) {
            console.log(`  Progress: ${percent}%`);
            lastPercent = percent;
          }
        } else if (downloadedSize - lastByteLog >= 5 * 1024 * 1024) {
          console.log(`  Progress: ${(downloadedSize / (1024 * 1024)).toFixed(1)} MB`);
          lastByteLog = downloadedSize;
        }
      });

      response.on('error', (err) => {
        clearIdleTimer();
        fail(err);
      });

      response.pipe(file);

      file.on('finish', () => {
        clearIdleTimer();
        file.close(async () => {
          if (settled) {
            return;
          }
          try {
            const verifiedHash = await verifyFileChecksum(destination, download);
            console.log(`  Verified SHA-256: ${verifiedHash}`);
            console.log('  Download complete!\n');
            settled = true;
            resolve();
          } catch (error) {
            fail(error);
          }
        });
      });
    });

    file.on('error', (err) => {
      clearIdleTimer();
      req.destroy();
      fail(err);
    });

    req.on('timeout', () => {
      req.destroy();
      fail(new Error(`Download timed out after ${connectTimeoutMs}ms connecting to ${download.url}`));
    });

    req.on('error', (err) => {
      fail(err);
    });
  });
}

// Helper to extract zip files
function extractZip(zipPath, targetDir) {
  console.log(`Extracting: ${path.basename(zipPath)}`);

  try {
    // Ensure target directory exists
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    // Use adm-zip for cross-platform extraction
    const zip = new AdmZip(zipPath);
    zip.extractAllTo(targetDir, true);
    console.log('  Extraction complete!\n');
  } catch (error) {
    throw new Error(`Failed to extract ${zipPath}: ${error.message}`);
  }
}

function validateTarArchiveEntries(entries) {
  for (const rawEntry of entries || []) {
    const entry = String(rawEntry || '');
    if (!entry) {
      continue;
    }
    if (
      entry.includes('\0')
      || entry.startsWith('/')
      || entry.startsWith('\\')
      || /^[a-zA-Z]:/.test(entry)
    ) {
      throw new Error(`Refusing unsafe tar archive entry path: ${entry}`);
    }
    const normalizedSegments = entry.replace(/\\/g, '/').split('/');
    if (normalizedSegments.includes('..')) {
      throw new Error(`Refusing tar archive path traversal entry: ${entry}`);
    }
  }
}

const ARCHIVE_EXTRACTOR_PROBE_SCRIPT = 'import tarfile, sys; sys.exit(0 if hasattr(tarfile, "data_filter") else 1)';

function resolveArchiveExtractorPython({
  platform = process.platform,
  repoRoot = REPO_ROOT,
  existsSync = fs.existsSync,
  spawnSync: runSpawnSync = spawnSync,
} = {}) {
  const isWin = platform === 'win32';
  const venvPython = path.join(repoRoot, '.venv', isWin ? path.join('Scripts', 'python.exe') : path.join('bin', 'python'));
  const candidates = [];
  if (existsSync(venvPython)) {
    candidates.push([venvPython, []]);
  }
  if (isWin) {
    candidates.push(['python', []], ['py', ['-3.14']], ['py', ['-3']]);
  } else {
    candidates.push(['python3.14', []], ['python3', []], ['python', []]);
  }

  for (const [command, prefixArgs] of candidates) {
    const result = runSpawnSync(
      command,
      [...prefixArgs, '-c', ARCHIVE_EXTRACTOR_PROBE_SCRIPT],
      { stdio: 'ignore', timeout: 5000 },
    );
    if (!result.error && result.status === 0) {
      return { command, args: prefixArgs };
    }
  }

  throw new Error(
    'Unable to find a Python 3 interpreter with tarfile.data_filter support for extracting Python archives.',
  );
}

// Helper to extract tar.gz archives (for standalone Python builds on macOS, Linux, and Windows)
function extractTarGz(tarPath, targetDir) {
  console.log(`Extracting: ${path.basename(tarPath)}`);

  try {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    const { command, args } = resolveArchiveExtractorPython();
    execFileSync(command, [...args, path.join(__dirname, 'extract-python-archive.py'), tarPath, targetDir], { stdio: 'inherit' });
    console.log('  Extraction complete!\n');
  } catch (error) {
    throw new Error(`Failed to extract ${tarPath}: ${error.message}`);
  }
}

async function stageStandalonePythonArchive(downloadKey, archiveFileName) {
  const archivePath = path.join(BUILD_DIR, archiveFileName);
  const tempDir = path.join(BUILD_DIR, 'python-temp');
  await downloadFile(getBuildDownload(downloadKey), archivePath);

  try {
    console.log('[2/4] Extracting Python...');
    fs.rmSync(tempDir, { recursive: true, force: true });
    extractTarGz(archivePath, tempDir);

    const extractedPythonDir = path.join(tempDir, 'python');
    if (!fs.existsSync(extractedPythonDir)) {
      throw new Error(`Expected extracted python/ directory in ${path.basename(archivePath)}`);
    }
    if (fs.existsSync(PYTHON_DIR)) {
      fs.rmSync(PYTHON_DIR, { recursive: true, force: true });
    }
    fs.renameSync(extractedPythonDir, PYTHON_DIR);
  } finally {
    if (fs.existsSync(archivePath)) {
      fs.unlinkSync(archivePath);
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function getSpeakrsCliBinaryName(platform = process.platform) {
  return platform === 'win32' ? 'speakrs-cli.exe' : 'speakrs-cli';
}

function isSpeakrsPackagingSupported(platform = process.platform) {
  return platform === 'darwin' || platform === 'win32' || platform === 'linux';
}

function getSpeakrsCargoTargetTriple(platform = process.platform) {
  if (platform === 'darwin') {
    return 'aarch64-apple-darwin';
  }
  if (platform === 'win32') {
    return 'x86_64-pc-windows-msvc';
  }
  if (platform === 'linux') {
    return 'x86_64-unknown-linux-gnu';
  }
  throw new Error(`Unsupported Speakrs packaging platform: ${platform}`);
}

function getSpeakrsResourceManifestTarget(platform = process.platform) {
  return isSpeakrsPackagingSupported(platform) ? getSpeakrsCargoTargetTriple(platform) : null;
}

function getSpeakrsCargoFeatures(platform = process.platform) {
  if (platform === 'darwin') {
    return Object.freeze(['coreml']);
  }
  if (platform === 'win32' || platform === 'linux') {
    return Object.freeze(['cuda']);
  }
  return Object.freeze([]);
}

function resolveCargoTargetDir(env = process.env, { cwd = SPEAKRS_CLI_DIR } = {}) {
  const raw = env && env.CARGO_TARGET_DIR;
  if (!raw) {
    return path.join(cwd, 'target');
  }
  return path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
}

function resolveSpeakrsCliCargoOutputPath(platform = process.platform, env = process.env, { cwd = SPEAKRS_CLI_DIR } = {}) {
  return path.join(
    resolveCargoTargetDir(env, { cwd }),
    getSpeakrsCargoTargetTriple(platform),
    'release',
    getSpeakrsCliBinaryName(platform)
  );
}

function buildSpeakrsCliCargoArgs(platform = process.platform, { manifestPath } = {}) {
  return [
    'build',
    '--release',
    '--locked',
    '--target',
    getSpeakrsCargoTargetTriple(platform),
    '--manifest-path',
    manifestPath || path.join(SPEAKRS_CLI_DIR, 'Cargo.toml'),
  ];
}

function assertSpeakrsCliArchitecture(filePath, platform = process.platform) {
  const arch = assertSpeakrsCliArchitectureHeaders(filePath, platform);
  if (platform === 'darwin' && process.platform === 'darwin') {
    const fileOutput = execFileSync('file', [filePath], { encoding: 'utf8' });
    if (!fileOutput.includes('arm64')) {
      throw new Error(`Bundled macOS speakrs-cli is not arm64: ${fileOutput.trim()}`);
    }
  }
  if (platform === 'linux' && process.platform === 'linux') {
    const fileOutput = execFileSync('file', [filePath], { encoding: 'utf8' });
    if (!isLinuxX64ElfExecutableFileOutput(fileOutput)) {
      throw new Error(
        `Bundled Linux speakrs-cli is not an x86_64 ELF executable/PIE: ${fileOutput.trim()}`,
      );
    }
  }
  return arch;
}

function resolveCargoExecutable() {
  const cargoName = IS_WINDOWS ? 'cargo.exe' : 'cargo';
  const candidates = [];
  const pathEntries = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    candidates.push(path.join(entry, cargoName));
  }
  candidates.push(path.join(os.homedir(), '.cargo', 'bin', cargoName));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error('Rust cargo not found. Install Rust 1.100.1 via rustup from native/speakrs-cli/rust-toolchain.toml.');
}

function resolveRustupExecutable(cargoPath) {
  const rustupName = IS_WINDOWS ? 'rustup.exe' : 'rustup';
  const nextToCargo = cargoPath ? path.join(path.dirname(cargoPath), rustupName) : null;
  const candidates = [];
  if (nextToCargo) {
    candidates.push(nextToCargo);
  }
  const pathEntries = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    candidates.push(path.join(entry, rustupName));
  }
  candidates.push(path.join(os.homedir(), '.cargo', 'bin', rustupName));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error('Rust rustup not found. Install Rust 1.100.1 via rustup from native/speakrs-cli/rust-toolchain.toml.');
}

function ensureSpeakrsRustTargetInstalled(triple, cargoPath) {
  const rustup = resolveRustupExecutable(cargoPath);
  try {
    execFileSync(rustup, ['target', 'add', triple], { cwd: SPEAKRS_CLI_DIR, stdio: 'inherit' });
  } catch (error) {
    throw new Error(`Failed to install Rust target ${triple}: ${error.message}`);
  }
}

function assertStagedSpeakrsCli(binDir = BIN_DIR, platform = process.platform) {
  const destBinary = path.join(binDir, getSpeakrsCliBinaryName(platform));
  const inspection = inspectSpeakrsCliFile(destBinary, { platform });
  if (!inspection.ok) {
    if (inspection.reason === 'missing') {
      throw new Error(`speakrs-cli missing at ${destBinary}; prepare-build cannot continue.`);
    }
    if (inspection.reason === 'empty' || inspection.reason === 'directory' || inspection.reason === 'not-a-file') {
      throw new Error(`speakrs-cli is empty or not a file at ${destBinary}`);
    }
    if (inspection.reason === 'non-executable') {
      throw new Error(`speakrs-cli is not executable at ${destBinary}`);
    }
    assertSpeakrsCliArchitecture(destBinary, platform);
    throw new Error(`speakrs-cli failed integrity checks at ${destBinary}`);
  }
  assertSpeakrsCliArchitecture(destBinary, platform);
  return destBinary;
}

function assertStagedSpeakrsValidateWav(binDir = BIN_DIR) {
  const destWav = path.join(binDir, SPEAKRS_VALIDATE_WAV_NAME);
  const inspection = inspectSpeakrsValidateWavFile(destWav);
  if (!inspection.ok) {
    if (inspection.reason === 'missing') {
      throw new Error(`Speakrs validation fixture WAV is missing at ${destWav}`);
    }
    throw new Error(`Speakrs validation fixture WAV is empty at ${destWav}`);
  }
  return destWav;
}

function stageSpeakrsValidateWav(binDir = BIN_DIR) {
  if (!fs.existsSync(SPEAKRS_VALIDATE_WAV_SOURCE)) {
    throw new Error(`Speakrs validation fixture WAV is missing: ${SPEAKRS_VALIDATE_WAV_SOURCE}`);
  }
  const sourceSize = fs.statSync(SPEAKRS_VALIDATE_WAV_SOURCE).size;
  if (sourceSize <= 0) {
    throw new Error(`Speakrs validation fixture WAV source is empty: ${SPEAKRS_VALIDATE_WAV_SOURCE}`);
  }
  fs.mkdirSync(binDir, { recursive: true });
  const destWav = path.join(binDir, SPEAKRS_VALIDATE_WAV_NAME);
  fs.copyFileSync(SPEAKRS_VALIDATE_WAV_SOURCE, destWav);
  const staged = assertStagedSpeakrsValidateWav(binDir);
  if (fs.statSync(staged).size !== sourceSize) {
    throw new Error(`Failed to stage Speakrs validation fixture WAV at ${destWav}`);
  }
  return staged;
}

function writeSpeakrsPackagedIntegrityManifest(binDir = BIN_DIR, platform = process.platform) {
  const cliPath = assertStagedSpeakrsCli(binDir, platform);
  const wavPath = assertStagedSpeakrsValidateWav(binDir);
  const platformKey = platform === 'darwin' ? 'darwin-arm64' : `${platform}-x64`;
  const pin = (filePath) => ({
    sizeBytes: fs.statSync(filePath).size,
    sha256: hashFileContent(filePath),
  });
  const manifestPath = path.join(binDir, SPEAKRS_PACKAGED_INTEGRITY_MANIFEST_NAME);
  fs.writeFileSync(manifestPath, `${JSON.stringify({
    version: 1,
    platforms: {
      [platformKey]: {
        cli: pin(cliPath),
        validationWav: pin(wavPath),
      },
    },
  }, null, 2)}\n`);
  return manifestPath;
}

function buildMacOSSpeakrsCliVerificationCommands(cliPath) {
  return [
    { command: 'codesign', args: ['--verify', '--strict', '--verbose=2', cliPath] },
    { command: 'codesign', args: ['-d', '--entitlements', ':-', cliPath] },
  ];
}

function verifyMacOSSpeakrsCliSignature(cliPath = path.join(BIN_DIR, getSpeakrsCliBinaryName())) {
  if (!IS_MAC) {
    return;
  }

  if (!fs.existsSync(cliPath)) {
    throw new Error(`macOS speakrs-cli missing at ${cliPath}`);
  }

  const [verifyCommand, entitlementsCommand] = buildMacOSSpeakrsCliVerificationCommands(cliPath);
  execFileSync(verifyCommand.command, verifyCommand.args, { stdio: 'inherit' });

  const entitlementsOutput = execFileSync(entitlementsCommand.command, entitlementsCommand.args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (!macOSHelperEntitlementsIncludeInherit(entitlementsOutput)) {
    throw new Error('macOS speakrs-cli is missing com.apple.security.inherit entitlement.');
  }
}

function getNewestSpeakrsSourceMtimeMs(cwd) {
  let newestMs = 0;
  const recordFile = (filePath) => {
    try {
      const stat = fs.lstatSync(filePath);
      if (stat.isFile() && stat.mtimeMs > newestMs) {
        newestMs = stat.mtimeMs;
      }
    } catch (_error) {
      // Optional file absent in minimal test fixtures.
    }
  };
  for (const rel of ['Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', path.join('.cargo', 'config.toml')]) {
    recordFile(path.join(cwd, rel));
  }
  const srcDir = path.join(cwd, 'src');
  if (fs.existsSync(srcDir)) {
    const stack = [srcDir];
    while (stack.length > 0) {
      const current = stack.pop();
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const fullPath = path.join(current, entry.name);
        if (entry.isSymbolicLink()) {
          continue;
        }
        if (entry.isDirectory()) {
          stack.push(fullPath);
        } else if (entry.isFile()) {
          recordFile(fullPath);
        }
      }
    }
  }
  return newestMs;
}

function resolvePrebuiltSpeakrsCliBinary(
  platform = process.platform,
  env = process.env,
  { cwd = SPEAKRS_CLI_DIR } = {},
) {
  const candidate = resolveSpeakrsCliCargoOutputPath(platform, env, { cwd });
  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch (_error) {
    stat = null;
  }
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(
      `Prebuilt speakrs-cli binary not found (or is a symlink) at ${candidate} (AVANEVIS_SKIP_SPEAKRS_BUILD=1).`,
    );
  }
  const newestSourceMs = getNewestSpeakrsSourceMtimeMs(cwd);
  if (newestSourceMs > 0 && stat.mtimeMs < newestSourceMs) {
    throw new Error(
      `Prebuilt speakrs-cli binary at ${candidate} is older than Speakrs sources/manifests (AVANEVIS_SKIP_SPEAKRS_BUILD=1); rebuild speakrs-cli first.`,
    );
  }
  return candidate;
}

function buildSpeakrsCli() {
  const skipSpeakrsBuild = process.env.AVANEVIS_SKIP_SPEAKRS_BUILD === '1';
  let sourceBinary;

  if (skipSpeakrsBuild) {
    console.log('[Speakrs] Using prebuilt speakrs-cli (AVANEVIS_SKIP_SPEAKRS_BUILD=1)...');
    sourceBinary = resolvePrebuiltSpeakrsCliBinary();
  } else {
    console.log('[Speakrs] Building speakrs-cli...');

    if (!fs.existsSync(path.join(SPEAKRS_CLI_DIR, 'Cargo.toml'))) {
      throw new Error(`speakrs-cli crate not found at ${SPEAKRS_CLI_DIR}`);
    }
    if (!fs.existsSync(path.join(SPEAKRS_CLI_DIR, 'rust-toolchain.toml'))) {
      throw new Error('speakrs-cli rust-toolchain.toml is missing');
    }

    const cargo = resolveCargoExecutable();
    const features = getSpeakrsCargoFeatures();
    const triple = getSpeakrsCargoTargetTriple();
    ensureSpeakrsRustTargetInstalled(triple, cargo);
    console.log(`  Using ${cargo}`);
    console.log(`  Target: ${triple}`);
    console.log(`  Feature flags (Cargo.toml target cfg): ${features.join(', ')}`);

    try {
      execFileSync(cargo, buildSpeakrsCliCargoArgs(), {
        cwd: SPEAKRS_CLI_DIR,
        stdio: 'inherit',
        env: IS_MAC ? { ...process.env, MACOSX_DEPLOYMENT_TARGET: SPEAKRS_MACOS_DEPLOYMENT_TARGET } : process.env,
      });
    } catch (error) {
      throw new Error(`speakrs-cli cargo build failed: ${error.message}`);
    }

    sourceBinary = resolveSpeakrsCliCargoOutputPath(process.platform, process.env, {
      cwd: SPEAKRS_CLI_DIR,
    });
    if (!fs.existsSync(sourceBinary)) {
      throw new Error(`Built speakrs-cli not found at ${sourceBinary}`);
    }
  }

  fs.mkdirSync(BIN_DIR, { recursive: true });
  const destBinary = path.join(BIN_DIR, getSpeakrsCliBinaryName());
  fs.copyFileSync(sourceBinary, destBinary);

  if (!IS_WINDOWS) {
    execSync(`chmod +x "${destBinary}"`, { stdio: 'inherit' });
    console.log('  Stripping debug symbols...');
    try {
      const beforeSize = fs.statSync(destBinary).size;
      execSync(`strip "${destBinary}"`, { stdio: 'inherit' });
      const afterSize = fs.statSync(destBinary).size;
      const reduction = ((beforeSize - afterSize) / beforeSize * 100).toFixed(1);
      console.log(`  → Stripped: ${(beforeSize / 1024).toFixed(0)}KB → ${(afterSize / 1024).toFixed(0)}KB (${reduction}% reduction)`);
    } catch (stripError) {
      console.log('  → Strip failed (non-critical):', stripError.message);
    }
  }

  if (IS_MAC) {
    console.log('  Signing speakrs-cli with inherit entitlements...');
    const inheritEntitlements = path.join(__dirname, 'entitlements.mac.inherit.plist');
    try {
      execSync(`codesign --force --options runtime --entitlements "${inheritEntitlements}" --sign - "${destBinary}"`, {
        stdio: 'inherit',
      });
      console.log('  → speakrs-cli signed with inherit entitlements');
    } catch (signError) {
      console.log('  → Signing failed (may still work if electron-builder signs it):', signError.message);
    }
  }

  assertStagedSpeakrsCli();
  if (IS_MAC) {
    const otoolOutput = execFileSync('otool', ['-l', destBinary], { encoding: 'utf8' });
    const minosMatch = otoolOutput.match(/\bminos\s+([0-9]+(?:\.[0-9]+)*)/);
    if (!minosMatch || minosMatch[1] !== SPEAKRS_MACOS_DEPLOYMENT_TARGET) {
      throw new Error(
        `Staged macOS speakrs-cli minos is ${minosMatch ? minosMatch[1] : 'missing'} (expected ${SPEAKRS_MACOS_DEPLOYMENT_TARGET}).`,
      );
    }
  }
  console.log(`  ✓ Built and copied to ${destBinary}`);
  console.log('✓ speakrs-cli ready!\n');
  return destBinary;
}

// Check if resources already exist
function checkExistingResources() {
  const pythonExe = IS_WINDOWS ? 'python.exe' : 'python3';
  const ffmpegExe = IS_WINDOWS ? 'ffmpeg.exe' : 'ffmpeg';

  const pythonPath = IS_WINDOWS
    ? path.join(PYTHON_DIR, pythonExe)
    : path.join(PYTHON_DIR, 'bin', pythonExe);

  const pythonExists = fs.existsSync(pythonPath);
  const ffmpegExists = fs.existsSync(path.join(FFMPEG_DIR, ffmpegExe));

  // Check for Swift helper binary (macOS only)
  const swiftHelperExists = IS_MAC
    ? fs.existsSync(path.join(BIN_DIR, SWIFT_HELPER_BINARY))
    : true; // Not needed on Windows

  return { pythonExists, ffmpegExists, swiftHelperExists };
}

/**
 * Locate a prebuilt release Swift AudioCaptureHelper binary when AVANEVIS_SKIP_SWIFT_BUILD=1.
 * Fails closed if neither standard SwiftPM release output path exists.
 */
function resolvePrebuiltSwiftHelperBinary(swiftHelperDir = SWIFT_HELPER_DIR, binaryName = SWIFT_HELPER_BINARY) {
  const candidates = [
    path.join(swiftHelperDir, '.build', 'arm64-apple-macosx', 'release', binaryName),
    path.join(swiftHelperDir, '.build', 'release', binaryName),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(
    `Prebuilt Swift AudioCaptureHelper binary not found under ${swiftHelperDir} (AVANEVIS_SKIP_SWIFT_BUILD=1). Checked: ${candidates.join(', ')}`
  );
}

// Build Swift AudioCaptureHelper (macOS only)
function buildSwiftHelper() {
  const skipSwiftBuild = process.env.AVANEVIS_SKIP_SWIFT_BUILD === '1';
  let sourceBinary;

  if (skipSwiftBuild) {
    console.log('[Swift] Using prebuilt AudioCaptureHelper (AVANEVIS_SKIP_SWIFT_BUILD=1)...');
    sourceBinary = resolvePrebuiltSwiftHelperBinary();
  } else {
    console.log('[Swift] Building AudioCaptureHelper...');

    // Check if Swift is available
    try {
      execSync('swift --version', { stdio: 'pipe' });
    } catch (error) {
      console.error('ERROR: Swift not found. Please install Xcode or Swift toolchain.');
      throw new Error('Swift toolchain not available');
    }

    // Check if Package.swift exists
    if (!fs.existsSync(path.join(SWIFT_HELPER_DIR, 'Package.swift'))) {
      console.error(`ERROR: Package.swift not found at ${SWIFT_HELPER_DIR}`);
      throw new Error('Swift package not found');
    }

    // SwiftPM reuses release objects in .build. Strip and sign only the staged copy below.
    console.log('  Building release configuration...');
    try {
      execSync('swift build -c release --arch arm64', {
        cwd: SWIFT_HELPER_DIR,
        stdio: 'inherit'
      });
    } catch (error) {
      console.error('ERROR: Swift build failed');
      throw error;
    }

    let binPath;
    try {
      binPath = execSync('swift build -c release --arch arm64 --show-bin-path', {
        cwd: SWIFT_HELPER_DIR,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'inherit']
      }).trim();
    } catch (error) {
      console.error('ERROR: Could not resolve Swift binary directory via --show-bin-path');
      throw error;
    }

    sourceBinary = path.join(binPath, SWIFT_HELPER_BINARY);

    if (!fs.existsSync(sourceBinary)) {
      console.error(`ERROR: Built binary not found at resolved bin path: ${sourceBinary}`);
      throw new Error('Swift binary not found after build');
    }
  }

  const cpuType = readMachOCpuType(sourceBinary);
  if (cpuType !== MACHO_CPU_TYPE_ARM64) {
    throw new Error(
      `Swift AudioCaptureHelper binary is not arm64 Mach-O (cputype 0x${cpuType.toString(16)}): ${sourceBinary}`
    );
  }

  // Create bin directory if needed
  if (!fs.existsSync(BIN_DIR)) {
    fs.mkdirSync(BIN_DIR, { recursive: true });
  }

  // Copy to resources/bin
  const destBinary = path.join(BIN_DIR, SWIFT_HELPER_BINARY);
  fs.copyFileSync(sourceBinary, destBinary);

  // Ensure executable
  execSync(`chmod +x "${destBinary}"`, { stdio: 'inherit' });

  // Strip debug symbols to reduce binary size (typically 50-70% reduction)
  console.log('  Stripping debug symbols...');
  try {
    const beforeSize = fs.statSync(destBinary).size;
    execSync(`strip "${destBinary}"`, { stdio: 'inherit' });
    const afterSize = fs.statSync(destBinary).size;
    const reduction = ((beforeSize - afterSize) / beforeSize * 100).toFixed(1);
    console.log(`  → Stripped: ${(beforeSize / 1024).toFixed(0)}KB → ${(afterSize / 1024).toFixed(0)}KB (${reduction}% reduction)`);
  } catch (stripError) {
    console.log('  → Strip failed (non-critical):', stripError.message);
  }

  // Sign the helper binary with inherit entitlements
  // This allows it to inherit Screen Recording permission from the parent app
  console.log('  Signing helper binary with inherit entitlements...');
  const inheritEntitlements = path.join(__dirname, 'entitlements.mac.inherit.plist');
  try {
    // Use ad-hoc signing (-) for development, electron-builder will re-sign for distribution
    execSync(`codesign --force --options runtime --entitlements "${inheritEntitlements}" --sign - "${destBinary}"`, {
      stdio: 'inherit'
    });
    console.log('  → Helper binary signed with inherit entitlements');
  } catch (signError) {
    console.log('  → Signing failed (may still work if electron-builder signs it):', signError.message);
  }

  console.log(`  ✓ Built and copied to ${destBinary}`);
  console.log('✓ Swift AudioCaptureHelper ready!\n');
}

// Main preparation function
async function prepareResources() {
  console.log('========================================');
  console.log('AvaNevis - Build Preparation');
  console.log(`Platform: ${process.platform}`);
  console.log('========================================\n');

  ensureBuildDirectory();

  const resourceManifest = ensureFreshResourceManifest();
  const existing = checkExistingResources();
  assertNoWindowsOnlyStaleHelper();
  ensureWindowsEmptyBinDirectory();
  ensureLinuxEmptyBinDirectory();

  // Prepare Python
  if (existing.pythonExists) {
    console.log('✓ Python runtime already prepared');
    
    // Always ensure python314._pth keeps isolated stdlib/site/backend paths current.
    if (IS_WINDOWS) {
      ensureWindowsEmbeddedPythonPathConfig();
      console.log('');
    }
  } else {
    if (IS_MAC) {
      // macOS: Download standalone Python build
      console.log('[1/4] Downloading standalone Python for macOS (arm64)...');
      await stageStandalonePythonArchive('pythonMac', 'python-macos.tar.gz');

      console.log('[3/4] Setting up pip...');

      // Replace standalone Python's pip with our patched, pinned wheel.
      const pythonExe = path.join(PYTHON_DIR, 'bin', 'python3');

      // Make python executable
      execSync(`chmod +x "${pythonExe}"`, { stdio: 'inherit' });

      await ensurePipInstalled(pythonExe, path.join(PYTHON_DIR, 'lib', 'python3.14', 'site-packages'));

      console.log('[4/4] Installing Python dependencies...');

      // Install requirements (macOS-specific)
      const requirementsPath = fs.existsSync(REQUIREMENTS_MACOS_BUILD)
        ? REQUIREMENTS_MACOS_BUILD
        : path.join(__dirname, '..', 'requirements-macos.txt');
      const isPinnedBuildRequirements = requirementsPath === REQUIREMENTS_MACOS_BUILD;
      const wheelhousePath = fs.mkdtempSync(path.join(os.tmpdir(), 'avanevis-macos-wheels-'));
      const wheelhouseCommands = buildMacOSPythonWheelhouseCommands(
        requirementsPath,
        wheelhousePath,
        { noDeps: isPinnedBuildRequirements },
      );
      try {
        execFileSync(pythonExe, wheelhouseCommands.download, { stdio: 'inherit' });
        execFileSync(pythonExe, wheelhouseCommands.install, { stdio: 'inherit' });
      } finally {
        fs.rmSync(wheelhousePath, { recursive: true, force: true });
      }

      prunePackagedPip(PYTHON_DIR, { platform: 'darwin' });
      assertMacOSPythonRuntimeImports(pythonExe);

      console.log('✓ Python setup complete!\n');
    } else if (IS_LINUX) {
      console.log('[1/4] Downloading standalone Python for Linux (x86_64)...');
      await stageStandalonePythonArchive('pythonLinux', 'python-linux.tar.gz');

      console.log('[3/4] Setting up pip...');
      const pythonExe = path.join(PYTHON_DIR, 'bin', 'python3');
      execSync(`chmod +x "${pythonExe}"`, { stdio: 'inherit' });
      await ensurePipInstalled(pythonExe, path.join(PYTHON_DIR, 'lib', 'python3.14', 'site-packages'));

      console.log('[4/4] Installing Python dependencies...');
      const requirementsPath = fs.existsSync(REQUIREMENTS_LINUX_BUILD)
        ? REQUIREMENTS_LINUX_BUILD
        : path.join(__dirname, '..', 'requirements-linux.txt');
      execSync(`"${pythonExe}" -m pip install --only-binary=:all: -r "${requirementsPath}"`, {
        stdio: 'inherit'
      });

      prunePackagedPip(PYTHON_DIR, { platform: 'linux' });
      console.log('✓ Python setup complete!\n');
    } else if (IS_WINDOWS) {
      // Windows: Download Astral standalone Python 3.14.11+ (Lib/ + DLLs/ layout)
      console.log('[1/4] Downloading standalone Python for Windows (x64)...');
      await stageStandalonePythonArchive('pythonWin', 'python-windows.tar.gz');

      const pythonExe = path.join(PYTHON_DIR, 'python.exe');
      if (!fs.existsSync(pythonExe)
          || !fs.existsSync(path.join(PYTHON_DIR, 'Lib', 'encodings'))
          || !fs.existsSync(path.join(PYTHON_DIR, 'DLLs', '_ctypes.pyd'))) {
        throw new Error('Prepared Windows standalone Python is missing python.exe, Lib/encodings, or DLLs/_ctypes.pyd');
      }

      console.log('[3/4] Setting up isolated python314._pth and pip...');
      // Write an explicit python314._pth beside python.exe so packaged runs ignore
      // ambient PYTHONPATH/user-site and resolve Lib, DLLs, site-packages, and ../backend,
      // while allowing Parakeet's private launcher to omit "import site".
      ensureWindowsEmbeddedPythonPathConfig();

      await ensurePipInstalled(pythonExe, path.join(PYTHON_DIR, 'Lib', 'site-packages'));

      console.log('[4/4] Installing Python dependencies...');

      const requirementsPath = fs.existsSync(REQUIREMENTS_WINDOWS_BUILD)
        ? REQUIREMENTS_WINDOWS_BUILD
        : path.join(__dirname, '..', 'requirements-windows.txt');
      execFileSync(
        pythonExe,
        buildWindowsPythonInstallArgs(requirementsPath),
        { stdio: 'inherit' }
      );

      prunePackagedPip(PYTHON_DIR, { platform: 'win32' });
      console.log('✓ Python setup complete!\n');
    } else {
      throw new Error(`Unsupported prepare-resources Python platform: ${process.platform}`);
    }
  }

  if (IS_WINDOWS) {
    // Runs for fresh and already-prepared trees after pip, so it also removes
    // setuptools from the install and upgrades a stale pre-trim tree. Replaces the
    // earlier fresh-stage-only Lib/test, Lib/idlelib and Lib/turtledemo prune.
    applyWindowsPythonTrims();
    await stageWindowsCppRuntime();
  }

  if (IS_LINUX) {
    // Runs for fresh and already-prepared trees: idempotent, and it upgrades a
    // stale pre-trim tree. No later prepare step runs the bundled Python.
    applyLinuxPythonTrims();
    // Must follow the trims and every other edit of the Python tree: unchecked-hash
    // bytecode is never revalidated, so it is rebuilt from the final sources on
    // every run (byte-identical re-runs). Nothing later in prepare-resources or
    // electron-builder edits .py files under python/.
    applyLinuxPythonBytecode();
  }

  if (IS_MAC) {
    // Before the bytecode pass, so pruned sources leave no stale .pyc files.
    applyMacOSPythonTrims();
    // Reconcile macOS packaged Python to deterministic unchecked-hash bytecode
    // on every prepare (fresh or already prepared) so electron-builder mtime
    // rewrites never make shipped .pyc files stale under PYTHONDONTWRITEBYTECODE=1.
    applyMacOSPythonBytecode();
  }

  // Prepare ffmpeg
  if (existing.ffmpegExists) {
    console.log('✓ ffmpeg already prepared\n');
  } else {
    if (IS_MAC) {
      const ffmpegDownload = getBuildDownload('ffmpegMac');
      console.log('[1/2] Downloading ffmpeg for macOS (arm64)...');
      const ffmpegStagingPath = path.join(BUILD_DIR, ffmpegDownload.archiveFileName || 'ffmpeg-osx-arm64');
      await downloadFile(ffmpegDownload, ffmpegStagingPath);

      console.log('[2/2] Staging ffmpeg...');
      if (!fs.existsSync(FFMPEG_DIR)) {
        fs.mkdirSync(FFMPEG_DIR, { recursive: true });
      }

      const ffmpegPath = path.join(FFMPEG_DIR, 'ffmpeg');
      fs.copyFileSync(ffmpegStagingPath, ffmpegPath);
      fs.chmodSync(ffmpegPath, 0o755);
      fs.unlinkSync(ffmpegStagingPath);
      assertMacOSFfmpegBinaryArchitecture(ffmpegPath);

      console.log('✓ ffmpeg setup complete!\n');
    } else if (IS_LINUX) {
      const ffmpegDownload = getBuildDownload('ffmpegLinux');
      console.log('[1/2] Downloading ffmpeg for Linux (x64)...');
      const ffmpegStagingPath = path.join(BUILD_DIR, ffmpegDownload.archiveFileName || 'ffmpeg-linux-x64');
      await downloadFile(ffmpegDownload, ffmpegStagingPath);

      console.log('[2/2] Staging ffmpeg...');
      if (!fs.existsSync(FFMPEG_DIR)) {
        fs.mkdirSync(FFMPEG_DIR, { recursive: true });
      }

      const ffmpegPath = path.join(FFMPEG_DIR, 'ffmpeg');
      fs.copyFileSync(ffmpegStagingPath, ffmpegPath);
      fs.chmodSync(ffmpegPath, 0o755);
      fs.unlinkSync(ffmpegStagingPath);

      console.log('✓ ffmpeg setup complete!\n');
    } else if (IS_WINDOWS) {
      // Windows: Download ffmpeg
      console.log('[1/2] Downloading ffmpeg...');
      const ffmpegZip = path.join(BUILD_DIR, 'ffmpeg.zip');
      await downloadFile(getBuildDownload('ffmpegWin'), ffmpegZip);

      console.log('[2/2] Extracting ffmpeg...');
      const tempDir = path.join(BUILD_DIR, 'ffmpeg-temp');
      extractZip(ffmpegZip, tempDir);

      // Find the bin directory (ffmpeg extracts to a versioned folder)
      const extractedDirs = fs.readdirSync(tempDir);
      const ffmpegExtractRoot = path.join(tempDir, extractedDirs[0]);
      const ffmpegBinDir = path.join(ffmpegExtractRoot, 'bin');

      // Copy binaries to ffmpeg dir
      if (!fs.existsSync(FFMPEG_DIR)) {
        fs.mkdirSync(FFMPEG_DIR, { recursive: true });
      }

      fs.copyFileSync(
        path.join(ffmpegBinDir, 'ffmpeg.exe'),
        path.join(FFMPEG_DIR, 'ffmpeg.exe')
      );

      fs.mkdirSync(LEGAL_DIR, { recursive: true });
      const upstreamLicense = copyWindowsFfmpegUpstreamLicense(ffmpegExtractRoot);
      if (upstreamLicense) {
        console.log(`  → Copied upstream ffmpeg license file (${upstreamLicense})\n`);
      }

      // Cleanup
      fs.unlinkSync(ffmpegZip);
      fs.rmSync(tempDir, { recursive: true, force: true });

      console.log('✓ ffmpeg setup complete!\n');
    } else {
      throw new Error(`Unsupported prepare-resources ffmpeg platform: ${process.platform}`);
    }
  }

  // Build Swift AudioCaptureHelper (macOS only)
  if (IS_MAC) {
    if (existing.swiftHelperExists) {
      console.log('✓ Swift AudioCaptureHelper already built\n');
    } else {
      try {
        buildSwiftHelper();
      } catch (error) {
        console.error('ERROR: Swift helper build failed:', error.message);
        console.log('  macOS desktop audio capture requires the bundled Swift helper.\n');
        throw error;
      }
    }

    verifyMacOSHelperSignature();
  }

  if (isSpeakrsPackagingSupported()) {
    try {
      buildSpeakrsCli();
    } catch (error) {
      console.error('ERROR: speakrs-cli build failed:', error.message);
      throw error;
    }

    stageSpeakrsValidateWav();
    assertStagedSpeakrsCli();
    assertStagedSpeakrsValidateWav();
    writeSpeakrsPackagedIntegrityManifest();
    if (IS_MAC) {
      verifyMacOSSpeakrsCliSignature();
    }
  } else {
    throw new Error(`Speakrs packaging is not supported on ${process.platform}`);
  }

  assertNoWindowsOnlyStaleHelper();
  ensureWindowsEmptyBinDirectory();
  ensureLinuxEmptyBinDirectory();

  // Direct installers ship the base Parakeet runtime (H-1); first run then
  // downloads only the model and VAD weights after explicit consent.
  await stageParakeetBaseRuntime({ buildDir: BUILD_DIR, downloadFile });
  console.log('');

  stageLegalBundle();
  writeFfmpegBinaryInfo();
  console.log('✓ Legal notices staged for installer bundling\n');

  console.log('========================================');
  console.log('Build preparation complete!');
  console.log('========================================');

  writeResourceManifest(resourceManifest);
}

if (require.main === module) {
  prepareResources().catch((error) => {
    console.error('ERROR:', error.message);
    process.exit(1);
  });
}

module.exports = {
  MACHO_CPU_TYPE_ARM64,
  WINDOWS_PE_MACHINE_AMD64,
  applyLinuxPythonBytecode,
  applyMacOSPythonBytecode,
  applyLinuxPythonTrims,
  assertMacOSPythonRuntimeImports,
  assertSpeakrsCliArchitecture,
  assertStagedSpeakrsCli,
  assertStagedSpeakrsValidateWav,
  buildDirectoryManifest,
  buildResourceManifest,
  buildSpeakrsCli,
  buildSpeakrsCliCargoArgs,
  buildMacOSSpeakrsCliVerificationCommands,
  ensureWindowsEmbeddedPythonPathConfig,
  extractTarGz,
  resolveArchiveExtractorPython,
  validateTarArchiveEntries,
  installPinnedPipWheel,
  buildMacOSHelperVerificationCommands,
  buildMacOSPythonWheelhouseCommands,
  resolvePrebuiltSpeakrsCliBinary,
  resolvePrebuiltSwiftHelperBinary,
  buildWindowsPythonInstallArgs,
  applyWindowsPythonTrims,
  macOSHelperEntitlementsIncludeInherit,
  getSpeakrsCargoFeatures,
  getSpeakrsCargoTargetTriple,
  getSpeakrsResourceManifestTarget,
  isSpeakrsPackagingSupported,
  getSpeakrsCliBinaryName,
  getChangedResourceDirectories,
  getStaleResourceDirectories,
  ensureWindowsEmptyBinDirectory,
  listFilesRecursively,
  manifestsMatch,
  prepareResources,
  prunePackagedPip,
  downloadFile,
  readElfMachine,
  readMachOCpuType,
  readWindowsPeMachine,
  isLinuxX64ElfExecutableFileOutput,
  resolveCargoExecutable,
  resolveCargoTargetDir,
  resolveSpeakrsCliCargoOutputPath,
  stageLegalBundle,
  stageFfmpegSourceArchive,
  stageSpeakrsValidateWav,
  writeSpeakrsPackagedIntegrityManifest,
  writeFfmpegBinaryInfo,
  writeFfmpegComplianceManifest,
  verifyMacOSHelperSignature,
  verifyMacOSSpeakrsCliSignature,
  SPEAKRS_VALIDATE_WAV_NAME,
  SPEAKRS_VALIDATE_WAV_SOURCE,
};
