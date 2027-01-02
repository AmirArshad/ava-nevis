(function initGpuStatusHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./ai-addon-error-helpers'));
    return;
  }

  root.gpuStatusHelpers = factory(root.aiAddonErrorHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildGpuStatusHelpers({ describeGpuCheckError }) {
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

  function formatDriverComponent(driver) {
    if (!driver || !driver.available) {
      return { value: driver && driver.probeError ? 'Could not check' : 'Not detected', detail: '' };
    }
    const detailParts = [];
    if (driver.driverVersion) {
      detailParts.push(`Driver ${driver.driverVersion}`);
    }
    if (driver.maxCudaVersion) {
      detailParts.push(`Supports CUDA ${driver.maxCudaVersion}`);
    }
    if (driver.gpuName) {
      return {
        value: driver.gpuName,
        detail: detailParts.join(' · '),
      };
    }
    return {
      value: detailParts.join(' · ') || 'NVIDIA driver detected',
      detail: '',
    };
  }

  function extractMinimumDriverVersion(entry, fallbackVersion, availability = null) {
    if (entry && typeof entry.minDriverVersion === 'string' && entry.minDriverVersion.trim()) {
      return entry.minDriverVersion.trim();
    }
    const sources = [
      availability && typeof availability.reason === 'string' ? availability.reason : '',
      entry && typeof entry.reason === 'string' ? entry.reason : '',
      entry && typeof entry.guidance === 'string' ? entry.guidance : '',
    ];
    for (const text of sources) {
      if (!text) continue;
      const match = text.match(/(?:to|older than|requires?(?:\s+NVIDIA)?\s+driver|minimum|>=)\s+(\d{3}\.\d{2}(?:\.\d+)?)/i)
        || text.match(/\b(\d{3}\.\d{2}(?:\.\d+)?)\s*(?:\+|or newer)/i);
      if (match && match[1]) {
        return match[1];
      }
    }
    return fallbackVersion;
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
      return `CUDA ${cuda13.version}`;
    }
    return 'Not detected';
  }

  function formatCudnnValue(systemCuda) {
    const cudnn9 = systemCuda && systemCuda.cudnn9;
    if (cudnn9 && cudnn9.found) {
      if (cudnn9.cudaMajor === 12 || cudnn9.cudaMajor === 13) {
        return `cuDNN ${cudnn9.version || '9'} (CUDA ${cudnn9.cudaMajor})`;
      }
      return `cuDNN ${cudnn9.version || '9'}`;
    }
    return 'Not detected';
  }

  // Parakeet GPU on Store builds (H-5/H-8): system CUDA 13 Toolkit + verified cuDNN 9 for CUDA 13.
  function mapParakeetGpuFeatureStatus(backend, { hasDriver, fallbackLabel }) {
    if (backend && backend.ready) {
      return { statusText: 'Ready (CUDA 13 + cuDNN 9)', tone: 'success' };
    }
    const status = backend && backend.status ? backend.status : '';
    const code = backend && backend.code ? backend.code : '';
    if (status === 'unsupported_gpu') {
      return { statusText: 'Turing+ GPU needed', tone: 'muted' };
    }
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
        statusText: code === 'CUDA_13_REQUIRED' ? 'CUDA 13 needed' : 'CUDA 13 + cuDNN 9 needed',
        tone: 'warning',
      };
    }
    if (status === 'missing_cuda_toolkit') {
      return {
        statusText: code === 'MISSING_CUDA_13' ? 'CUDA 13 needed' : 'CUDA 13 + cuDNN 9 needed',
        tone: 'warning',
      };
    }
    return { statusText: 'Not ready', tone: 'warning' };
  }

  /** What the Store build found: driver, CUDA Toolkits, cuDNN and the state of each backend. */
  function readStoreGpuFacts(systemCuda) {
    const isColdCache = !systemCuda || typeof systemCuda !== 'object';
    const data = isColdCache ? {} : systemCuda;
    const driver = data.driver && typeof data.driver === 'object' ? data.driver : { available: false };
    const backends = data.backends && typeof data.backends === 'object' ? data.backends : {};
    const urls = (data.downloadUrls && typeof data.downloadUrls === 'object')
      ? data.downloadUrls
      : STORE_NVIDIA_URLS;
    const hasDriver = Boolean(driver.available);
    const overallStatus = isColdCache || driver.probeError
      ? 'not_checked'
      : String(data.overallStatus || (hasDriver ? 'missing_components' : 'cpu_only'));
    const unsupportedGpu = overallStatus === 'unsupported_gpu'
      || (backends.parakeetGpu && backends.parakeetGpu.status === 'unsupported_gpu')
      || (driver.computeCapability != null && driver.computeCapability !== '' && Number(driver.computeCapability) < 7.5);

    const driverTooOld = hasDriver && (
      (backends.speakrs && backends.speakrs.status === 'driver_too_old')
      || (backends.llamaCpp && backends.llamaCpp.status === 'driver_too_old')
      || (backends.parakeetGpu && backends.parakeetGpu.status === 'driver_too_old')
    );

    const hasCuda12 = Boolean(data.cuda12);
    const hasCuda13 = Boolean(data.cuda13);
    const hasCuda12Cudnn9 = Boolean(
      data.cudnn9
      && data.cudnn9.found
      && data.cudnn9.cudaMajor !== 13,
    );
    const cudnnInstallations = data.cudnn9 && Array.isArray(data.cudnn9.installations)
      ? data.cudnn9.installations
      : [];
    const hasCuda13Cudnn9 = Boolean(
      data.cudnn9
      && data.cudnn9.found
      && (cudnnInstallations.length > 0
        ? cudnnInstallations.some((item) => item && item.cudaMajor === 13)
        : data.cudnn9.cudaMajor === 13),
    );

    return {
      data,
      driver,
      backends,
      urls,
      hasDriver,
      overallStatus,
      unsupportedGpu,
      driverTooOld,
      hasCuda12,
      hasCuda13,
      hasCuda13Cudnn9,
    };
  }

  function buildStoreGpuBadge({ overallStatus, unsupportedGpu }, isRechecking) {
    let badgeText = 'CPU only';
    let badgeClass = '';
    if (isRechecking) {
      badgeText = 'Checking…';
      badgeClass = 'installing';
    } else if (overallStatus === 'not_checked') {
      badgeText = 'Not checked';
      badgeClass = '';
    } else if (overallStatus === 'ready') {
      badgeText = 'GPU ready';
      badgeClass = 'enabled';
    } else if (unsupportedGpu) {
      badgeText = 'CPU only';
      badgeClass = 'disabled';
    } else if (overallStatus === 'partial') {
      badgeText = 'Partial GPU';
      badgeClass = 'disabled';
    } else if (overallStatus === 'driver_too_old') {
      badgeText = 'Driver update needed';
      badgeClass = 'disabled';
    } else if (overallStatus === 'missing_components') {
      badgeText = 'Setup needed';
      badgeClass = 'disabled';
    }

    return { badgeText, badgeClass };
  }

  function buildStoreGpuComponents({
    data, driver, hasDriver, driverTooOld, hasCuda12, hasCuda13, hasCuda13Cudnn9,
  }) {
    const driverComponent = formatDriverComponent(driver);

    return [
      {
        id: 'driver',
        label: 'NVIDIA Driver',
        value: driverComponent.value,
        ...(driverComponent.detail ? { detail: driverComponent.detail } : {}),
        tone: !hasDriver ? 'muted' : (driverTooOld ? 'warning' : 'success'),
      },
      {
        id: 'cudaToolkit',
        label: 'CUDA Toolkit',
        value: formatCudaToolkitValue(data),
        tone: (hasCuda12 || hasCuda13)
          ? (driverTooOld ? 'warning' : 'success')
          : (hasDriver ? 'warning' : 'muted'),
      },
      {
        id: 'cudnn9',
        label: 'cuDNN 9',
        value: formatCudnnValue(data),
        tone: hasCuda13Cudnn9 ? 'success' : (hasDriver ? 'warning' : 'muted'),
      },
    ];
  }

  function buildStoreGpuFeatures({ backends, hasDriver, unsupportedGpu }) {
    const speakrsReady = Boolean(backends.speakrs && backends.speakrs.ready);
    const llamaReady = Boolean(backends.llamaCpp && backends.llamaCpp.ready);
    const llamaRequiredMajor = backends.llamaCpp?.cudaMajor === 12 ? 12 : 13;
    const parakeetGpuReady = Boolean(backends.parakeetGpu && backends.parakeetGpu.ready);

    const parakeetGpuStatus = mapParakeetGpuFeatureStatus(backends.parakeetGpu, {
      hasDriver,
      fallbackLabel: 'NVIDIA GPU needed',
    });

    return [
      {
        id: 'recordingAndCpu',
        label: 'Recording and CPU transcription',
        ready: true,
        statusText: 'Ready',
        tone: 'success',
        detail: 'Recording is ready. CPU (int8) transcription is available after downloading the Parakeet v3 model.',
      },
      {
        id: 'speakrs',
        label: 'Speaker Identification',
        ready: speakrsReady,
        statusText: speakrsReady
          ? 'Ready'
          : (backends.speakrs && backends.speakrs.status === 'unsupported_gpu'
            ? 'Turing+ GPU needed'
            : (backends.speakrs && backends.speakrs.status === 'driver_too_old'
              ? 'Driver update needed'
              : 'NVIDIA GPU needed')),
        tone: speakrsReady ? 'success' : (hasDriver && !unsupportedGpu ? 'warning' : 'muted'),
        detail: (backends.speakrs && backends.speakrs.reason)
          || 'Requires an NVIDIA GPU and driver.',
      },
      {
        id: 'llamaCpp',
        label: 'Summaries & Chat',
        ready: llamaReady,
        statusText: llamaReady
          ? `Ready (CUDA ${llamaRequiredMajor})`
          : (backends.llamaCpp?.status === 'unsupported_gpu'
            ? 'Turing+ GPU needed'
            : (backends.llamaCpp?.status === 'driver_too_old'
              ? 'Driver update needed'
              : backends.llamaCpp?.code === 'MISSING_CUDA_TOOLKIT'
                ? `CUDA ${llamaRequiredMajor} needed`
                : (hasDriver ? 'Runtime unavailable' : 'NVIDIA GPU needed'))),
        tone: llamaReady ? 'success' : (hasDriver && !unsupportedGpu ? 'warning' : 'muted'),
        detail: (backends.llamaCpp && backends.llamaCpp.reason)
          || 'Requires an NVIDIA GPU and CUDA Toolkit.',
      },
      {
        id: 'parakeetGpu',
        label: 'Parakeet v3 GPU Transcription',
        ready: parakeetGpuReady,
        statusText: parakeetGpuStatus.statusText,
        tone: parakeetGpuStatus.tone,
        detail: (backends.parakeetGpu && backends.parakeetGpu.reason)
          || 'Requires NVIDIA CUDA 13 Toolkit and cuDNN 9.',
      },
    ];
  }

  /** The advice under the Store GPU status: what to install or update, with its download links. */
  function buildStoreGpuGuidance({
    driver, backends, urls, hasDriver, overallStatus, unsupportedGpu, driverTooOld, hasCuda13, hasCuda13Cudnn9,
  }) {
    const llamaReady = Boolean(backends.llamaCpp && backends.llamaCpp.ready);
    const llamaRequiredMajor = backends.llamaCpp?.cudaMajor === 12 ? 12 : 13;
    const parakeetGpuReady = Boolean(backends.parakeetGpu && backends.parakeetGpu.ready);

    function stripTrailingRecheckPrompt(text) {
      const cleaned = typeof text === 'string' ? text.trim() : '';
      if (!cleaned) return '';
      return cleaned
        .replace(/[.,]?\s*then\s+(?:select|click)\s+Re-check\.?$/i, '.')
        .replace(/\s+Select\s+Re-check\s+after\s+installing\.?$/i, '')
        .trim();
    }

    const cuda13Link = { label: 'Download CUDA 13 Toolkit', url: urls.cudaToolkit || STORE_NVIDIA_URLS.cudaToolkit };
    const cudnn13Link = { label: 'Download cuDNN 9 for CUDA 13', url: urls.cudnn || STORE_NVIDIA_URLS.cudnn };
    const driverLink = { label: 'Download NVIDIA drivers', url: urls.nvidiaDrivers || STORE_NVIDIA_URLS.nvidiaDrivers };

    function buildParakeetMissingLinks() {
      const missingLinks = [];
      if (!hasCuda13) {
        missingLinks.push(cuda13Link);
      }
      if (!hasCuda13Cudnn9) {
        missingLinks.push(cudnn13Link);
      }
      return missingLinks;
    }

    function uniqueLinks(links) {
      const seen = new Set();
      return links.filter((link) => {
        if (!link || seen.has(link.label)) return false;
        seen.add(link.label);
        return true;
      });
    }

    let guidance = { visible: false, title: '', body: '', links: [] };
    if (overallStatus !== 'ready') {
      if (!hasDriver) {
        guidance = {
          visible: true,
          title: 'Running in CPU mode',
          body: 'No NVIDIA GPU or driver was detected. Recording and CPU (int8) transcription do not need an NVIDIA GPU. Speaker Identification, Summaries & Chat, and GPU transcription require an NVIDIA GPU.',
          links: [driverLink],
        };
      } else if (unsupportedGpu) {
        const gpuLabel = driver.gpuName || 'This NVIDIA GPU';
        guidance = {
          visible: true,
          title: 'GPU not supported by CUDA 13',
          body: `${gpuLabel} is older than Turing (compute capability below 7.5). Recording and CPU (int8) transcription do not need a supported NVIDIA GPU. Speaker Identification, Summaries & Chat, and GPU transcription require a Turing or newer NVIDIA GPU.`,
          links: [],
        };
      } else if (driverTooOld) {
        guidance = {
          visible: true,
          title: 'Update your NVIDIA driver',
          body: (backends.llamaCpp && backends.llamaCpp.status === 'driver_too_old' && backends.llamaCpp.guidance)
            || (backends.parakeetGpu && backends.parakeetGpu.status === 'driver_too_old' && backends.parakeetGpu.guidance)
            || (backends.speakrs && backends.speakrs.status === 'driver_too_old' && backends.speakrs.guidance)
            || 'Your installed NVIDIA driver is too old for the required CUDA version. Update your driver from NVIDIA, then select Re-check.',
          links: [driverLink],
        };
      } else if (backends.llamaCpp?.code === 'LLAMA_CUDA_RUNTIME_UNVERIFIED') {
        const parakeetLinks = !parakeetGpuReady ? buildParakeetMissingLinks() : [];
        const parakeetGuidance = !parakeetGpuReady ? (backends.parakeetGpu?.guidance || '') : '';
        const parts = [
          parakeetGuidance ? stripTrailingRecheckPrompt(backends.llamaCpp.guidance) : backends.llamaCpp.guidance,
          parakeetGuidance,
        ].filter(Boolean);
        guidance = {
          visible: true,
          title: 'Summaries & Chat runtime unavailable',
          body: parts.join(' '),
          links: parakeetLinks,
        };
      } else if (backends.llamaCpp?.code === 'MISSING_CUDA_TOOLKIT') {
        const needsCuda13 = llamaRequiredMajor === 13;
        const parakeetGuidance = backends.parakeetGpu?.ready ? '' : (backends.parakeetGpu?.guidance || '');
        const llamaPart = parakeetGuidance
          ? stripTrailingRecheckPrompt(backends.llamaCpp.guidance)
          : backends.llamaCpp.guidance;
        const coexistenceNote = !needsCuda13 && parakeetGuidance
          ? 'CUDA 12 and CUDA 13 Toolkits can be installed side-by-side.'
          : '';
        let body = [llamaPart, parakeetGuidance, coexistenceNote].filter(Boolean).join(' ');
        if (needsCuda13 && !hasCuda13 && parakeetGuidance) {
          // One CUDA 13 Toolkit serves both features; say it once.
          body = hasCuda13Cudnn9
            ? 'Install NVIDIA CUDA 13 Toolkit for Summaries & Chat and GPU transcription, then select Re-check.'
            : 'Install NVIDIA CUDA 13 Toolkit for Summaries & Chat and GPU transcription, and add cuDNN 9 (for CUDA 13) for Parakeet v3 GPU, then select Re-check.';
        }
        guidance = {
          visible: true,
          title: needsCuda13 ? 'Install CUDA 13 Toolkit for GPU features' : 'Install CUDA Toolkits for GPU features',
          body,
          links: uniqueLinks([
            needsCuda13
              ? cuda13Link
              : { label: 'CUDA 12 Toolkit Archive', url: urls.cuda12Archive || STORE_NVIDIA_URLS.cuda12Archive },
            ...(parakeetGuidance ? buildParakeetMissingLinks() : []),
          ]),
        };
      } else if (backends.parakeetGpu && backends.parakeetGpu.status === 'missing_cudnn') {
        guidance = {
          visible: true,
          title: 'Install cuDNN 9 for GPU transcription',
          body: 'Speaker Identification and Summaries & Chat have what they need. GPU transcription also needs cuDNN 9 for CUDA 13. Install it, then select Re-check.',
          links: [cudnn13Link],
        };
      } else if (backends.parakeetGpu && !backends.parakeetGpu.ready
        && (backends.parakeetGpu.status === 'incompatible_cuda_major' || backends.parakeetGpu.status === 'missing_cuda_toolkit')
        && llamaReady) {
        guidance = {
          visible: true,
          title: hasCuda13Cudnn9
            ? 'Install CUDA 13 Toolkit for GPU transcription'
            : 'Install CUDA 13 Toolkit and cuDNN 9 for GPU transcription',
          body: hasCuda13Cudnn9
            ? 'Speaker Identification and Summaries & Chat have what they need. GPU transcription also needs the CUDA 13 Toolkit. Install it, then select Re-check.'
            : 'Speaker Identification and Summaries & Chat have what they need. GPU transcription also needs the CUDA 13 Toolkit and cuDNN 9 for CUDA 13. Install them, then select Re-check.',
          links: buildParakeetMissingLinks(),
        };
      } else {
        const llamaNeedsCuda13 = llamaRequiredMajor === 13;
        guidance = {
          visible: true,
          title: llamaNeedsCuda13
            ? 'Install CUDA 13 Toolkit and cuDNN 9'
            : 'Install CUDA Toolkits and cuDNN 9',
          body: llamaNeedsCuda13
            ? 'Speaker Identification needs only the NVIDIA driver. Summaries & Chat need the CUDA 13 Toolkit. GPU transcription also needs cuDNN 9 for CUDA 13. Install them, then select Re-check.'
            : 'Speaker Identification needs only the NVIDIA driver. Summaries & Chat need the CUDA 12 Toolkit. GPU transcription needs the CUDA 13 Toolkit and cuDNN 9 for CUDA 13. Install them, then select Re-check.',
          links: uniqueLinks([
            ...(llamaNeedsCuda13 ? [] : [{ label: 'CUDA 12 Toolkit Archive', url: urls.cuda12Archive || STORE_NVIDIA_URLS.cuda12Archive }]),
            cuda13Link,
            cudnn13Link,
          ]),
        };
      }
    }

    return guidance;
  }

  function buildStoreGpuStatusViewModel(systemCuda, { isRechecking = false, recheckError = '' } = {}) {
    const facts = readStoreGpuFacts(systemCuda);
    const checkError = recheckError || facts.driver.probeError || '';
    const { badgeText, badgeClass } = buildStoreGpuBadge(facts, isRechecking);

    const description = 'Microsoft Store builds use your PC\'s installed NVIDIA driver, CUDA Toolkit, and cuDNN 9 directly. Recording and CPU (int8) transcription do not need them.';

    const components = buildStoreGpuComponents(facts);
    const features = buildStoreGpuFeatures(facts);
    let guidance = buildStoreGpuGuidance(facts);

    if (!isRechecking && checkError) {
      const { message, details } = describeGpuCheckError(checkError, { recheck: 'Re-check graphics software (CUDA)' });
      guidance = {
        visible: true,
        title: 'Could not re-check NVIDIA CUDA setup',
        body: message,
        details,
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
      recheckButtonLabel: isRechecking ? 'Re-checking…' : 'Re-check graphics software (CUDA)',
      recheckDisabled: Boolean(isRechecking),
    };
  }

  function buildMacGpuGuidance(arch, availability) {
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
      title: 'Apple Silicon required on macOS',
      message: 'Intel Macs are not supported for Parakeet v3 transcription or local AI features. Apple Silicon (arm64) is required for Metal, MLX, and CoreML acceleration.',
      missingComponent: 'Apple Silicon',
      links: [],
    };
  }

  /** Store builds use the Toolkits installed on this PC. */
  function buildStoreBackendGpuGuidance(normalizedBackend, systemCuda, {
    driverLink, cuda12Link, cuda13Link, cudnnLink,
  }) {
    const data = systemCuda && typeof systemCuda === 'object' ? systemCuda : {};
    const driver = data.driver && typeof data.driver === 'object' ? data.driver : { available: false };
    const backends = data.backends && typeof data.backends === 'object' ? data.backends : {};
    const hasDriver = Boolean(driver.available);
    const hasCuda12 = Boolean(data.cuda12);
    const hasCuda13 = Boolean(data.cuda13);
    const cudnnInstallations = data.cudnn9 && Array.isArray(data.cudnn9.installations) ? data.cudnn9.installations : [];
    const hasCuda13Cudnn9 = Boolean(data.cudnn9 && data.cudnn9.found && (
      cudnnInstallations.length > 0
        ? cudnnInstallations.some((item) => item && item.cudaMajor === 13)
        : data.cudnn9.cudaMajor === 13
    ));
    const entryMap = {
      parakeet: backends.parakeetGpu,
      speakrs: backends.speakrs,
      summary: backends.llamaCpp,
    };
    const entry = entryMap[normalizedBackend] || null;
    const isUnsupportedGpu = Boolean(
      (entry && entry.status === 'unsupported_gpu')
      || (driver.computeCapability != null && driver.computeCapability !== '' && Number(driver.computeCapability) < 7.5),
    );

    if (isUnsupportedGpu) {
      const gpuLabel = driver.gpuName || 'This NVIDIA GPU';
      return {
        title: 'GPU not supported by CUDA 13',
        message: `${gpuLabel} is older than Turing (compute capability below 7.5). Transcription can use the CPU (int8). GPU features require a Turing or newer NVIDIA GPU.`,
        missingComponent: 'Turing or newer NVIDIA GPU',
        action: 'cpu_only',
        links: [],
      };
    }

    if (!hasDriver || (entry && entry.status === 'unavailable')) {
      const messages = {
        parakeet: 'No NVIDIA GPU or driver was detected. Parakeet v3 GPU requires an NVIDIA driver, CUDA 13 Toolkit, and cuDNN 9 (for CUDA 13). CPU (int8) transcription does not need a GPU.',
        speakrs: 'Speaker Identification requires an NVIDIA GPU and compatible NVIDIA driver (no CUDA Toolkit or cuDNN install is required).',
        summary: 'Summaries & Chat require an NVIDIA GPU, NVIDIA driver, and matching CUDA Toolkit.',
      };
      return {
        title: 'NVIDIA GPU and driver required',
        message: messages[normalizedBackend] || messages.parakeet,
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
          title: 'Speaker Identification GPU ready',
          message: 'NVIDIA GPU and driver detected. Speaker Identification uses your NVIDIA driver directly. No CUDA Toolkit or cuDNN installation is required.',
          missingComponent: null,
          links: [],
        };
      }
      return {
        title: 'NVIDIA driver required for Speaker Identification',
        message: (entry && (entry.guidance || entry.reason))
          || 'Speaker Identification requires an NVIDIA GPU and compatible NVIDIA driver (no CUDA Toolkit or cuDNN install is required).',
        missingComponent: 'NVIDIA driver',
        links: [driverLink],
      };
    }

    if (normalizedBackend === 'summary') {
      const requiredCudaMajor = entry && entry.cudaMajor === 12 ? 12 : 13;
      const needsCuda13 = requiredCudaMajor === 13;
      const hasRequiredToolkit = needsCuda13 ? hasCuda13 : hasCuda12;
      if (entry && entry.ready) {
        return {
          title: 'Summaries & Chat GPU ready',
          message: `Summaries & Chat are ready with CUDA ${requiredCudaMajor} Toolkit.`,
          missingComponent: null,
          links: [],
        };
      }
      if ((entry && (entry.code === 'MISSING_CUDA_TOOLKIT' || entry.status === 'missing_cuda_toolkit')) || !hasRequiredToolkit) {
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

    const featureName = 'Parakeet v3 GPU';
    const cpuNote = ' CPU (int8) transcription does not need a GPU.';
    if (entry && entry.ready) {
      return {
        title: `${featureName} ready`,
        message: `${featureName} is ready with CUDA 13 Toolkit and cuDNN 9 (for CUDA 13).`,
        missingComponent: null,
        links: [],
      };
    }
    if (entry && entry.status === 'missing_cudnn') {
      return {
        title: `Install cuDNN 9 (for CUDA 13) for ${featureName}`,
        message: `${featureName} requires cuDNN 9 (for CUDA 13).${cpuNote}`,
        missingComponent: 'cuDNN 9 (for CUDA 13)',
        links: [cudnnLink],
      };
    }
    const needsCudnn = !hasCuda13Cudnn9
      && !(entry && (entry.code === 'CUDA_13_REQUIRED' || entry.code === 'MISSING_CUDA_13'));
    return {
      title: needsCudnn
        ? `Install CUDA 13 Toolkit and cuDNN 9 for ${featureName}`
        : `Install CUDA 13 Toolkit for ${featureName}`,
      message: `${featureName} requires CUDA 13 Toolkit${needsCudnn ? ' and cuDNN 9 (for CUDA 13)' : ''}.${cpuNote}`,
      missingComponent: needsCudnn ? 'CUDA 13 Toolkit and cuDNN 9 (for CUDA 13)' : 'CUDA 13 Toolkit',
      links: needsCudnn ? [cuda13Link, cudnnLink] : [cuda13Link],
    };
  }

  /** A check that failed is not the same as a computer without an NVIDIA GPU or driver. Returns null for any answer. */
  function buildUncheckedGpuGuidance(gpuInfo) {
    if (!gpuInfo || !gpuInfo.probeError) return null;
    const { message, details } = describeGpuCheckError(gpuInfo.probeError, { recheck: 'Re-check in Settings > GPU Acceleration' });
    return {
      title: `Could not check the NVIDIA ${gpuInfo.hasGPU ? 'driver' : 'GPU'}`,
      message,
      details,
      missingComponent: null,
      links: [],
    };
  }

  /** Direct Windows builds download their own CUDA runtime. Returns null for an unknown backend. */
  function buildDirectWindowsGpuGuidance(normalizedBackend, { gpuInfo, systemCuda, availability }, driverLink) {
    const hasGpu = Boolean(gpuInfo && gpuInfo.hasGPU);
    const effectiveSystemCuda = systemCuda || (gpuInfo && gpuInfo.systemCuda) || null;
    const detectedDriver = effectiveSystemCuda && effectiveSystemCuda.driver ? effectiveSystemCuda.driver : null;
    const computeCap = (gpuInfo && gpuInfo.computeCapability) || (detectedDriver && detectedDriver.computeCapability) || null;
    const isUnsupportedGpu = computeCap != null && computeCap !== '' && Number(computeCap) < 7.5;
    const sysBackends = effectiveSystemCuda && effectiveSystemCuda.backends ? effectiveSystemCuda.backends : {};

    if (hasGpu && isUnsupportedGpu) {
      const gpuLabel = (gpuInfo && gpuInfo.gpuName) || (detectedDriver && detectedDriver.gpuName) || 'This NVIDIA GPU';
      return {
        title: 'GPU not supported by CUDA 13',
        message: `${gpuLabel} is older than Turing (compute capability below 7.5). Transcription can use the CPU (int8). GPU features require a Turing or newer NVIDIA GPU.`,
        missingComponent: 'Turing or newer NVIDIA GPU',
        action: 'cpu_only',
        links: [],
      };
    }

    if (normalizedBackend === 'parakeet') {
      // Direct builds bundle only CPU Parakeet (onnxruntime CPU + onnx-asr),
      // so Parakeet GPU always installs its isolated pinned CUDA 13 runtime
      // from Settings > Transcription.
      if (!hasGpu) {
        return {
          title: 'NVIDIA driver required for Parakeet v3 GPU',
          message: 'Parakeet v3 GPU acceleration requires an NVIDIA GPU with a driver that supports CUDA 13. CPU (int8) transcription does not need a GPU.',
          missingComponent: 'NVIDIA driver',
          action: 'cpu_only',
          links: [driverLink],
        };
      }
      if (sysBackends.parakeetGpu && sysBackends.parakeetGpu.status === 'driver_too_old') {
        const minVersion = extractMinimumDriverVersion(sysBackends.parakeetGpu, '580.00', availability);
        return {
          title: 'Update your NVIDIA driver',
          message: `Install NVIDIA driver ${minVersion} or newer for CUDA 13 features, then restart AvaNevis.`,
          missingComponent: 'NVIDIA driver',
          action: 'update_driver_and_recheck',
          links: [driverLink],
        };
      }
      return {
        title: 'NVIDIA GPU detected',
        message: 'Parakeet v3 GPU setup in Settings > Transcription downloads a separate CUDA 13 runtime. CPU (int8) transcription is also available.',
        missingComponent: null,
        action: 'download_in_app',
        links: [],
      };
    }

    if (normalizedBackend === 'speakrs') {
      if (!hasGpu) {
        return {
          title: 'NVIDIA GPU and driver required for Speaker Identification',
          message: 'Speaker Identification needs a compatible NVIDIA GPU and driver. No CUDA Toolkit or cuDNN installation is required.',
          missingComponent: 'NVIDIA GPU and compatible NVIDIA driver',
          action: 'cpu_only',
          links: [driverLink],
        };
      }
      if (sysBackends.speakrs && sysBackends.speakrs.status === 'driver_too_old') {
        const minVersion = extractMinimumDriverVersion(sysBackends.speakrs, '527.41', availability);
        return {
          title: 'Update your NVIDIA driver',
          message: `Speaker Identification needs NVIDIA driver ${minVersion} or newer. Update your driver, then restart AvaNevis.`,
          missingComponent: 'NVIDIA driver',
          action: 'update_driver_and_recheck',
          links: [driverLink],
        };
      }
      if (availability && availability.supported === false) {
        return {
          title: 'NVIDIA GPU and driver required for Speaker Identification',
          message: 'Speaker Identification needs a compatible NVIDIA GPU and driver. No CUDA Toolkit or cuDNN installation is required.',
          missingComponent: 'NVIDIA GPU and compatible NVIDIA driver',
          action: 'cpu_only',
          links: [driverLink],
        };
      }
      return {
        title: 'Speaker Identification GPU ready',
        message: 'Speaker Identification uses your NVIDIA driver directly. No CUDA Toolkit or cuDNN installation is required.',
        missingComponent: null,
        action: 'none',
        links: [],
      };
    }

    if (normalizedBackend === 'summary') {
      if (!hasGpu) {
        return {
          title: 'NVIDIA GPU and driver required for Summaries & Chat',
          message: 'Summaries & Chat require an NVIDIA GPU and driver. Install or update your NVIDIA driver to enable local Summaries & Chat.',
          missingComponent: 'NVIDIA GPU and driver',
          action: 'cpu_only',
          links: [driverLink],
        };
      }
      if (sysBackends.llamaCpp && sysBackends.llamaCpp.status === 'driver_too_old') {
        const minVersion = extractMinimumDriverVersion(sysBackends.llamaCpp, '580.00', availability);
        return {
          title: 'Update your NVIDIA driver',
          message: `Summaries & Chat needs NVIDIA driver ${minVersion} or newer. Update your driver, then restart AvaNevis.`,
          missingComponent: 'NVIDIA driver',
          action: 'update_driver_and_recheck',
          links: [driverLink],
        };
      }
      if (availability && availability.supported === false) {
        return {
          title: 'NVIDIA GPU and driver required for Summaries & Chat',
          message: 'Summaries & Chat require an NVIDIA GPU and driver. Install or update your NVIDIA driver to enable local Summaries & Chat.',
          missingComponent: 'NVIDIA GPU and driver',
          action: 'cpu_only',
          links: [driverLink],
        };
      }
      return {
        title: 'Summaries & Chat GPU ready',
        message: 'NVIDIA GPU and compatible driver detected. Summaries & Chat downloads its isolated pinned CUDA 13 runtime in app when set up.',
        missingComponent: null,
        action: 'download_in_app',
        links: [],
      };
    }
    return null;
  }

  /** Returns null for an unknown backend. */
  function buildLinuxGpuGuidance(normalizedBackend, { gpuInfo, availability }, driverLink) {
    const hasGpu = Boolean(gpuInfo && gpuInfo.hasGPU);
    const computeCap = (gpuInfo && gpuInfo.computeCapability) || null;
    const reasonText = String((availability && availability.reason) || '');
    const isUnsupportedGpu = (computeCap != null && computeCap !== '' && Number(computeCap) < 7.5)
      || /compute capability\s*7\.5|older than.*turing|older than speaker id(?:entification)? supports/i.test(reasonText);

    if (isUnsupportedGpu) {
      const gpuLabel = (gpuInfo && gpuInfo.gpuName) || 'This NVIDIA GPU';
      return {
        title: 'GPU not supported by CUDA 13',
        message: `${gpuLabel} is older than Turing (compute capability below 7.5). Transcription can use the CPU (int8). On Linux, Speaker Identification and Summaries & Chat require a Turing or newer NVIDIA GPU (no CPU fallback).`,
        missingComponent: 'Turing or newer NVIDIA GPU',
        action: 'cpu_only',
        links: [],
      };
    }

    if (normalizedBackend === 'parakeet') {
      // Parakeet GPU has its own pinned CUDA 13 runtime.
      if (!hasGpu) {
        return {
          title: 'NVIDIA GPU and driver required for Parakeet v3 GPU',
          message: 'Parakeet v3 GPU acceleration on Linux requires an NVIDIA GPU with a driver that supports CUDA 13. CPU (int8) transcription does not need a GPU.',
          missingComponent: 'NVIDIA GPU and driver',
          links: [driverLink],
        };
      }
      return {
        title: 'NVIDIA GPU detected',
        message: 'Parakeet v3 GPU setup in Settings > Transcription downloads a separate CUDA 13 runtime. CPU (int8) transcription is also available.',
        missingComponent: null,
        links: [],
      };
    }

    // Speaker ID and Summaries & Chat use the NVIDIA driver directly on
    // Linux (H-6, H-7); AvaNevis installs no CUDA runtime for them.
    if (normalizedBackend === 'speakrs') {
      // An old nvidia-smi names the GPU but not what it supports.
      if (hasGpu && !computeCap && gpuInfo.statusCode === 'driverTooOld') {
        return {
          title: 'Could not check the NVIDIA GPU',
          message: 'The driver does not tell what this GPU supports. Update the NVIDIA driver, then select Re-check in Settings > GPU Acceleration.',
          missingComponent: null,
          links: [driverLink],
        };
      }
      if (!hasGpu || (availability && availability.supported === false)) {
        return {
          title: 'NVIDIA GPU and driver required for Speaker Identification',
          message: 'Speaker Identification on Linux is CUDA-only (no CPU fallback) and requires an NVIDIA GPU (Turing or newer) and driver. No CUDA Toolkit install is required.',
          missingComponent: 'NVIDIA GPU and driver',
          links: [driverLink],
        };
      }
      return {
        title: 'Speaker Identification GPU ready',
        message: 'NVIDIA GPU and driver detected. Speaker Identification runs directly on your NVIDIA driver. No CUDA Toolkit installation is required.',
        missingComponent: null,
        links: [],
      };
    }

    if (normalizedBackend === 'summary') {
      if (!hasGpu || (availability && availability.supported === false)) {
        return {
          title: 'NVIDIA GPU and driver required for Summaries & Chat',
          message: 'Summaries & Chat on Linux require an NVIDIA GPU and a driver that supports CUDA 13 (no CPU fallback).',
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
    return null;
  }

  function buildBackendGpuGuidance({
    backend = 'parakeet',
    platform = '',
    arch = '',
    isStoreBuild = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    availability = null,
  } = {}) {
    const normalizedBackend = String(backend || 'parakeet').trim().toLowerCase();
    const driverLink = { label: 'Download NVIDIA drivers', url: STORE_NVIDIA_URLS.nvidiaDrivers };
    const cuda12Link = { label: 'CUDA 12 Toolkit Archive', url: STORE_NVIDIA_URLS.cuda12Archive };
    const cuda13Link = { label: 'Download CUDA 13 Toolkit', url: STORE_NVIDIA_URLS.cudaToolkit };
    const cudnnLink = { label: 'Download cuDNN 9 for CUDA 13', url: STORE_NVIDIA_URLS.cudnn };

    if (platform === 'darwin') {
      return buildMacGpuGuidance(arch, availability);
    }

    if (platform === 'win32' && isStoreBuild === true) {
      return buildStoreBackendGpuGuidance(normalizedBackend, systemCuda, {
        driverLink, cuda12Link, cuda13Link, cudnnLink,
      });
    }

    if (platform === 'win32') {
      const guidance = buildUncheckedGpuGuidance(gpuInfo)
        || buildDirectWindowsGpuGuidance(normalizedBackend, { gpuInfo, systemCuda, availability }, driverLink);
      if (guidance) return guidance;
    }

    if (platform === 'linux') {
      const guidance = buildUncheckedGpuGuidance(gpuInfo)
        || buildLinuxGpuGuidance(normalizedBackend, { gpuInfo, availability }, driverLink);
      if (guidance) return guidance;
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
