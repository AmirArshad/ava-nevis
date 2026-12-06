(function initGpuSettingsHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.gpuSettingsHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildGpuSettingsHelpers() {
  function isGpuRuntimeActionBusyError(error) {
    const message = String(error && error.message ? error.message : '').toUpperCase();
    return message.includes('GPU_RUNTIME_ACTION_BUSY')
      || message.includes('GPU_RUNTIME_COMPUTE_BUSY')
      || message.includes('MODEL_DOWNLOAD_COMPUTE_BUSY')
      || message.includes('ALREADY IN PROGRESS')
      || message.includes('WAIT FOR TRANSCRIPTION TO FINISH BEFORE')
      || message.includes('QUEUED FOR TRANSCRIPTION');
  }

  /**
   * Prefer the main-process N-queued message for compute-busy codes; use the
   * generic "another GPU setup" copy only for true overlapping GPU installs.
   */
  function formatGpuRuntimeBusyAlertMessage(error) {
    const message = String(error && error.message ? error.message : '').trim();
    const code = String(error && error.code ? error.code : '').toUpperCase();
    const upper = message.toUpperCase();
    if (
      code === 'GPU_RUNTIME_COMPUTE_BUSY'
      || code === 'MODEL_DOWNLOAD_COMPUTE_BUSY'
      || upper.includes('GPU_RUNTIME_COMPUTE_BUSY')
      || upper.includes('MODEL_DOWNLOAD_COMPUTE_BUSY')
      || upper.includes('QUEUED FOR TRANSCRIPTION')
    ) {
      return message || 'Local AI work is still running. Finish or cancel it before continuing.';
    }
    return (
      'Another GPU setup operation is already running.\n\n'
      + 'Please wait for it to finish and then try again.'
    );
  }

  function resolveGpuSettingsSurface(platform, arch) {
    if (platform === 'darwin') {
      return arch === 'arm64' ? 'macos-metal' : 'macos-intel-cpu';
    }
    if (platform === 'win32') {
      return 'windows-cuda';
    }
    return 'unsupported';
  }

  function isLinuxCudaSettingsOffered(platform, cudaInfo) {
    return platform === 'linux'
      && Boolean(cudaInfo)
      && typeof cudaInfo.statusCode === 'string'
      && cudaInfo.statusCode.trim() !== ''
      && cudaInfo.statusCode !== 'unsupportedPlatform';
  }

  function isCudaRuntimeSettingsSurface(platform, cudaInfo) {
    return platform === 'win32' || isLinuxCudaSettingsOffered(platform, cudaInfo);
  }

  function getUnsupportedGpuSettingsCopy(platform) {
    if (platform === 'linux') {
      return {
        description: 'No NVIDIA GPU was detected. Transcription uses CPU. Optional CUDA 12 setup appears when an NVIDIA GPU is available (tested on CachyOS x86_64 with an RTX 4070; other NVIDIA Linux setups are best-effort).',
        statusLabel: 'CPU transcription',
        diagnostics: 'Linux CUDA is opt-in. Uninstalling returns transcription to CPU.',
      };
    }
    return {
      description: 'GPU acceleration is not supported on this platform.',
      statusLabel: 'Unsupported',
      diagnostics: 'No GPU runtime is configured for this operating system.',
    };
  }

  function getLinuxCudaSettingsDescription() {
    return 'Optional CUDA 12 acceleration for faster NVIDIA GPU transcription. Tested on CachyOS x86_64 with an NVIDIA RTX 4070; other NVIDIA Linux setups are best-effort. Transcription uses CPU until installed, and returns to CPU if you uninstall.';
  }

  function getLinuxCudaBrokenRuntimeCopy() {
    return ' Transcription stays on this CUDA install until you repair it or uninstall to return to CPU.';
  }

  function getLinuxCudaUninstallConfirmSuffix() {
    return 'Transcription will return to CPU.\n\n';
  }

  function hasLinuxManagedCudaRuntime(cudaInfo) {
    return Boolean(cudaInfo && cudaInfo.managedRuntimePresent === true);
  }

  function isLinuxManagedCudaRuntimeBroken(cudaInfo) {
    return hasLinuxManagedCudaRuntime(cudaInfo) && cudaInfo.installed !== true;
  }

  /**
   * Uninstall stays reachable whenever a Linux managed tree exists, including
   * corrupt/incomplete installs and leftover trees after the GPU disappears.
   * Windows keeps the action available for an incompatible generation too.
   */
  function shouldShowGpuUninstallButton(platform, cudaInfo) {
    if (platform === 'linux' || platform === 'win32') {
      return hasLinuxManagedCudaRuntime(cudaInfo);
    }
    return Boolean(cudaInfo && cudaInfo.installed === true);
  }

  function shouldShowGpuInstallOrRepairButton(cudaInfo) {
    return Boolean(cudaInfo) && cudaInfo.installed !== true;
  }

  function shouldUseGpuRepairButton(platform, cudaInfo) {
    if (!cudaInfo || cudaInfo.installed === true) {
      return false;
    }
    if (cudaInfo.repairRecommendedAfterQuit === true) {
      return true;
    }
    const statusCode = String(cudaInfo.statusCode || '').trim();
    if (statusCode === 'unsupportedRuntimeMajor') {
      return true;
    }
    return isCudaRuntimeSettingsSurface(platform, cudaInfo) && isLinuxManagedCudaRuntimeBroken(cudaInfo);
  }

  function shouldShowGpuHomeCta({ platform, gpuInfo, cudaInfo, distributionMode = null }) {
    if ((distributionMode && distributionMode.isStoreBuild === true) || (cudaInfo && cudaInfo.windowsCudaMode === 'system')) {
      return false;
    }
    return isCudaRuntimeSettingsSurface(platform, cudaInfo)
      && Boolean(gpuInfo && gpuInfo.hasGPU)
      && Boolean(cudaInfo)
      && cudaInfo.installed !== true;
  }

  function buildGpuHomeCtaCopy({ platform, gpuInfo, cudaInfo } = {}) {
    const gpuName = (gpuInfo && typeof gpuInfo.gpuName === 'string' && gpuInfo.gpuName.trim())
      ? gpuInfo.gpuName.trim()
      : 'NVIDIA GPU';
    const statusCode = String((cudaInfo && cudaInfo.statusCode) || '').trim();
    if (statusCode === 'unsupportedRuntimeMajor' || shouldUseGpuRepairButton(platform, cudaInfo)) {
      return {
        title: 'Repair GPU runtime compatibility',
        subtitle: statusCode === 'unsupportedRuntimeMajor'
          ? `${gpuName} detected — keep newer CUDA for other apps and add AvaNevis-compatible runtime libraries`
          : `${gpuName} detected — repair the managed CUDA runtime or uninstall to return to CPU`,
        ariaLabel: 'Repair GPU runtime compatibility',
        tooltip: 'Repair AvaNevis managed CUDA 12 runtime libraries',
      };
    }
    return {
      title: 'Set up AvaNevis GPU runtime',
      subtitle: `${gpuName} detected — add AvaNevis's managed CUDA 12 libraries for faster Whisper transcription`,
      ariaLabel: 'Set up AvaNevis GPU runtime for faster Whisper transcription',
      tooltip: "Install AvaNevis's managed CUDA 12 libraries for faster Whisper transcription",
    };
  }

  function shouldShowCudaRuntimeWarning({ platform, gpuInfo, cudaInfo, distributionMode = null }) {
    if ((distributionMode && distributionMode.isStoreBuild === true) || (cudaInfo && cudaInfo.windowsCudaMode === 'system')) {
      return false;
    }
    if (!isCudaRuntimeSettingsSurface(platform, cudaInfo) || !cudaInfo) {
      return false;
    }
    if (isLinuxManagedCudaRuntimeBroken(cudaInfo)) {
      return true;
    }
    if (!gpuInfo || !gpuInfo.hasGPU) {
      return false;
    }
    const statusCode = String(cudaInfo.statusCode || '').trim();
    if (cudaInfo.repairRecommendedAfterQuit === true || statusCode === 'unsupportedRuntimeMajor') {
      return true;
    }
    // Opt-in managed CUDA is not installed yet on a fresh direct install; avoid
    // flashing a "runtime issue" warning alongside the Home setup CTA.
    if (cudaInfo.managedRuntimePresent === false) {
      return false;
    }
    return Boolean(cudaInfo.deviceAvailable && cudaInfo.runtimeLoadable === false);
  }

  return {
    isGpuRuntimeActionBusyError,
    formatGpuRuntimeBusyAlertMessage,
    resolveGpuSettingsSurface,
    isLinuxCudaSettingsOffered,
    isCudaRuntimeSettingsSurface,
    getUnsupportedGpuSettingsCopy,
    getLinuxCudaSettingsDescription,
    getLinuxCudaBrokenRuntimeCopy,
    getLinuxCudaUninstallConfirmSuffix,
    hasLinuxManagedCudaRuntime,
    isLinuxManagedCudaRuntimeBroken,
    shouldShowGpuUninstallButton,
    shouldShowGpuInstallOrRepairButton,
    shouldUseGpuRepairButton,
    shouldShowGpuHomeCta,
    buildGpuHomeCtaCopy,
    shouldShowCudaRuntimeWarning,
  };
}));
