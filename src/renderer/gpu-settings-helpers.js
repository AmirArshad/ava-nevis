(function initGpuSettingsHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(() => require('./gpu-status-helpers'), () => require('./cuda-migration-helpers'));
    return;
  }

  root.gpuSettingsHelpers = factory(() => root.gpuStatusHelpers, () => root.cudaMigrationHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildGpuSettingsHelpers(getGpuStatusHelpers, getCudaMigrationHelpers) {
  const FALLBACK_NVIDIA_URLS = Object.freeze({
    cudaToolkit: 'https://developer.nvidia.com/cuda-downloads',
    cuda12Archive: 'https://developer.nvidia.com/cuda-toolkit-archive',
    cudnn: 'https://developer.nvidia.com/cudnn-downloads',
    nvidiaDrivers: 'https://www.nvidia.com/drivers',
  });

  const LINUX_SPEAKER_ID_MIN_DRIVER = '525.60.13';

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
      return 'windows-driver';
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

  // AvaNevis installs no CUDA runtime on any platform (Windows since H-4, Linux
  // since H-7). The only CUDA runtime surface left is a leftover Linux managed
  // CUDA 12 tree from an earlier version, which Settings can uninstall.
  function isCudaRuntimeSettingsSurface(platform, cudaInfo) {
    return isLinuxCudaSettingsOffered(platform, cudaInfo) && hasLinuxManagedCudaRuntime(cudaInfo);
  }

  function getUnsupportedGpuSettingsCopy(platform) {
    if (platform === 'linux') {
      return {
        description: 'No NVIDIA GPU was detected. Transcription can use the CPU (int8). Speaker Identification and Summaries & Chat need an NVIDIA GPU and driver (tested on CachyOS x86_64 with an RTX 4070; other NVIDIA Linux setups are best-effort).',
        statusLabel: 'CPU transcription',
        diagnostics: 'Speaker Identification and Summaries & Chat need an NVIDIA GPU and driver; transcription does not.',
      };
    }
    return {
      description: 'GPU acceleration is not supported on this platform.',
      statusLabel: 'Unsupported',
      diagnostics: 'No GPU runtime is configured for this operating system.',
    };
  }

  function getLinuxCudaSettingsDescription() {
    return 'Speaker Identification uses your NVIDIA driver directly. Summaries & Chat requires a CUDA 13-capable NVIDIA driver, and Parakeet v3 GPU transcription has its own setup in Settings > Transcription. Tested on CachyOS x86_64 with an NVIDIA RTX 4070; other NVIDIA Linux setups are best-effort.';
  }

  function getLinuxLegacyCudaRuntimeCopy() {
    return 'Speaker Identification does not use it. Older Summaries & Chat installations may still need it. First, run Repair in Summaries & Chat to move them to CUDA 13. You can then uninstall the older runtime here.';
  }

  function getLinuxCudaUninstallConfirmSuffix() {
    return 'Speaker Identification does not use it. Summaries & Chat models set up before this version that still need it stop working until you run Repair in Summaries & Chat. Transcription is not affected.\n\n';
  }

  function hasLinuxManagedCudaRuntime(cudaInfo) {
    return Boolean(cudaInfo && cudaInfo.managedRuntimePresent === true);
  }

  /**
   * Uninstall stays reachable whenever a Linux managed tree exists, including
   * corrupt/incomplete installs and leftover trees after the GPU disappears.
   * Windows has no managed runtime to uninstall; startup cleanup removes any
   * leftover one.
   */
  function shouldShowGpuUninstallButton(platform, cudaInfo) {
    if (platform === 'linux') {
      return hasLinuxManagedCudaRuntime(cudaInfo);
    }
    if (platform === 'win32') {
      return false;
    }
    return Boolean(cudaInfo && cudaInfo.installed === true);
  }

  function extractMinimumDriverVersion(entries, fallbackVersion) {
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.minDriverVersion === 'string' && entry.minDriverVersion.trim()) {
        return entry.minDriverVersion.trim();
      }
      for (const text of [entry.reason, entry.guidance]) {
        if (typeof text !== 'string' || !text) continue;
        const match = text.match(/(?:to|older than|requires?(?:\s+NVIDIA)?\s+driver|minimum|>=)\s+(\d{3}\.\d{2}(?:\.\d+)?)/i)
          || text.match(/\b(\d{3}\.\d{2}(?:\.\d+)?)\s*(?:\+|or newer)/i);
        if (match && match[1]) {
          return match[1];
        }
      }
    }
    return fallbackVersion;
  }

  /** For an NVIDIA GPU, or the driver of a known one, that could not be read. That is not the same as none. */
  function buildUncheckedGpuGuidance(probeError, gpuName = '') {
    return {
      description: `${gpuName ? `${gpuName} detected, but its driver could not be checked.` : 'The check of the NVIDIA GPU did not work.'} Recording and CPU (int8) transcription do not need one.`,
      statusLabel: 'Could not check',
      guidanceTitle: `Could not check the NVIDIA ${gpuName ? 'driver' : 'GPU'}`,
      guidanceBody: `${probeError} Select Re-check to try again.`,
      links: [],
      canRecheck: true,
    };
  }

  function buildDirectGpuSettingsGuidance({ platform = '', arch = '', gpuInfo = null, cudaInfo = null, systemCuda = null } = {}) {
    const urls = getNvidiaUrls();
    const driverLink = { label: 'Download NVIDIA drivers', url: urls.nvidiaDrivers };

    if (platform === 'darwin') {
      if (arch === 'arm64') {
        return {
          description: 'Apple Silicon Metal, MLX, and CoreML acceleration is built in for Parakeet v3, Speaker Identification, and Summaries & Chat. No NVIDIA driver or CUDA setup is needed.',
          statusLabel: 'Apple Silicon (Built-in)',
          guidanceTitle: '',
          guidanceBody: '',
          links: [],
        };
      }
      return {
        description: 'Apple Silicon (arm64) is required on macOS for Parakeet v3 transcription, Speaker Identification, and Summaries & Chat. Intel Macs are not supported.',
        statusLabel: 'Apple Silicon required',
        guidanceTitle: 'Apple Silicon required on macOS',
        guidanceBody: 'Apple Silicon (arm64) is required for Metal, MLX, and CoreML acceleration and Parakeet v3 transcription on macOS.',
        links: [],
      };
    }

    if (platform === 'win32') {
      const hasGpu = Boolean(gpuInfo && gpuInfo.hasGPU);
      const gpuName = (gpuInfo && typeof gpuInfo.gpuName === 'string' && gpuInfo.gpuName.trim())
        ? gpuInfo.gpuName.trim()
        : 'NVIDIA GPU';
      const effectiveSystemCuda = systemCuda || (gpuInfo && gpuInfo.systemCuda) || null;
      const detectedDriver = effectiveSystemCuda && effectiveSystemCuda.driver ? effectiveSystemCuda.driver : null;
      const computeCap = (gpuInfo && gpuInfo.computeCapability) || (detectedDriver && detectedDriver.computeCapability) || null;
      const isUnsupportedGpu = hasGpu && computeCap != null && computeCap !== '' && Number(computeCap) < 7.5;
      const sysBackends = effectiveSystemCuda && effectiveSystemCuda.backends ? effectiveSystemCuda.backends : {};
      const driverTooOld = hasGpu && (
        (sysBackends.llamaCpp && sysBackends.llamaCpp.status === 'driver_too_old')
        || (sysBackends.parakeetGpu && sysBackends.parakeetGpu.status === 'driver_too_old')
        || (sysBackends.speakrs && sysBackends.speakrs.status === 'driver_too_old')
      );

      if (!hasGpu && gpuInfo && gpuInfo.probeError) return buildUncheckedGpuGuidance(gpuInfo.probeError);

      if (!hasGpu) {
        return {
          description: 'No NVIDIA GPU or driver was detected. CPU (int8) transcription does not need a GPU. Speaker Identification and Summaries & Chat require an NVIDIA GPU and driver.',
          statusLabel: 'CPU only',
          guidanceTitle: 'NVIDIA GPU and driver required for GPU features',
          guidanceBody: 'Install or update your NVIDIA driver to enable Speaker Identification (driver-only, no CUDA Toolkit required) and Summaries & Chat. Parakeet v3 GPU transcription has its own setup in Settings > Transcription.',
          links: [driverLink],
          canRecheck: true,
        };
      }

      if (isUnsupportedGpu) {
        return {
          description: `${gpuName} is older than Turing (compute capability ${computeCap}, requires 7.5+). Recording and CPU (int8) transcription do not need a supported NVIDIA GPU.`,
          statusLabel: 'CPU only',
          guidanceTitle: 'GPU not supported by CUDA 13',
          guidanceBody: `${gpuName} is not supported by CUDA 13. Transcription can use the CPU (int8). GPU transcription, Speaker Identification, and Summaries & Chat require a Turing or newer NVIDIA GPU.`,
          links: [],
        };
      }

      if (driverTooOld) {
        const minVersion = extractMinimumDriverVersion(
          [sysBackends.parakeetGpu, sysBackends.llamaCpp],
          '580.00',
        );
        return {
          description: `${gpuName} detected, but the NVIDIA driver is too old for CUDA 13.`,
          statusLabel: 'Driver update needed',
          guidanceTitle: 'Update your NVIDIA driver',
          guidanceBody: `Install NVIDIA driver ${minVersion} or newer for CUDA 13 features, then restart AvaNevis.`,
          links: [driverLink],
          canRecheck: true,
        };
      }

      if (effectiveSystemCuda && effectiveSystemCuda.cuda13) {
        return {
          description: 'Speaker Identification uses your NVIDIA driver directly. GPU transcription and Summaries & Chat download their own CUDA 13 files when you set them up.',
          statusLabel: 'CUDA 13 Ready',
          guidanceTitle: '',
          guidanceBody: '',
          links: [],
        };
      }

      return {
        description: 'Speaker Identification uses your NVIDIA driver directly. GPU transcription (Settings > Transcription) and Summaries & Chat download their own CUDA 13 files when you set them up.',
        statusLabel: 'Driver detected',
        guidanceTitle: '',
        guidanceBody: '',
        links: [],
      };
    }

    if (platform === 'linux') {
      const hasGpu = Boolean(gpuInfo && gpuInfo.hasGPU);
      const gpuName = (gpuInfo && typeof gpuInfo.gpuName === 'string' && gpuInfo.gpuName.trim())
        ? gpuInfo.gpuName.trim()
        : 'NVIDIA GPU';
      const legacyRuntime = hasLinuxManagedCudaRuntime(cudaInfo);
      const computeCap = (gpuInfo && gpuInfo.computeCapability) || null;
      const isUnsupportedGpu = hasGpu && computeCap != null && computeCap !== '' && Number(computeCap) < 7.5;

      if (gpuInfo && gpuInfo.probeError) return buildUncheckedGpuGuidance(gpuInfo.probeError, hasGpu ? gpuName : '');

      if (!hasGpu) {
        const unsupported = getUnsupportedGpuSettingsCopy('linux');
        return {
          description: unsupported.description,
          statusLabel: unsupported.statusLabel,
          guidanceTitle: 'NVIDIA GPU and driver required for GPU features',
          guidanceBody: 'CPU (int8) transcription does not need a GPU. Speaker Identification (CUDA-only, Turing or newer) uses your NVIDIA driver directly, and Summaries & Chat requires a CUDA 13-capable NVIDIA driver.',
          links: [driverLink],
          canRecheck: true,
        };
      }

      if (isUnsupportedGpu) {
        return {
          description: `${gpuName} is older than Turing (compute capability ${computeCap}, requires 7.5+). Transcription can use the CPU (int8).`,
          statusLabel: 'CPU transcription',
          guidanceTitle: 'GPU not supported by CUDA 13',
          guidanceBody: `${gpuName} is not supported by CUDA 13. Transcription can use the CPU (int8). On Linux, Speaker Identification and Summaries & Chat require a Turing or newer NVIDIA GPU (no CPU fallback).`,
          links: [],
        };
      }

      const driverVersion = String((gpuInfo && gpuInfo.driverVersion) || (cudaInfo && cudaInfo.driverVersion) || '').trim();
      const { isDriverOlderThan, LINUX_CUDA13_MIN_DRIVER } = getCudaMigrationHelpers();
      if (isDriverOlderThan(driverVersion, LINUX_CUDA13_MIN_DRIVER)) {
        let speakerNote = 'Speaker Identification works with this GPU and driver.';
        if (isDriverOlderThan(driverVersion, LINUX_SPEAKER_ID_MIN_DRIVER)) {
          speakerNote = `Speaker Identification needs ${LINUX_SPEAKER_ID_MIN_DRIVER} or newer.`;
        } else if (!computeCap) {
          speakerNote = 'Whether this GPU supports Speaker Identification could not be checked.';
        }
        return {
          description: `${gpuName} detected, but the NVIDIA driver is too old for CUDA 13.`,
          statusLabel: 'Driver update needed',
          guidanceTitle: 'Update your NVIDIA driver',
          guidanceBody: `GPU transcription and Summaries & Chat need NVIDIA driver ${LINUX_CUDA13_MIN_DRIVER} or newer. ${speakerNote} Restart AvaNevis after the update.${legacyRuntime ? ` ${getLinuxLegacyCudaRuntimeCopy()}` : ''}`,
          links: [driverLink],
          canRecheck: true,
        };
      }

      return {
        description: `${gpuName} detected. ${getLinuxCudaSettingsDescription()}`,
        statusLabel: 'Driver detected',
        guidanceTitle: legacyRuntime ? 'Older CUDA 12 runtime still installed' : '',
        guidanceBody: legacyRuntime ? getLinuxLegacyCudaRuntimeCopy() : '',
        links: [],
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

  /**
   * For checks that can overlap: `begin()` starts one and returns whether it is still the one
   * that started last. Only that one may show its result, also when it failed.
   */
  function createNewestCheck() {
    let last = 0;
    return {
      begin() {
        last += 1;
        const own = last;
        return () => own === last;
      },
    };
  }

  return {
    createNewestCheck,
    isGpuRuntimeActionBusyError,
    formatGpuRuntimeBusyAlertMessage,
    resolveGpuSettingsSurface,
    isLinuxCudaSettingsOffered,
    isCudaRuntimeSettingsSurface,
    getUnsupportedGpuSettingsCopy,
    getLinuxCudaSettingsDescription,
    getLinuxLegacyCudaRuntimeCopy,
    getLinuxCudaUninstallConfirmSuffix,
    hasLinuxManagedCudaRuntime,
    shouldShowGpuUninstallButton,
    buildDirectGpuSettingsGuidance,
  };
}));
