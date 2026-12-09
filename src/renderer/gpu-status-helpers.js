(function initGpuStatusHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.gpuStatusHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildGpuStatusHelpers() {
  const STORE_NVIDIA_URLS = Object.freeze({
    cudaToolkit: 'https://developer.nvidia.com/cuda-downloads',
    cuda12Archive: 'https://developer.nvidia.com/cuda-toolkit-archive',
    cudnn: 'https://developer.nvidia.com/cudnn-downloads',
    nvidiaDrivers: 'https://www.nvidia.com/drivers',
  });

  function shouldShowStoreGpuStatusPanel({ platform, distributionMode } = {}) {
    return platform === 'win32'
      && Boolean(distributionMode && distributionMode.isStoreBuild === true);
  }

  function formatDriverValue(driver) {
    if (!driver || !driver.available) {
      return 'Not detected';
    }
    const parts = [];
    if (driver.gpuName) {
      parts.push(driver.gpuName);
    }
    if (driver.driverVersion) {
      parts.push(`Driver ${driver.driverVersion}`);
    }
    if (driver.maxCudaVersion) {
      parts.push(`max CUDA ${driver.maxCudaVersion}`);
    }
    return parts.join(' · ') || 'NVIDIA driver detected';
  }

  function formatCudaToolkitValue(systemCuda) {
    const cuda12 = systemCuda && systemCuda.cuda12;
    const cuda13 = systemCuda && systemCuda.cuda13;
    if (cuda12 && cuda13) {
      return `CUDA ${cuda12.version} & CUDA ${cuda13.version}`;
    }
    if (cuda12) {
      return `CUDA ${cuda12.version}`;
    }
    if (cuda13) {
      return `CUDA ${cuda13.version} (CUDA 12 missing)`;
    }
    return 'Not detected';
  }

  function formatCudnnValue(systemCuda) {
    const cudnn9 = systemCuda && systemCuda.cudnn9;
    if (cudnn9 && cudnn9.found) {
      if (cudnn9.cudaMajor === 13) {
        return `cuDNN ${cudnn9.version || '9'} (CUDA 13 only)`;
      }
      return `cuDNN ${cudnn9.version || '9'}`;
    }
    return 'Not detected';
  }

  function mapCuda12FeatureStatus(backend, { hasDriver, fallbackLabel }) {
    if (backend && backend.ready) {
      return { statusText: 'Ready (CUDA 12 + cuDNN 9)', tone: 'success' };
    }
    const status = backend && backend.status ? backend.status : '';
    const code = backend && backend.code ? backend.code : '';
    if (!hasDriver || status === 'unavailable') {
      return { statusText: fallbackLabel, tone: 'muted' };
    }
    if (status === 'driver_too_old') {
      return { statusText: 'Driver update needed', tone: 'warning' };
    }
    if (status === 'missing_cudnn') {
      return { statusText: 'cuDNN 9 needed', tone: 'warning' };
    }
    if (status === 'incompatible_cuda_major') {
      return {
        statusText: code === 'CUDA_12_REQUIRED' ? 'CUDA 12 needed' : 'CUDA 12 + cuDNN 9 needed',
        tone: 'warning',
      };
    }
    if (status === 'missing_cuda_toolkit') {
      return {
        statusText: code === 'MISSING_CUDA_12' ? 'CUDA 12 needed' : 'CUDA 12 + cuDNN 9 needed',
        tone: 'warning',
      };
    }
    return { statusText: 'Not ready', tone: 'warning' };
  }

  function buildStoreGpuStatusViewModel(systemCuda, { isRechecking = false, recheckError = '' } = {}) {
    const errorMessage = typeof recheckError === 'string' ? recheckError.trim() : '';
    const data = systemCuda && typeof systemCuda === 'object' ? systemCuda : {};
    const driver = data.driver && typeof data.driver === 'object' ? data.driver : { available: false };
    const backends = data.backends && typeof data.backends === 'object' ? data.backends : {};
    const urls = (data.downloadUrls && typeof data.downloadUrls === 'object')
      ? data.downloadUrls
      : STORE_NVIDIA_URLS;
    const hasDriver = Boolean(driver.available);
    const overallStatus = String(data.overallStatus || (hasDriver ? 'missing_components' : 'cpu_only'));

    let badgeText = 'CPU Only';
    let badgeClass = '';
    if (isRechecking) {
      badgeText = 'Checking…';
      badgeClass = 'installing';
    } else if (overallStatus === 'ready') {
      badgeText = 'GPU Ready';
      badgeClass = 'enabled';
    } else if (overallStatus === 'partial') {
      badgeText = 'Partial GPU';
      badgeClass = 'disabled';
    } else if (overallStatus === 'driver_too_old') {
      badgeText = 'Driver Update Needed';
      badgeClass = 'disabled';
    } else if (overallStatus === 'missing_components') {
      badgeText = 'Setup Needed';
      badgeClass = 'disabled';
    }

    const description = 'Microsoft Store builds use your PC\'s installed NVIDIA driver, CUDA Toolkit, and cuDNN 9 directly. Recording and CPU transcription work on any Windows PC.';

    const driverTooOld = hasDriver && (
      (backends.speakrs && backends.speakrs.status === 'driver_too_old')
      || (backends.llamaCpp && backends.llamaCpp.status === 'driver_too_old')
      || (backends.whisperGpu && backends.whisperGpu.status === 'driver_too_old')
    );

    const hasCuda12 = Boolean(data.cuda12);
    const hasCuda13 = Boolean(data.cuda13);
    const hasCuda12Cudnn9 = Boolean(
      data.cudnn9
      && data.cudnn9.found
      && data.cudnn9.cudaMajor !== 13,
    );

    const components = [
      {
        id: 'driver',
        label: 'NVIDIA Driver',
        value: formatDriverValue(driver),
        tone: !hasDriver ? 'muted' : (driverTooOld ? 'warning' : 'success'),
      },
      {
        id: 'cudaToolkit',
        label: 'CUDA Toolkit',
        value: formatCudaToolkitValue(data),
        tone: hasCuda12
          ? (driverTooOld ? 'warning' : 'success')
          : (hasCuda13 ? 'warning' : (hasDriver ? 'warning' : 'muted')),
      },
      {
        id: 'cudnn9',
        label: 'cuDNN 9',
        value: formatCudnnValue(data),
        tone: hasCuda12Cudnn9 ? 'success' : (hasDriver ? 'warning' : 'muted'),
      },
    ];

    const speakrsReady = Boolean(backends.speakrs && backends.speakrs.ready);
    const llamaReady = Boolean(backends.llamaCpp && backends.llamaCpp.ready);
    const whisperGpuReady = Boolean(backends.whisperGpu && backends.whisperGpu.ready);
    const parakeetGpuReady = Boolean(backends.parakeetGpu && backends.parakeetGpu.ready);

    const whisperGpuStatus = mapCuda12FeatureStatus(backends.whisperGpu, {
      hasDriver,
      fallbackLabel: 'Using CPU fallback',
    });
    const parakeetGpuStatus = mapCuda12FeatureStatus(backends.parakeetGpu, {
      hasDriver,
      fallbackLabel: 'NVIDIA GPU needed',
    });

    const features = [
      {
        id: 'recordingAndCpu',
        label: 'Recording & CPU Transcription',
        ready: true,
        statusText: 'Ready',
        tone: 'success',
        detail: 'Audio recording and CPU Whisper transcription are always ready.',
      },
      {
        id: 'speakrs',
        label: 'Speaker ID',
        ready: speakrsReady,
        statusText: speakrsReady
          ? 'Ready'
          : (backends.speakrs && backends.speakrs.status === 'driver_too_old'
            ? 'Driver update needed'
            : 'NVIDIA GPU needed'),
        tone: speakrsReady ? 'success' : (hasDriver ? 'warning' : 'muted'),
        detail: (backends.speakrs && backends.speakrs.reason)
          || 'Requires an NVIDIA GPU and driver.',
      },
      {
        id: 'llamaCpp',
        label: 'Summaries & Chat',
        ready: llamaReady,
        statusText: llamaReady
          ? `Ready (CUDA ${backends.llamaCpp.cudaMajor || 12})`
          : (backends.llamaCpp?.status === 'driver_too_old'
            ? 'Driver update needed'
            : backends.llamaCpp?.code === 'MISSING_CUDA_TOOLKIT'
              ? `CUDA ${backends.llamaCpp.cudaMajor} needed`
              : (hasDriver ? 'Runtime unavailable' : 'NVIDIA GPU needed')),
        tone: llamaReady ? 'success' : (hasDriver ? 'warning' : 'muted'),
        detail: (backends.llamaCpp && backends.llamaCpp.reason)
          || 'Requires an NVIDIA GPU and CUDA Toolkit.',
      },
      {
        id: 'whisperGpu',
        label: 'GPU Transcription (Whisper)',
        ready: whisperGpuReady,
        statusText: whisperGpuStatus.statusText,
        tone: whisperGpuStatus.tone,
        detail: (backends.whisperGpu && backends.whisperGpu.reason)
          || 'Requires NVIDIA CUDA 12 Toolkit and cuDNN 9.',
      },
      {
        id: 'parakeetGpu',
        label: 'Parakeet GPU Transcription',
        ready: parakeetGpuReady,
        statusText: parakeetGpuStatus.statusText,
        tone: parakeetGpuStatus.tone,
        detail: (backends.parakeetGpu && backends.parakeetGpu.reason)
          || 'Requires NVIDIA CUDA 12 Toolkit and cuDNN 9.',
      },
    ];

    function stripTrailingRecheckPrompt(text) {
      const cleaned = typeof text === 'string' ? text.trim() : '';
      if (!cleaned) return '';
      return cleaned
        .replace(/,?\s*then\s+(?:select|click)\s+Re-check\.?$/i, '.')
        .replace(/\s+Select\s+Re-check\s+after\s+installing\.?$/i, '')
        .trim();
    }

    function buildCuda12MissingLinks() {
      const missingLinks = [];
      if (!hasCuda12) {
        missingLinks.push({ label: 'CUDA 12 Toolkit Archive', url: urls.cuda12Archive || STORE_NVIDIA_URLS.cuda12Archive });
      }
      if (!hasCuda12Cudnn9) {
        missingLinks.push({ label: 'Download cuDNN 9 (for CUDA 12)', url: urls.cudnn || STORE_NVIDIA_URLS.cudnn });
      }
      return missingLinks;
    }

    let guidance = { visible: false, title: '', body: '', links: [] };
    if (overallStatus !== 'ready') {
      if (!hasDriver) {
        guidance = {
          visible: true,
          title: 'Running in CPU mode',
          body: 'No NVIDIA GPU or driver was detected. Recording and CPU transcription work normally. Speaker ID, Summaries & Chat, and GPU transcription require an NVIDIA GPU.',
          links: [
            { label: 'Download NVIDIA Drivers', url: urls.nvidiaDrivers || STORE_NVIDIA_URLS.nvidiaDrivers },
          ],
        };
      } else if (driverTooOld) {
        guidance = {
          visible: true,
          title: 'Update your NVIDIA driver',
          body: (backends.llamaCpp && backends.llamaCpp.status === 'driver_too_old' && backends.llamaCpp.guidance)
            || (backends.whisperGpu && backends.whisperGpu.status === 'driver_too_old' && backends.whisperGpu.guidance)
            || (backends.speakrs && backends.speakrs.status === 'driver_too_old' && backends.speakrs.guidance)
            || 'Your installed NVIDIA driver is too old for the required CUDA version. Update your driver from NVIDIA, then select Re-check.',
          links: [
            { label: 'Download NVIDIA Drivers', url: urls.nvidiaDrivers || STORE_NVIDIA_URLS.nvidiaDrivers },
          ],
        };
      } else if (backends.llamaCpp?.code === 'LLAMA_CUDA_RUNTIME_UNVERIFIED') {
        const whisperLinks = !whisperGpuReady ? buildCuda12MissingLinks() : [];
        const whisperGuidance = !whisperGpuReady ? (backends.whisperGpu?.guidance || '') : '';
        const parts = [
          whisperGuidance ? stripTrailingRecheckPrompt(backends.llamaCpp.guidance) : backends.llamaCpp.guidance,
          whisperGuidance,
        ].filter(Boolean);
        guidance = {
          visible: true,
          title: 'Summaries & Chat runtime unavailable',
          body: parts.join(' '),
          links: whisperLinks,
        };
      } else if (backends.llamaCpp?.code === 'MISSING_CUDA_TOOLKIT') {
        const needsCuda13 = backends.llamaCpp.cudaMajor === 13;
        const whisperGuidance = backends.whisperGpu?.ready ? '' : (backends.whisperGpu?.guidance || '');
        let body;
        if (!needsCuda13 && !hasCuda12 && whisperGuidance) {
          body = !hasCuda12Cudnn9
            ? 'Install NVIDIA CUDA 12 Toolkit for Summaries & Chat, and add cuDNN 9 (for CUDA 12) for GPU Whisper and Parakeet, then select Re-check.'
            : 'Install NVIDIA CUDA 12 Toolkit for Summaries & Chat and GPU transcription, then select Re-check.';
        } else {
          const llamaPart = whisperGuidance
            ? stripTrailingRecheckPrompt(backends.llamaCpp.guidance)
            : backends.llamaCpp.guidance;
          const coexistenceNote = needsCuda13 && !hasCuda12
            ? 'CUDA 12 and CUDA 13 Toolkits can be installed side-by-side.'
            : '';
          body = [llamaPart, whisperGuidance, coexistenceNote].filter(Boolean).join(' ');
        }
        guidance = {
          visible: true,
          title: needsCuda13 && !hasCuda12 ? 'Install CUDA Toolkits for GPU features'
            : needsCuda13 ? 'Install CUDA 13 Toolkit for Summaries & Chat'
              : 'Install NVIDIA CUDA 12 Toolkit for GPU features',
          body,
          links: [
            ...(needsCuda13 ? [{ label: 'CUDA Toolkit Downloads (CUDA 13)', url: urls.cudaToolkit || STORE_NVIDIA_URLS.cudaToolkit }] : []),
            ...buildCuda12MissingLinks(),
          ],
        };
      } else if (hasCuda12 && !hasCuda12Cudnn9) {
        guidance = {
          visible: true,
          title: 'Install cuDNN 9 for GPU transcription',
          body: 'Speaker ID and Summaries & Chat are ready. Install NVIDIA cuDNN 9 for CUDA 12 to enable GPU Whisper and Parakeet, then select Re-check.',
          links: [
            { label: 'Download cuDNN 9 (for CUDA 12)', url: urls.cudnn || STORE_NVIDIA_URLS.cudnn },
          ],
        };
      } else if (!hasCuda12 && hasCuda13) {
        guidance = {
          visible: true,
          title: hasCuda12Cudnn9
            ? 'Install CUDA 12 Toolkit for GPU transcription'
            : 'Install CUDA 12 Toolkit and cuDNN 9 for GPU transcription',
          body: hasCuda12Cudnn9
            ? 'Speaker ID and Summaries & Chat are ready with CUDA 13. GPU Whisper and Parakeet require CUDA 12 Toolkit alongside CUDA 13. Select Re-check after installing.'
            : 'Speaker ID and Summaries & Chat are ready with CUDA 13. GPU Whisper and Parakeet require CUDA 12 Toolkit alongside CUDA 13 plus cuDNN 9 (for CUDA 12). Select Re-check after installing.',
          links: buildCuda12MissingLinks(),
        };
      } else {
        const llamaNeedsCuda13 = backends.llamaCpp?.cudaMajor === 13;
        guidance = {
          visible: true,
          title: llamaNeedsCuda13
            ? 'Install CUDA Toolkits and cuDNN 9'
            : 'Install NVIDIA CUDA 12 Toolkit and cuDNN 9',
          body: llamaNeedsCuda13
            ? 'Speaker ID is ready with your NVIDIA driver. Install CUDA 13 Toolkit for Summaries & Chat, and CUDA 12 Toolkit plus cuDNN 9 (for CUDA 12) for GPU Whisper and Parakeet. Select Re-check after installing.'
            : 'Speaker ID is ready with your NVIDIA driver. Install CUDA 12 Toolkit for Summaries & Chat, and add cuDNN 9 (for CUDA 12) for GPU Whisper and Parakeet. Select Re-check after installing.',
          links: [
            ...(llamaNeedsCuda13 ? [{ label: 'CUDA Toolkit Downloads (CUDA 13)', url: urls.cudaToolkit || STORE_NVIDIA_URLS.cudaToolkit }] : []),
            { label: 'CUDA 12 Toolkit Archive', url: urls.cuda12Archive || STORE_NVIDIA_URLS.cuda12Archive },
            { label: 'Download cuDNN 9 (for CUDA 12)', url: urls.cudnn || STORE_NVIDIA_URLS.cudnn },
          ],
        };
      }
    }

    if (!isRechecking && errorMessage) {
      guidance = {
        visible: true,
        title: 'Could not re-check NVIDIA CUDA setup',
        body: `${errorMessage} Try selecting Re-check system CUDA again.`,
        links: guidance.links || [],
      };
    }

    return {
      badgeText,
      badgeClass,
      description,
      components,
      features,
      guidance,
      recheckButtonLabel: isRechecking ? 'Re-checking…' : 'Re-check system CUDA',
      recheckDisabled: Boolean(isRechecking),
    };
  }

  function buildBackendGpuGuidance({
    backend = 'whisper',
    platform = '',
    arch = '',
    isStoreBuild = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    availability = null,
  } = {}) {
    const normalizedBackend = String(backend || 'whisper').trim().toLowerCase();
    const driverLink = { label: 'Download NVIDIA Drivers', url: STORE_NVIDIA_URLS.nvidiaDrivers };
    const cuda12Link = { label: 'CUDA 12 Toolkit Archive', url: STORE_NVIDIA_URLS.cuda12Archive };
    const cuda13Link = { label: 'CUDA Toolkit Downloads (CUDA 13)', url: STORE_NVIDIA_URLS.cudaToolkit };
    const cudnnLink = { label: 'Download cuDNN 9 (for CUDA 12)', url: STORE_NVIDIA_URLS.cudnn };

    if (platform === 'darwin') {
      const isAppleSilicon = arch === 'arm64'
        || (!arch && availability && (
          availability.acceleration === 'mps'
          || availability.acceleration === 'coreml'
          || availability.acceleration === 'metal'
        ));
      if (isAppleSilicon) {
        return {
          title: 'Apple Silicon acceleration built in',
          message: 'Apple Silicon Metal, MLX, and CoreML acceleration is built in — no NVIDIA driver or CUDA setup is needed.',
          missingComponent: null,
          links: [],
        };
      }
      return {
        title: 'CPU-only mode on Intel Mac',
        message: 'Intel Macs run in CPU-only mode. Apple Silicon is required for Metal, MLX, and CoreML acceleration.',
        missingComponent: 'Apple Silicon',
        links: [],
      };
    }

    if (platform === 'win32' && isStoreBuild === true) {
      const data = systemCuda && typeof systemCuda === 'object' ? systemCuda : {};
      const driver = data.driver && typeof data.driver === 'object' ? data.driver : { available: false };
      const backends = data.backends && typeof data.backends === 'object' ? data.backends : {};
      const hasDriver = Boolean(driver.available);
      const hasCuda12 = Boolean(data.cuda12);
      const hasCuda12Cudnn9 = Boolean(data.cudnn9 && data.cudnn9.found && data.cudnn9.cudaMajor !== 13);
      const entryMap = {
        whisper: backends.whisperGpu,
        parakeet: backends.parakeetGpu,
        speakrs: backends.speakrs,
        summary: backends.llamaCpp,
      };
      const entry = entryMap[normalizedBackend] || null;

      if (!hasDriver || (entry && entry.status === 'unavailable')) {
        const messages = {
          whisper: 'No NVIDIA GPU or driver was detected. Whisper uses CPU fallback until an NVIDIA GPU, NVIDIA driver, CUDA 12 Toolkit, and cuDNN 9 (for CUDA 12) are installed.',
          parakeet: 'No NVIDIA GPU or driver was detected. Parakeet GPU requires an NVIDIA driver, CUDA 12 Toolkit, and cuDNN 9 (for CUDA 12). Parakeet ONNX CPU (int8) is available without a GPU.',
          speakrs: 'Speaker ID requires an NVIDIA GPU and compatible NVIDIA driver (no CUDA Toolkit or cuDNN install is required).',
          summary: 'Summaries & Chat require an NVIDIA GPU, NVIDIA driver, and matching CUDA Toolkit.',
        };
        return {
          title: 'NVIDIA GPU and driver required',
          message: messages[normalizedBackend] || messages.whisper,
          missingComponent: 'NVIDIA driver',
          links: [driverLink],
        };
      }

      if (entry && entry.status === 'driver_too_old') {
        return {
          title: 'Update your NVIDIA driver',
          message: entry.guidance || 'Your installed NVIDIA driver is too old for the required CUDA version. Update your NVIDIA driver, then select Re-check.',
          missingComponent: 'NVIDIA driver',
          links: [driverLink],
        };
      }

      if (normalizedBackend === 'speakrs') {
        if (entry && entry.ready) {
          return {
            title: 'Speaker ID GPU ready',
            message: 'NVIDIA GPU and driver detected. Speaker ID uses your NVIDIA driver directly — no CUDA Toolkit or cuDNN install is required.',
            missingComponent: null,
            links: [],
          };
        }
        return {
          title: 'NVIDIA driver required for Speaker ID',
          message: (entry && (entry.guidance || entry.reason))
            || 'Speaker ID requires an NVIDIA GPU and compatible NVIDIA driver (no CUDA Toolkit or cuDNN install is required).',
          missingComponent: 'NVIDIA driver',
          links: [driverLink],
        };
      }

      if (normalizedBackend === 'summary') {
        if (entry && entry.ready) {
          return {
            title: 'Summaries & Chat GPU ready',
            message: `Summaries & Chat are ready with CUDA ${entry.cudaMajor || 12} Toolkit.`,
            missingComponent: null,
            links: [],
          };
        }
        const needsCuda13 = Boolean(entry && entry.cudaMajor === 13);
        if ((entry && (entry.code === 'MISSING_CUDA_TOOLKIT' || entry.status === 'missing_cuda_toolkit')) || !hasCuda12) {
          return {
            title: needsCuda13
              ? 'Install CUDA 13 Toolkit for Summaries & Chat'
              : 'Install CUDA 12 Toolkit for Summaries & Chat',
            message: (entry && entry.guidance)
              || (needsCuda13
                ? 'Install NVIDIA CUDA 13 Toolkit for Summaries & Chat, then select Re-check.'
                : 'Install NVIDIA CUDA 12 Toolkit for Summaries & Chat, then select Re-check.'),
            missingComponent: needsCuda13 ? 'CUDA 13 Toolkit' : 'CUDA 12 Toolkit',
            links: [needsCuda13 ? cuda13Link : cuda12Link],
          };
        }
        return {
          title: 'Summaries & Chat runtime unavailable',
          message: (entry && (entry.guidance || entry.reason))
            || 'Summaries & Chat require an NVIDIA GPU, NVIDIA driver, and matching CUDA Toolkit.',
          missingComponent: needsCuda13 ? 'CUDA 13 Toolkit' : 'CUDA 12 Toolkit',
          links: [needsCuda13 ? cuda13Link : cuda12Link],
        };
      }

      const featureName = normalizedBackend === 'parakeet' ? 'Parakeet GPU' : 'Whisper GPU';
      const cpuNote = normalizedBackend === 'parakeet'
        ? ' Parakeet ONNX CPU (int8) is available without a GPU.'
        : ' Whisper continues using CPU fallback until installed.';
      if (entry && entry.ready) {
        return {
          title: `${featureName} ready`,
          message: `${featureName} is ready with CUDA 12 Toolkit and cuDNN 9 (for CUDA 12).`,
          missingComponent: null,
          links: [],
        };
      }
      if ((entry && entry.status === 'missing_cudnn') || (hasCuda12 && !hasCuda12Cudnn9)) {
        return {
          title: `Install cuDNN 9 (for CUDA 12) for ${featureName}`,
          message: `${featureName} requires cuDNN 9 (for CUDA 12).${cpuNote}`,
          missingComponent: 'cuDNN 9 (for CUDA 12)',
          links: [cudnnLink],
        };
      }
      const needsCudnn = !hasCuda12Cudnn9
        && !(entry && (entry.code === 'CUDA_12_REQUIRED' || entry.code === 'MISSING_CUDA_12'));
      return {
        title: needsCudnn
          ? `Install CUDA 12 Toolkit and cuDNN 9 for ${featureName}`
          : `Install CUDA 12 Toolkit for ${featureName}`,
        message: `${featureName} requires CUDA 12 Toolkit${needsCudnn ? ' and cuDNN 9 (for CUDA 12)' : ''}.${cpuNote}`,
        missingComponent: needsCudnn ? 'CUDA 12 Toolkit and cuDNN 9 (for CUDA 12)' : 'CUDA 12 Toolkit',
        links: needsCudnn ? [cuda12Link, cudnnLink] : [cuda12Link],
      };
    }

    if (platform === 'win32') {
      const hasGpu = Boolean(gpuInfo && gpuInfo.hasGPU);
      const cudaInstalled = Boolean(cudaInfo && cudaInfo.installed === true);
      const managedBroken = Boolean(
        cudaInfo
        && (
          (cudaInfo.managedRuntimePresent === true && !cudaInstalled)
          || cudaInfo.repairRecommendedAfterQuit === true
          || cudaInfo.statusCode === 'unsupportedRuntimeMajor'
        ),
      );

      if (normalizedBackend === 'whisper') {
        if (!hasGpu) {
          return {
            title: 'NVIDIA GPU and driver required',
            message: 'No NVIDIA GPU or driver was detected. Whisper uses CPU transcription until an NVIDIA GPU and driver are available. A system CUDA Toolkit install is not required for managed Whisper.',
            missingComponent: 'NVIDIA GPU and driver',
            links: [driverLink],
          };
        }
        if (cudaInstalled) {
          return {
            title: 'Whisper GPU ready',
            message: "AvaNevis's managed CUDA 12 runtime is installed for Whisper GPU transcription. A system CUDA Toolkit install is not required.",
            missingComponent: null,
            links: [],
          };
        }
        return {
          title: managedBroken
            ? "Repair AvaNevis's managed CUDA 12 runtime"
            : "Set up AvaNevis's managed CUDA 12 runtime",
          message: managedBroken
            ? "AvaNevis's managed CUDA 12 runtime needs repair for Whisper GPU transcription. A system CUDA Toolkit install is not required."
            : "Install AvaNevis's managed CUDA 12 runtime in Settings for faster Whisper GPU transcription. A system CUDA Toolkit install is not required.",
          missingComponent: "AvaNevis's managed CUDA 12 runtime",
          links: [],
        };
      }

      if (normalizedBackend === 'parakeet') {
        if (!hasGpu) {
          return {
            title: 'NVIDIA driver required for Parakeet GPU',
            message: 'Parakeet GPU acceleration requires an NVIDIA driver and CUDA 12 runtime. Parakeet ONNX CPU (int8) is available without a GPU.',
            missingComponent: 'NVIDIA driver',
            links: [driverLink],
          };
        }
        if (!cudaInstalled) {
          return {
            title: 'CUDA 12 runtime required for Parakeet GPU',
            message: 'Parakeet GPU acceleration requires an NVIDIA driver and CUDA 12 runtime. Parakeet ONNX CPU (int8) is available without a GPU.',
            missingComponent: 'CUDA 12 runtime',
            links: [driverLink],
          };
        }
        return {
          title: 'Parakeet GPU ready',
          message: 'NVIDIA driver and CUDA 12 runtime are ready for Parakeet GPU transcription. Parakeet ONNX CPU (int8) is also available.',
          missingComponent: null,
          links: [],
        };
      }

      if (normalizedBackend === 'speakrs') {
        if (!hasGpu || (availability && availability.supported === false)) {
          return {
            title: 'NVIDIA GPU and driver required for Speaker ID',
            message: 'Speaker ID requires an NVIDIA GPU and compatible NVIDIA driver (driver-only PTX JIT — no CUDA Toolkit or cuDNN install is required).',
            missingComponent: 'NVIDIA GPU and compatible NVIDIA driver',
            links: [driverLink],
          };
        }
        return {
          title: 'Speaker ID GPU ready',
          message: 'NVIDIA GPU and compatible NVIDIA driver detected. Speaker ID runs directly on your NVIDIA driver — no CUDA Toolkit or cuDNN install is required.',
          missingComponent: null,
          links: [],
        };
      }

      if (normalizedBackend === 'summary') {
        if (!hasGpu || (availability && availability.supported === false)) {
          return {
            title: 'NVIDIA GPU and driver required for Summaries & Chat',
            message: 'Summaries & Chat require an NVIDIA GPU and driver. Install or update your NVIDIA driver to enable local Summaries & Chat.',
            missingComponent: 'NVIDIA GPU and driver',
            links: [driverLink],
          };
        }
        return {
          title: 'Summaries & Chat GPU ready',
          message: 'NVIDIA GPU and driver detected for local Summaries & Chat.',
          missingComponent: null,
          links: [],
        };
      }
    }

    if (platform === 'linux') {
      const hasGpu = Boolean(gpuInfo && gpuInfo.hasGPU);
      const cudaInstalled = Boolean(cudaInfo && cudaInfo.installed === true);
      const managedBroken = Boolean(
        cudaInfo
        && (
          (cudaInfo.managedRuntimePresent === true && !cudaInstalled)
          || cudaInfo.repairRecommendedAfterQuit === true
          || cudaInfo.statusCode === 'unsupportedRuntimeMajor'
        ),
      );

      if (normalizedBackend === 'whisper') {
        if (!hasGpu) {
          return {
            title: 'NVIDIA GPU and driver required',
            message: 'No NVIDIA GPU or driver was detected. Whisper works on CPU without CUDA; install an NVIDIA GPU and driver to enable optional managed CUDA 12 acceleration.',
            missingComponent: 'NVIDIA GPU and driver',
            links: [driverLink],
          };
        }
        if (cudaInstalled) {
          return {
            title: 'Whisper GPU ready',
            message: "AvaNevis's managed CUDA 12 runtime is installed for Whisper GPU transcription. Uninstalling returns transcription to CPU.",
            missingComponent: null,
            links: [],
          };
        }
        return {
          title: managedBroken
            ? "Repair AvaNevis's managed CUDA 12 runtime"
            : "Optional: AvaNevis's managed CUDA 12 runtime",
          message: managedBroken
            ? "AvaNevis's managed CUDA 12 runtime needs repair or uninstall to return Whisper to CPU."
            : "Install AvaNevis's managed CUDA 12 runtime in Settings for faster Whisper GPU transcription. Managed CUDA 12 is opt-in — CPU transcription works without it.",
          missingComponent: "AvaNevis's managed CUDA 12 runtime",
          links: [],
        };
      }

      if (normalizedBackend === 'parakeet') {
        if (!hasGpu || !cudaInstalled) {
          return {
            title: 'NVIDIA GPU, driver, and CUDA 12 required for Parakeet GPU',
            message: 'Parakeet GPU acceleration on Linux requires an NVIDIA GPU and driver / CUDA 12. Parakeet ONNX CPU (int8) works without a GPU.',
            missingComponent: !hasGpu ? 'NVIDIA GPU and driver' : 'CUDA 12',
            links: !hasGpu ? [driverLink] : [driverLink, cuda12Link],
          };
        }
        return {
          title: 'Parakeet GPU ready',
          message: 'NVIDIA GPU, driver, and CUDA 12 are ready for Parakeet GPU transcription. Parakeet ONNX CPU (int8) is also available.',
          missingComponent: null,
          links: [],
        };
      }

      if (normalizedBackend === 'speakrs') {
        if (!hasGpu || !cudaInstalled || (availability && availability.supported === false)) {
          return {
            title: 'NVIDIA GPU, driver, and CUDA 12 required for Speaker ID',
            message: 'Speaker ID on Linux is CUDA-only (no CPU fallback) and requires an NVIDIA GPU, driver, and CUDA 12.',
            missingComponent: 'NVIDIA GPU, driver, and CUDA 12',
            links: [driverLink, cuda12Link],
          };
        }
        return {
          title: 'Speaker ID GPU ready',
          message: 'NVIDIA GPU, driver, and CUDA 12 are ready for Speakrs speaker identification.',
          missingComponent: null,
          links: [],
        };
      }

      if (normalizedBackend === 'summary') {
        if (!hasGpu || !cudaInstalled || (availability && availability.supported === false)) {
          return {
            title: 'NVIDIA GPU and compatible CUDA runtime required for Summaries & Chat',
            message: 'Summaries & Chat on Linux require an NVIDIA GPU and compatible CUDA runtime (no CPU fallback).',
            missingComponent: 'NVIDIA GPU and compatible CUDA runtime',
            links: [driverLink, cuda12Link],
          };
        }
        return {
          title: 'Summaries & Chat GPU ready',
          message: 'NVIDIA GPU and compatible CUDA runtime are ready for Summaries & Chat.',
          missingComponent: null,
          links: [],
        };
      }
    }

    return {
      title: 'GPU acceleration unsupported',
      message: 'GPU acceleration is not supported on this platform.',
      missingComponent: 'Supported GPU',
      links: [],
    };
  }

  return {
    STORE_NVIDIA_URLS,
    shouldShowStoreGpuStatusPanel,
    buildStoreGpuStatusViewModel,
    buildBackendGpuGuidance,
  };
}));
