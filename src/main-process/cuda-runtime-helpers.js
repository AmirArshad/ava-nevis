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
const SUPPORTED_MANAGED_CUDA_PROFILE_IDS = Object.freeze(['cuda12']);
const DEFAULT_MANAGED_CUDA_PROFILE_ID = SUPPORTED_MANAGED_CUDA_PROFILE_IDS[0];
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

function getCudaRuntimeProfile(profileId = DEFAULT_MANAGED_CUDA_PROFILE_ID) {
  return CUDA_RUNTIME_PROFILES[profileId] || null;
}

function getCudaRuntimeProfiles() {
  return Object.values(CUDA_RUNTIME_PROFILES);
}

function getSupportedManagedCudaProfileIds() {
  return [...SUPPORTED_MANAGED_CUDA_PROFILE_IDS];
}

function getRequiredCudaRuntimeLibraries(profileId = DEFAULT_MANAGED_CUDA_PROFILE_ID, { platform = process.platform } = {}) {
  const profile = getCudaRuntimeProfile(profileId);
  if (!profile) return [];
  if (platform === 'linux') {
    const { getLinuxCudaProbeLibraryFileNames } = require('./linux-cuda-runtime-catalog');
    return getLinuxCudaProbeLibraryFileNames();
  }
  return [...profile.requiredDlls];
}

function getManagedCudaPackages(profileId = DEFAULT_MANAGED_CUDA_PROFILE_ID) {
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

module.exports = {
  CUDA_RUNTIME_PROFILES,
  getCudaRuntimeProfile,
  getCudaRuntimeProfiles,
  getSupportedManagedCudaProfileIds,
  getRequiredCudaRuntimeLibraries,
  getManagedCudaPackages,
  buildUnsupportedPlatformCudaStatus,
  getUnsupportedPlatformCudaProbeError,
  getManagedLinuxCudaRuntimeTarget,
  getManagedLinuxCudaLibraryDirs,
  buildManagedLinuxCudaLibraryPath,
  classifyCudaProbeStatus,
  resolveCudaInstalledProfile,
  isSupportedCudaInstallPythonVersion,
  parsePythonVersion,
  GPU_RUNTIME_ACTION_TIMEOUT_MS,
};
