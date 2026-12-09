(function initGpuSettingsHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(() => require('./gpu-status-helpers'));
    return;
  }

  root.gpuSettingsHelpers = factory(() => root.gpuStatusHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildGpuSettingsHelpers(getGpuStatusHelpers) {
  const FALLBACK_NVIDIA_URLS = Object.freeze({
    cudaToolkit: 'https://developer.nvidia.com/cuda-downloads',
    cuda12Archive: 'https://developer.nvidia.com/cuda-toolkit-archive',
    cudnn: 'https://developer.nvidia.com/cudnn-downloads',
    nvidiaDrivers: 'https://www.nvidia.com/drivers',
  });

  function getNvidiaUrls() {
    const mod = typeof getGpuStatusHelpers === 'function' ? getGpuStatusHelpers() : null;
    return (mod && mod.STORE_NVIDIA_URLS) || FALLBACK_NVIDIA_URLS;
  }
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

  function buildDirectGpuSettingsGuidance({ platform = '', arch = '', gpuInfo = null, cudaInfo = null } = {}) {
    const urls = getNvidiaUrls();
    const driverLink = { label: 'Download NVIDIA Drivers', url: urls.nvidiaDrivers };
    const cuda12Link = { label: 'CUDA 12 Toolkit Archive', url: urls.cuda12Archive };

    if (platform === 'darwin') {
      if (arch === 'arm64') {
        return {
          description: 'Apple Silicon Metal, MLX, and CoreML acceleration is built in for Whisper, Parakeet, Speaker ID, and Summaries & Chat. No NVIDIA driver or CUDA setup is needed.',
          statusLabel: 'Apple Silicon (Built-in)',
          guidanceTitle: '',
          guidanceBody: '',
          links: [],
        };
      }
      return {
        description: 'Intel Macs run in CPU-only mode. Apple Silicon is required for Metal, MLX, and CoreML acceleration.',
        statusLabel: 'CPU Only',
        guidanceTitle: 'CPU-only mode on Intel Mac',
        guidanceBody: 'Recording and CPU transcription work normally. Apple Silicon is required for Metal, MLX, and CoreML acceleration.',
        links: [],
      };
    }

    if (platform === 'win32') {
      const hasGpu = Boolean(gpuInfo && gpuInfo.hasGPU);
      const gpuName = (gpuInfo && typeof gpuInfo.gpuName === 'string' && gpuInfo.gpuName.trim())
        ? gpuInfo.gpuName.trim()
        : 'NVIDIA GPU';
      const cudaInstalled = Boolean(cudaInfo && cudaInfo.installed === true);
      const needsRepair = shouldUseGpuRepairButton('win32', cudaInfo);
      const statusCode = String((cudaInfo && cudaInfo.statusCode) || '').trim();

      if (!hasGpu) {
        return {
          description: 'No NVIDIA GPU or driver was detected. Whisper uses CPU transcription and Parakeet ONNX CPU (int8) works without a GPU. Speaker ID and Summaries & Chat require an NVIDIA GPU and driver.',
          statusLabel: 'CPU Only',
          guidanceTitle: 'NVIDIA GPU and driver required for GPU features',
          guidanceBody: "Install or update your NVIDIA driver to enable Speaker ID (driver-only, no CUDA Toolkit required), Summaries & Chat, and AvaNevis's managed CUDA 12 runtime for faster Whisper GPU transcription.",
          links: [driverLink],
        };
      }

      if (cudaInstalled) {
        return {
          description: `${gpuName} detected with AvaNevis's managed CUDA 12 runtime installed. Whisper GPU, Parakeet, Speaker ID (driver-only), and Summaries & Chat are ready — no system CUDA Toolkit install is required.`,
          statusLabel: 'GPU Ready',
          guidanceTitle: '',
          guidanceBody: '',
          links: [],
        };
      }

      if (needsRepair) {
        return {
          description: `${gpuName} detected. AvaNevis's managed CUDA 12 runtime needs repair for Whisper GPU transcription (no system CUDA Toolkit install is required). Speaker ID uses your NVIDIA driver directly.`,
          statusLabel: 'Repair Needed',
          guidanceTitle: statusCode === 'unsupportedRuntimeMajor'
            ? "Repair AvaNevis's managed CUDA 12 compatibility"
            : "Repair AvaNevis's managed CUDA 12 runtime",
          guidanceBody: "Repair AvaNevis's managed CUDA 12 runtime in Settings or uninstall it to return Whisper to CPU. If your NVIDIA driver is outdated, update it from NVIDIA.",
          links: [driverLink],
        };
      }

      return {
        description: `${gpuName} detected. Install AvaNevis's managed CUDA 12 runtime for faster Whisper GPU transcription (no system CUDA Toolkit install is required). Speaker ID uses your NVIDIA driver directly, and Parakeet ONNX CPU (int8) works without CUDA.`,
        statusLabel: 'Setup Available',
        guidanceTitle: "Set up AvaNevis's managed CUDA 12 runtime",
        guidanceBody: "Install AvaNevis's managed CUDA 12 runtime for faster Whisper GPU transcription — no system CUDA Toolkit or cuDNN install is required.",
        links: [],
      };
    }

    if (platform === 'linux') {
      const hasGpu = Boolean(gpuInfo && gpuInfo.hasGPU);
      const gpuName = (gpuInfo && typeof gpuInfo.gpuName === 'string' && gpuInfo.gpuName.trim())
        ? gpuInfo.gpuName.trim()
        : 'NVIDIA GPU';
      const cudaInstalled = Boolean(cudaInfo && cudaInfo.installed === true);
      const needsRepair = isLinuxManagedCudaRuntimeBroken(cudaInfo);

      if (!hasGpu) {
        const unsupported = getUnsupportedGpuSettingsCopy('linux');
        return {
          description: unsupported.description,
          statusLabel: unsupported.statusLabel,
          guidanceTitle: 'NVIDIA GPU and driver required for CUDA features',
          guidanceBody: 'Whisper and Parakeet ONNX CPU (int8) work on CPU without a GPU. Speaker ID (CUDA-only) and Summaries & Chat require an NVIDIA GPU, driver, and CUDA 12.',
          links: [driverLink, cuda12Link],
        };
      }

      if (cudaInstalled) {
        return {
          description: `${gpuName} detected with AvaNevis's managed CUDA 12 runtime installed. Whisper GPU, Parakeet GPU, Speaker ID (CUDA-only), and Summaries & Chat can use CUDA 12. Uninstalling returns Whisper to CPU.`,
          statusLabel: 'CUDA 12 Ready',
          guidanceTitle: '',
          guidanceBody: '',
          links: [],
        };
      }

      if (needsRepair) {
        return {
          description: `${getLinuxCudaSettingsDescription()}${getLinuxCudaBrokenRuntimeCopy()}`,
          statusLabel: 'Repair Needed',
          guidanceTitle: "Repair AvaNevis's managed CUDA 12 runtime",
          guidanceBody: 'Repair the managed CUDA 12 runtime for Whisper GPU, Speaker ID (CUDA-only), and Summaries & Chat, or uninstall to return Whisper to CPU. Ensure your NVIDIA driver supports CUDA 12.',
          links: [driverLink, cuda12Link],
        };
      }

      return {
        description: getLinuxCudaSettingsDescription(),
        statusLabel: 'CPU transcription',
        guidanceTitle: "Optional: Set up AvaNevis's managed CUDA 12 runtime",
        guidanceBody: "Whisper and Parakeet ONNX CPU (int8) work on CPU. Install AvaNevis's managed CUDA 12 runtime to accelerate Whisper and unlock CUDA-only Speaker ID and Summaries & Chat.",
        links: [driverLink],
      };
    }

    const fallback = getUnsupportedGpuSettingsCopy(platform);
    return {
      description: fallback.description,
      statusLabel: fallback.statusLabel,
      guidanceTitle: '',
      guidanceBody: fallback.diagnostics,
      links: [],
    };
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
    buildDirectGpuSettingsGuidance,
  };
}));
