'use strict';

const path = require('path');

const CUDA_RUNTIME_PROFILES = Object.freeze({
  cuda12: Object.freeze({
    id: 'cuda12',
    label: 'CUDA 12 runtime',
    supported: true,
    pipPackages: Object.freeze(['nvidia-cublas-cu12', 'nvidia-cudnn-cu12']),
    requiredDlls: Object.freeze(['cublas64_12.dll', 'cublasLt64_12.dll', 'cudnn64_9.dll']),
    requiredSharedLibraries: Object.freeze(['libcublas.so.12', 'libcublasLt.so.12', 'libcudnn.so.9']),
    expectedDllPrefixes: Object.freeze(['cublas64_12', 'cublaslt64_12', 'cudnn64_9']),
    expectedSharedLibraryPrefixes: Object.freeze(['libcublas.so.12', 'libcublaslt.so.12', 'libcudnn.so.9']),
  }),
  cuda13: Object.freeze({
    id: 'cuda13',
    label: 'CUDA 13 runtime',
    supported: false,
    pipPackages: Object.freeze(['nvidia-cublas', 'nvidia-cudnn-cu13']),
    requiredDlls: Object.freeze(['cublas64_13.dll', 'cublasLt64_13.dll', 'cudnn64_9.dll']),
    requiredSharedLibraries: Object.freeze(['libcublas.so.13', 'libcublasLt.so.13', 'libcudnn.so.9']),
    expectedDllPrefixes: Object.freeze(['cublas64_13', 'cublaslt64_13']),
    expectedSharedLibraryPrefixes: Object.freeze(['libcublas.so.13', 'libcublaslt.so.13']),
  }),
});
const SUPPORTED_TRANSCRIPTION_CUDA_PROFILE_IDS = Object.freeze(['cuda12']);
const DEFAULT_TRANSCRIPTION_CUDA_PROFILE_ID = SUPPORTED_TRANSCRIPTION_CUDA_PROFILE_IDS[0];
const GPU_RUNTIME_ACTION_TIMEOUT_MS = 60 * 60 * 1000;
function parsePythonVersion(output) {
  const match = String(output || '').match(/Python\s+(\d+)\.(\d+)\.(\d+)/i);
  if (!match) {
    return null;
  }

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    version: `${match[1]}.${match[2]}.${match[3]}`,
  };
}

function isSupportedCudaInstallPythonVersion(versionInfo) {
  return Boolean(versionInfo && versionInfo.major === 3 && versionInfo.minor === 13);
}

function getUnsupportedPlatformCudaProbeError(platform = process.platform) {
  if (platform === 'linux') {
    return 'CUDA is not available on Linux in this version. Transcription uses the bundled Parakeet v3 CPU runtime.';
  }
  if (platform === 'win32') {
    return 'AvaNevis no longer installs a separate CUDA runtime on Windows. Parakeet GPU transcription has its own setup in Settings > Transcription.';
  }
  return 'CUDA runtime checks are not available on this platform.';
}

function buildUnsupportedPlatformCudaStatus(platform = process.platform) {
  return {
    installed: false,
    deviceAvailable: false,
    runtimeLoadable: false,
    missingLibraries: [],
    runtime: 'cuda',
    statusCode: 'unsupportedPlatform',
    supportedProfiles: [],
    unsupportedDetectedProfiles: [],
    recommendedInstallProfile: null,
    error: getUnsupportedPlatformCudaProbeError(platform),
  };
}

function buildUnsupportedCudaPythonMessage(versionOutput) {
  const versionInfo = parsePythonVersion(versionOutput);
  const version = versionInfo ? versionInfo.version : String(versionOutput || '').trim() || 'unknown';
  return [
    `GPU acceleration setup requires AvaNevis' supported Python 3.13 runtime, but the current runtime is Python ${version}.`,
    'Start dev mode from a Python 3.13 virtual environment, set AVANEVIS_PYTHON to a Python 3.13 executable, or install Python 3.13 so the Windows py launcher can resolve py -3.13.',
  ].join(' ');
}

function getManagedLinuxCudaRuntimeTarget(userDataPath = '') {
  const {
    isLinuxRuntimeAbsolutePath,
    joinLinuxRuntimePath,
  } = require('./linux-cuda-runtime-helpers');
  if (!userDataPath || !isLinuxRuntimeAbsolutePath(userDataPath)) {
    throw new Error('CUDA runtime userData path must be an absolute path.');
  }
  return joinLinuxRuntimePath(userDataPath, 'ai-addons', 'cuda', 'python');
}

function getManagedLinuxCudaLibraryDirs(managedRoot = '') {
  const {
    isLinuxRuntimeAbsolutePath,
    joinLinuxRuntimePath,
  } = require('./linux-cuda-runtime-helpers');
  if (!managedRoot || !isLinuxRuntimeAbsolutePath(managedRoot)) {
    throw new Error('Managed CUDA runtime root must be an absolute path.');
  }
  return [
    joinLinuxRuntimePath(managedRoot, 'nvidia', 'cublas', 'lib'),
    joinLinuxRuntimePath(managedRoot, 'nvidia', 'cudnn', 'lib'),
  ];
}

function buildManagedLinuxCudaLibraryPath(options = {}) {
  const {
    buildContainedLinuxCudaLibraryPath,
  } = require('./linux-cuda-runtime-helpers');
  // Inherited LD_LIBRARY_PATH is intentionally ignored. Hostile or stale
  // loader paths must not ride along with the managed runtime.
  return buildContainedLinuxCudaLibraryPath({
    managedRoot: options.managedRoot,
    libraryDirs: options.libraryDirs,
    driverLibraryDirs: options.driverLibraryDirs || [],
    fsModule: options.fsModule,
  });
}

function getCudaRuntimeProfile(profileId = DEFAULT_TRANSCRIPTION_CUDA_PROFILE_ID) {
  return CUDA_RUNTIME_PROFILES[profileId] || null;
}

function getCudaRuntimeProfiles() {
  return Object.values(CUDA_RUNTIME_PROFILES);
}

function getSupportedTranscriptionCudaProfileIds() {
  return [...SUPPORTED_TRANSCRIPTION_CUDA_PROFILE_IDS];
}

function getRequiredCudaRuntimeLibraries(profileId = DEFAULT_TRANSCRIPTION_CUDA_PROFILE_ID, { platform = process.platform } = {}) {
  const profile = getCudaRuntimeProfile(profileId);
  if (!profile) return [];
  if (platform === 'linux') {
    const { getLinuxCudaProbeLibraryFileNames } = require('./linux-cuda-runtime-catalog');
    return getLinuxCudaProbeLibraryFileNames();
  }
  return [...profile.requiredDlls];
}

function getTranscriptionCudaPackages(profileId = DEFAULT_TRANSCRIPTION_CUDA_PROFILE_ID) {
  const profile = getCudaRuntimeProfile(profileId);
  return profile ? [...profile.pipPackages] : [];
}

function classifyCudaProbeStatus({
  deviceAvailable = false,
  runtimeLoadable = false,
  missingLibraries = [],
  unsupportedDetectedProfiles = [],
} = {}) {
  if (deviceAvailable && runtimeLoadable) {
    return 'ready';
  }
  if (unsupportedDetectedProfiles.length > 0) {
    return 'unsupportedRuntimeMajor';
  }
  if (deviceAvailable && missingLibraries.length > 0) {
    return 'missingLibraries';
  }
  if (!deviceAvailable) {
    return 'deviceUnavailable';
  }
  return 'runtimeUnavailable';
}

function resolveCudaInstalledProfile({ matchedProfile = '', installedProfile = '', unsupportedDetectedProfiles = [] } = {}) {
  if (matchedProfile) {
    return matchedProfile;
  }
  if (installedProfile) {
    return installedProfile;
  }
  return unsupportedDetectedProfiles[0] || '';
}

function cudaStatusNeedsGpuRuntimeEnsure(status = {}) {
  if (!status || status.installed) {
    return false;
  }
  const statusCode = String(status.statusCode || '').trim();
  if (statusCode === 'unsupportedPlatform' || statusCode === 'probeError' || statusCode === 'deviceUnavailable') {
    return false;
  }
  return statusCode === 'missingLibraries'
    || statusCode === 'unsupportedRuntimeMajor'
    || statusCode === 'runtimeUnavailable'
    || statusCode === 'runtimeIntegrityFailed';
}

function selectGpuInstallModeForCudaStatus(status = {}, { forceRepair = false } = {}) {
  if (forceRepair) {
    return 'repair';
  }
  const statusCode = String(status.statusCode || '').trim();
  if (statusCode === 'unsupportedRuntimeMajor' || statusCode === 'missingLibraries' || statusCode === 'runtimeIntegrityFailed') {
    return 'repair';
  }
  return 'install';
}

function getGpuRuntimeEnsurePlan(status = {}, { forceRepair = false, skipInstallIfReady = true } = {}) {
  if (status && status.installed && skipInstallIfReady && !forceRepair) {
    return {
      action: 'none',
      shouldInstall: false,
      success: true,
      message: 'CUDA runtime is already installed and loadable.',
    };
  }

  if (status && status.installed) {
    return {
      action: 'repair',
      shouldInstall: true,
      success: false,
      message: 'CUDA runtime is already loadable; forcing a repair reinstall.',
    };
  }

  if (!cudaStatusNeedsGpuRuntimeEnsure(status)) {
    return {
      action: 'none',
      shouldInstall: false,
      success: false,
      message: `GPU runtime is not ready (${status && status.statusCode ? status.statusCode : 'unknown'}).`,
    };
  }

  const action = selectGpuInstallModeForCudaStatus(status, { forceRepair });
  return {
    action,
    shouldInstall: true,
    success: false,
    message: action === 'repair'
      ? 'GPU runtime requires a repair reinstall.'
      : 'GPU runtime libraries need to be installed.',
  };
}

module.exports = {
  CUDA_RUNTIME_PROFILES,
  getCudaRuntimeProfile,
  getCudaRuntimeProfiles,
  getSupportedTranscriptionCudaProfileIds,
  getRequiredCudaRuntimeLibraries,
  getTranscriptionCudaPackages,
  buildUnsupportedCudaPythonMessage,
  buildUnsupportedPlatformCudaStatus,
  getUnsupportedPlatformCudaProbeError,
  getManagedLinuxCudaRuntimeTarget,
  getManagedLinuxCudaLibraryDirs,
  buildManagedLinuxCudaLibraryPath,
  classifyCudaProbeStatus,
  resolveCudaInstalledProfile,
  cudaStatusNeedsGpuRuntimeEnsure,
  selectGpuInstallModeForCudaStatus,
  getGpuRuntimeEnsurePlan,
  isSupportedCudaInstallPythonVersion,
  parsePythonVersion,
  GPU_RUNTIME_ACTION_TIMEOUT_MS,
};
