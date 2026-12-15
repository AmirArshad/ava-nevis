'use strict';

/**
 * Unified GPU runtime resolver (Decision C1, single major CUDA 13).
 *
 * Single source of truth for per-feature GPU runtime resolution and guidance
 * across platforms (win32/x64, linux/x64, darwin/arm64), channels (direct vs
 * store), and features (parakeetGpu, summaries, diarization).
 *
 * Invariants preserved:
 * - Single CUDA major: CUDA 13 everywhere (no CUDA 12 admission for new work).
 * - One child process loads CUDA libraries from one source only (`system_cuda_13`
 *   OR `managed_cuda_13`, never mixed).
 * - Admission stays fail-closed (cold cache / unverified state never admits).
 * - No CPU fallback for an explicit GPU request; unsupported GPUs (< sm_75,
 *   pre-Turing) clearly explain the CPU transcription path (and on Linux, that
 *   Speaker ID and Summaries & Chat require a Turing+ NVIDIA GPU).
 * - Linux Speaker ID stays driver-only (>= sm_75, driver >= 525.60.13).
 * - Linux Summaries & Chat stays CUDA 13-only (>= sm_75, driver >= 580.65.06).
 */

const {
  CUDA_DRIVER_MIN_VERSIONS,
  NVIDIA_OFFICIAL_URLS,
} = require('./system-cuda-detector');
const {
  LINUX_SPEAKRS_MIN_DRIVER,
  LINUX_SUMMARY_CUDA13_MIN_COMPUTE_CAPABILITY,
  LINUX_SUMMARY_CUDA13_MIN_DRIVER,
  evaluateLinuxSpeakrsGpuStatus,
} = require('./linux-summary-cuda');

const GPU_FEATURES = Object.freeze(['parakeetGpu', 'summaries', 'diarization']);
const GPU_CHANNELS = Object.freeze(['direct', 'store']);
const CUDA_SINGLE_MAJOR = 13;
const CUDA_13_MIN_COMPUTE_CAPABILITY = LINUX_SUMMARY_CUDA13_MIN_COMPUTE_CAPABILITY; // 7.5 (Turing / sm_75)

const DRIVER_LINK = Object.freeze({
  label: 'Download NVIDIA Drivers',
  url: NVIDIA_OFFICIAL_URLS.nvidiaDrivers,
});
const CUDA_13_LINK = Object.freeze({
  label: 'CUDA Toolkit Downloads (CUDA 13)',
  url: NVIDIA_OFFICIAL_URLS.cudaToolkit,
});
const CUDNN_13_LINK = Object.freeze({
  label: 'Download cuDNN 9 (for CUDA 13)',
  url: NVIDIA_OFFICIAL_URLS.cudnn,
});

function normalizeChannel(channel, distributionMode) {
  if (channel === 'store' || channel === 'direct') {
    return channel;
  }
  if (distributionMode && typeof distributionMode === 'object') {
    if (distributionMode.isStoreBuild === true || distributionMode.distributionMode === 'store') {
      return 'store';
    }
  }
  return 'direct';
}

function normalizeFeature(feature) {
  const key = String(feature || '').trim();
  if (key === 'parakeetGpu' || key === 'parakeet') return 'parakeetGpu';
  if (key === 'summaries' || key === 'summary' || key === 'llamaCpp') return 'summaries';
  if (key === 'diarization' || key === 'speakrs' || key === 'speakerId') return 'diarization';
  return key;
}

function isComputeCapabilityUnsupported(computeCapability) {
  if (computeCapability == null || computeCapability === '') {
    return false;
  }
  const numeric = Number(computeCapability);
  return Number.isFinite(numeric) && numeric < CUDA_13_MIN_COMPUTE_CAPABILITY;
}

function hasSystemCudnn13(systemCuda) {
  const cudnn9 = systemCuda && systemCuda.cudnn9;
  if (!cudnn9 || !cudnn9.found) {
    return false;
  }
  if (Array.isArray(cudnn9.installations) && cudnn9.installations.length > 0) {
    return cudnn9.installations.some((item) => item && item.cudaMajor === 13);
  }
  return cudnn9.cudaMajor === 13;
}

function getSystemCudnn13BinDir(systemCuda) {
  const cudnn9 = systemCuda && systemCuda.cudnn9;
  if (!cudnn9 || !cudnn9.found) {
    return null;
  }
  if (Array.isArray(cudnn9.installations) && cudnn9.installations.length > 0) {
    const match = cudnn9.installations.find((item) => item && item.cudaMajor === 13 && item.binDir);
    if (match) return match.binDir;
  }
  return cudnn9.cudaMajor === 13 && cudnn9.binDir ? cudnn9.binDir : null;
}

function uniqueOrderedDirs(dirs = []) {
  const seen = new Set();
  const out = [];
  for (const dir of dirs) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    const trimmed = dir.trim();
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

function buildResult(fields) {
  return {
    ready: Boolean(fields.ready),
    status: fields.status || 'unavailable',
    source: fields.source || 'none',
    action: fields.action || 'none',
    missingPiece: fields.missingPiece || null,
    reason: fields.reason || '',
    guidance: fields.guidance || '',
    links: Array.isArray(fields.links) ? fields.links : [],
    binDirs: Array.isArray(fields.binDirs) ? fields.binDirs : [],
    ...(fields.runtimeOutdated ? { runtimeOutdated: true } : {}),
  };
}

function isWindowsDriverCompatible(driver, major) {
  if (!driver || !driver.available) return false;
  if (Number.isInteger(driver.maxCudaMajor)) {
    return driver.maxCudaMajor >= major;
  }
  const minStr = major === 13 ? CUDA_DRIVER_MIN_VERSIONS.cuda13 : CUDA_DRIVER_MIN_VERSIONS.cuda12;
  const a = String(driver.driverVersion || '').split('.').map((p) => Number.parseInt(p, 10));
  const b = String(minStr).split('.').map((p) => Number.parseInt(p, 10));
  if (!Number.isFinite(a[0])) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = Number.isFinite(a[i]) ? a[i] : 0;
    const y = Number.isFinite(b[i]) ? b[i] : 0;
    if (x !== y) return x > y;
  }
  return true;
}

function resolveWindowsFeature({
  channel,
  feature,
  systemCuda,
  existingManaged = false,
  legacyCuda12Managed = false,
}) {
  // Cold cache / not yet checked: fail closed in Store mode, and fail closed
  // unless an already-verified managed runtime exists in Direct mode.
  if (!systemCuda || typeof systemCuda !== 'object') {
    if (channel === 'direct' && existingManaged) {
      return buildResult({
        ready: true,
        status: 'ready',
        source: feature === 'diarization' ? 'driver' : 'managed_cuda_13',
        action: 'none',
        reason: feature === 'diarization'
          ? 'Ready with NVIDIA driver.'
          : 'Ready with AvaNevis managed CUDA 13 runtime.',
      });
    }
    return buildResult({
      ready: false,
      status: 'not_checked',
      source: 'none',
      action: 'recheck',
      missingPiece: 'NVIDIA GPU and CUDA check',
      reason: 'NVIDIA GPU and CUDA readiness have not been verified yet.',
      guidance: 'Select Re-check in Settings > GPU Acceleration to check your NVIDIA driver and CUDA 13 setup.',
    });
  }

  const driver = systemCuda.driver && typeof systemCuda.driver === 'object'
    ? systemCuda.driver
    : { available: false };
  const backends = systemCuda.backends && typeof systemCuda.backends === 'object'
    ? systemCuda.backends
    : {};
  const hasDriver = Boolean(driver.available);

  if (!hasDriver) {
    const featureLabel = feature === 'parakeetGpu'
      ? 'Parakeet GPU transcription'
      : (feature === 'summaries' ? 'Summaries & Chat' : 'Speaker Identification');
    return buildResult({
      ready: false,
      status: 'no_gpu',
      source: 'none',
      action: 'cpu_only',
      missingPiece: 'NVIDIA GPU and driver',
      reason: `No NVIDIA GPU or driver was detected. ${featureLabel} requires an NVIDIA GPU.`,
      guidance: 'Recording and CPU (int8) transcription do not need an NVIDIA GPU. Install an NVIDIA driver if this PC has an NVIDIA GPU.',
      links: [DRIVER_LINK],
    });
  }

  if (isComputeCapabilityUnsupported(driver.computeCapability)
    || (backends.parakeetGpu && backends.parakeetGpu.status === 'unsupported_gpu')
    || (backends.llamaCpp && backends.llamaCpp.status === 'unsupported_gpu')) {
    const gpuName = driver.gpuName || 'This NVIDIA GPU';
    return buildResult({
      ready: false,
      status: 'unsupported_gpu',
      source: 'none',
      action: 'cpu_only',
      missingPiece: 'Turing or newer NVIDIA GPU (compute capability 7.5+)',
      reason: `${gpuName} is older than CUDA 13 supports (requires compute capability 7.5 or newer, Turing or later).`,
      guidance: 'Transcription can use the CPU (int8). GPU acceleration requires a Turing or newer NVIDIA GPU.',
    });
  }

  const driverSupportsCuda12 = isWindowsDriverCompatible(driver, 12);
  const driverSupportsCuda13 = isWindowsDriverCompatible(driver, 13);

  // Speaker ID (Speakrs): driver-only PTX JIT on Windows (no CUDA Toolkit or cuDNN required).
  if (feature === 'diarization') {
    if (!driverSupportsCuda12) {
      return buildResult({
        ready: false,
        status: 'driver_too_old',
        source: 'none',
        action: 'update_driver_and_recheck',
        missingPiece: `NVIDIA driver (${CUDA_DRIVER_MIN_VERSIONS.cuda12}+)`,
        reason: `NVIDIA driver ${driver.driverVersion || 'installed'} is too old for Speaker Identification.`,
        guidance: `Update your NVIDIA driver to ${CUDA_DRIVER_MIN_VERSIONS.cuda12} or newer from NVIDIA, then select Re-check.`,
        links: [DRIVER_LINK],
      });
    }
    return buildResult({
      ready: true,
      status: 'ready',
      source: 'driver',
      action: 'none',
      reason: 'Ready (uses NVIDIA driver directly; no CUDA Toolkit required).',
    });
  }

  // Both Summaries & Chat and Parakeet GPU require a CUDA 13-capable driver.
  if (!driverSupportsCuda13) {
    return buildResult({
      ready: false,
      status: 'driver_too_old',
      source: 'none',
      action: 'update_driver_and_recheck',
      missingPiece: `NVIDIA driver (${CUDA_DRIVER_MIN_VERSIONS.cuda13}+)`,
      reason: `NVIDIA driver ${driver.driverVersion || 'installed'} does not support CUDA 13.`,
      guidance: `Update your NVIDIA driver to ${CUDA_DRIVER_MIN_VERSIONS.cuda13} or newer from NVIDIA, then select Re-check.`,
      links: [DRIVER_LINK],
    });
  }

  const cuda13 = systemCuda.cuda13 || null;
  const cuda12 = systemCuda.cuda12 || null;

  // Summaries & Chat (CUDA 13 single-major)
  if (feature === 'summaries') {
    if (channel === 'store') {
      const llama = backends.llamaCpp || null;
      if (llama && llama.code === 'LLAMA_CUDA_RUNTIME_UNVERIFIED') {
        return buildResult({
          ready: false,
          status: 'runtime_unverified',
          source: 'none',
          action: 'recheck',
          missingPiece: 'Bundled Summaries & Chat runtime',
          reason: llama.reason || 'Could not verify the bundled Summaries & Chat CUDA 13 runtime.',
          guidance: llama.guidance || 'Reinstall AvaNevis from the Microsoft Store, then select Re-check.',
        });
      }
      if (cuda13 && llama && llama.ready && llama.cudaMajor === 13) {
        return buildResult({
          ready: true,
          status: 'ready',
          source: 'system_cuda_13',
          action: 'none',
          reason: `Ready with system NVIDIA CUDA ${cuda13.version} Toolkit.`,
          binDirs: Array.isArray(llama.binDirs) && llama.binDirs.length > 0 ? [...llama.binDirs] : [cuda13.binDir],
        });
      }
      const isCuda12Only = !cuda13 && Boolean(cuda12);
      return buildResult({
        ready: false,
        status: isCuda12Only ? 'incompatible_cuda_major' : 'missing_components',
        source: 'none',
        action: 'install_nvidia_and_recheck',
        missingPiece: 'CUDA 13 Toolkit',
        reason: isCuda12Only
          ? `CUDA ${cuda12.version} Toolkit was detected, but Summaries & Chat requires NVIDIA CUDA 13 Toolkit.`
          : 'NVIDIA CUDA 13 Toolkit was not detected.',
        guidance: 'Install NVIDIA CUDA 13 Toolkit from NVIDIA, then select Re-check.',
        links: [CUDA_13_LINK],
      });
    }

    // Direct mode: Direct builds do not bundle llama.cpp, so Summaries & Chat
    // runs from AvaNevis's isolated pinned CUDA 13.5 download (never mixing
    // host CUDA DLLs into a managed process).
    if (existingManaged) {
      return buildResult({
        ready: true,
        status: 'ready',
        source: 'managed_cuda_13',
        action: 'none',
        reason: 'Ready with AvaNevis pinned CUDA 13 runtime.',
      });
    }
    if (legacyCuda12Managed) {
      return buildResult({
        ready: true,
        status: 'ready',
        source: 'managed_cuda_12_legacy',
        action: 'repair_in_app',
        missingPiece: 'CUDA 13 runtime',
        reason: 'Running on a legacy CUDA 12 runtime. Repair to upgrade to CUDA 13.',
        guidance: 'Select Repair in Settings > Summaries & Chat to download the pinned CUDA 13 runtime.',
        runtimeOutdated: true,
      });
    }
    const isCuda12Only = !cuda13 && Boolean(cuda12);
    return buildResult({
      ready: false,
      status: isCuda12Only ? 'incompatible_cuda_major' : 'download_available',
      source: 'none',
      action: 'download_in_app',
      missingPiece: 'CUDA 13 runtime',
      reason: cuda13
        ? `NVIDIA GPU and CUDA 13 driver detected (system CUDA ${cuda13.version} Toolkit present). Summaries & Chat downloads its isolated pinned CUDA 13 runtime in app.`
        : (isCuda12Only
          ? `CUDA ${cuda12.version} Toolkit was detected, but Summaries & Chat requires CUDA 13.`
          : 'NVIDIA GPU and CUDA 13 driver detected. Summaries & Chat downloads its pinned CUDA 13 runtime in app.'),
      guidance: 'Download the pinned CUDA 13 runtime in app when setting up Summaries & Chat in Settings.',
    });
  }

  // Parakeet GPU Transcription (CUDA 13 + cuDNN 9 for CUDA 13)
  if (feature === 'parakeetGpu') {
    const parakeetBackend = backends.parakeetGpu || null;
    const cudnn13Found = hasSystemCudnn13(systemCuda);
    const cudnn13BinDir = getSystemCudnn13BinDir(systemCuda);
    const systemParakeetReady = Boolean(
      (parakeetBackend && parakeetBackend.ready && Array.isArray(parakeetBackend.binDirs) && parakeetBackend.binDirs.length > 0)
      || (cuda13 && cuda13.binDir && cudnn13Found && cudnn13BinDir),
    );

    if (channel === 'direct') {
      // Direct builds bundle only CPU Parakeet (onnxruntime CPU + onnx-asr),
      // never onnxruntime-gpu, so Parakeet GPU requires installing the pinned
      // isolated CUDA 13 + cuDNN 9 runtime in Settings > Transcription.
      if (existingManaged) {
        return buildResult({
          ready: true,
          status: 'ready',
          source: 'managed_cuda_13',
          action: 'none',
          reason: 'Ready with AvaNevis pinned CUDA 13 + cuDNN 9 runtime.',
        });
      }
      const needsCuda13 = !cuda13;
      const isCuda12Only = needsCuda13 && Boolean(cuda12);
      return buildResult({
        ready: false,
        status: isCuda12Only ? 'incompatible_cuda_major' : 'download_available',
        source: 'none',
        action: 'download_in_app',
        missingPiece: 'Parakeet CUDA 13 runtime',
        reason: systemParakeetReady
          ? `NVIDIA GPU and CUDA 13 driver detected (system CUDA ${cuda13 ? cuda13.version : '13'} and cuDNN 9 present). Parakeet GPU downloads its isolated pinned CUDA 13 runtime in app.`
          : (isCuda12Only
            ? `CUDA ${cuda12.version} Toolkit was detected, but Parakeet GPU requires CUDA 13 and cuDNN 9.`
            : 'NVIDIA GPU and CUDA 13 driver detected. Parakeet GPU downloads its isolated pinned CUDA 13 runtime in app.'),
        guidance: 'Download the CUDA 13 runtime from Settings > Transcription. CPU (int8) transcription is also available.',
      });
    }

    if (systemParakeetReady) {
      const binDirs = parakeetBackend && parakeetBackend.ready && Array.isArray(parakeetBackend.binDirs) && parakeetBackend.binDirs.length > 0
        ? [...parakeetBackend.binDirs]
        : uniqueOrderedDirs([cuda13.binDir, cudnn13BinDir]);
      return buildResult({
        ready: true,
        status: 'ready',
        source: 'system_cuda_13',
        action: 'none',
        reason: `Ready with system CUDA ${cuda13 ? cuda13.version : '13'} and cuDNN 9.`,
        binDirs,
      });
    }

    const needsCuda13 = !cuda13;
    const needsCudnn13 = !cudnn13Found;
    const missingPiece = needsCuda13 && needsCudnn13
      ? 'CUDA 13 Toolkit and cuDNN 9 (for CUDA 13)'
      : (needsCuda13 ? 'CUDA 13 Toolkit' : 'cuDNN 9 (for CUDA 13)');
    const isCuda12Only = needsCuda13 && Boolean(cuda12);

    const links = [];
    if (needsCuda13) links.push(CUDA_13_LINK);
    if (needsCudnn13) links.push(CUDNN_13_LINK);
    return buildResult({
      ready: false,
      status: isCuda12Only ? 'incompatible_cuda_major' : 'missing_components',
      source: 'none',
      action: 'install_nvidia_and_recheck',
      missingPiece,
      reason: isCuda12Only
        ? `CUDA ${cuda12.version} Toolkit was detected, but Parakeet GPU requires ${missingPiece}.`
        : `${missingPiece} was not detected.`,
      guidance: `Install NVIDIA ${missingPiece} from NVIDIA, then select Re-check. CPU (int8) transcription does not need GPU setup.`,
      links,
    });
  }

  return buildResult({
    ready: false,
    status: 'unsupported_platform',
    source: 'none',
    action: 'cpu_only',
    missingPiece: 'Supported feature',
    reason: `Unknown GPU feature: ${feature}`,
  });
}

function resolveLinuxFeature({
  channel,
  feature,
  linuxGpuStatus,
  existingManaged = false,
  legacyCuda12Managed = false,
}) {
  if (!linuxGpuStatus || typeof linuxGpuStatus !== 'object' || !linuxGpuStatus.statusCode) {
    return buildResult({
      ready: false,
      status: 'not_checked',
      source: 'none',
      action: 'recheck',
      missingPiece: 'NVIDIA GPU check',
      reason: 'The NVIDIA GPU has not been checked yet.',
      guidance: 'Check your NVIDIA GPU and driver in Settings > GPU Acceleration.',
    });
  }

  const { statusCode, gpuName, driverVersion, computeCapability } = linuxGpuStatus;

  if (statusCode === 'probeError') {
    return buildResult({
      ready: false,
      status: 'not_checked',
      source: 'none',
      action: 'recheck',
      missingPiece: 'NVIDIA GPU check',
      reason: linuxGpuStatus.error || 'Could not query nvidia-smi.',
      guidance: 'Ensure your NVIDIA driver is installed and retry.',
      links: [DRIVER_LINK],
    });
  }

  if (statusCode === 'noDevice' || linuxGpuStatus.deviceAvailable !== true) {
    return buildResult({
      ready: false,
      status: 'no_gpu',
      source: 'none',
      action: 'cpu_only',
      missingPiece: 'NVIDIA GPU and driver',
      reason: 'No NVIDIA GPU was found.',
      guidance: 'Transcription can use the CPU (int8). On Linux, Speaker Identification and Summaries & Chat require a Turing or newer NVIDIA GPU (no CPU fallback).',
      links: [DRIVER_LINK],
    });
  }

  if (statusCode === 'unsupportedGpu' || isComputeCapabilityUnsupported(computeCapability)) {
    return buildResult({
      ready: false,
      status: 'unsupported_gpu',
      source: 'none',
      action: 'cpu_only',
      missingPiece: 'Turing or newer NVIDIA GPU (compute capability 7.5+)',
      reason: `${gpuName || 'This NVIDIA GPU'} is not supported by CUDA 13 (needs compute capability ${CUDA_13_MIN_COMPUTE_CAPABILITY} or newer, Turing or later).`,
      guidance: 'Transcription can use the CPU (int8). On Linux, Speaker Identification and Summaries & Chat require a Turing or newer NVIDIA GPU (no CPU fallback).',
    });
  }

  // Linux Speaker ID: driver-only (>= sm_75, driver >= 525.60.13)
  if (feature === 'diarization') {
    const speakrs = evaluateLinuxSpeakrsGpuStatus(linuxGpuStatus);
    if (speakrs.statusCode === 'ready') {
      return buildResult({
        ready: true,
        status: 'ready',
        source: 'driver',
        action: 'none',
        reason: 'Ready (uses NVIDIA driver directly; no CUDA Toolkit required).',
      });
    }
    if (speakrs.statusCode === 'driverTooOld') {
      return buildResult({
        ready: false,
        status: 'driver_too_old',
        source: 'none',
        action: 'update_driver_and_recheck',
        missingPiece: `NVIDIA driver (${LINUX_SPEAKRS_MIN_DRIVER}+)`,
        reason: speakrs.error || `NVIDIA driver ${driverVersion || ''} is too old for Speaker Identification.`,
        guidance: `Update your NVIDIA driver to ${LINUX_SPEAKRS_MIN_DRIVER} or newer, then re-check.`,
        links: [DRIVER_LINK],
      });
    }
    return buildResult({
      ready: false,
      status: 'unsupported_gpu',
      source: 'none',
      action: 'cpu_only',
      missingPiece: 'Turing or newer NVIDIA GPU (compute capability 7.5+)',
      reason: speakrs.error || 'Speaker Identification on Linux requires a Turing or newer NVIDIA GPU.',
      guidance: 'Transcription can use the CPU (int8). On Linux, Speaker Identification requires a Turing or newer NVIDIA GPU (no CPU fallback).',
    });
  }

  // Linux Summaries & Chat and Parakeet GPU both require a CUDA 13 driver (>= 580.65.06)
  if (statusCode === 'driverTooOld') {
    return buildResult({
      ready: false,
      status: 'driver_too_old',
      source: 'none',
      action: 'update_driver_and_recheck',
      missingPiece: `NVIDIA driver (${LINUX_SUMMARY_CUDA13_MIN_DRIVER}+)`,
      reason: linuxGpuStatus.error || `NVIDIA driver ${driverVersion || ''} does not support CUDA 13.`,
      guidance: `Update your NVIDIA driver to ${LINUX_SUMMARY_CUDA13_MIN_DRIVER} or newer, then re-check.`,
      links: [DRIVER_LINK],
    });
  }

  if (feature === 'summaries') {
    if (existingManaged) {
      return buildResult({
        ready: true,
        status: 'ready',
        source: 'managed_cuda_13',
        action: 'none',
        reason: 'Ready with AvaNevis pinned CUDA 13 runtime.',
      });
    }
    if (legacyCuda12Managed) {
      return buildResult({
        ready: true,
        status: 'ready',
        source: 'managed_cuda_12_legacy',
        action: 'repair_in_app',
        missingPiece: 'CUDA 13 runtime',
        reason: 'Running on a legacy CUDA 12 runtime. Repair to upgrade to CUDA 13.',
        guidance: 'Select Repair in Settings > Summaries & Chat to download the pinned CUDA 13 runtime.',
        runtimeOutdated: true,
      });
    }
    if (channel === 'store') {
      return buildResult({
        ready: false,
        status: 'missing_components',
        source: 'none',
        action: 'install_nvidia_and_recheck',
        missingPiece: 'CUDA 13 runtime',
        reason: 'Store builds cannot download executable CUDA runtimes, and Linux does not ship a bundled Store CUDA 13 Summaries runtime.',
        guidance: 'Install NVIDIA CUDA 13 Toolkit from NVIDIA, then select Re-check, or use the direct Linux build.',
        links: [CUDA_13_LINK],
      });
    }
    return buildResult({
      ready: false,
      status: 'download_available',
      source: 'none',
      action: 'download_in_app',
      missingPiece: 'CUDA 13 runtime',
      reason: 'NVIDIA GPU and CUDA 13 driver detected. Pinned llama.cpp CUDA 13 runtime is ready to download.',
      guidance: 'Download the pinned CUDA 13 runtime in app when setting up Summaries & Chat in Settings.',
    });
  }

  if (feature === 'parakeetGpu') {
    if (existingManaged) {
      return buildResult({
        ready: true,
        status: 'ready',
        source: 'managed_cuda_13',
        action: 'none',
        reason: 'Ready with AvaNevis pinned CUDA 13 + cuDNN 9 runtime.',
      });
    }
    if (channel === 'direct') {
      return buildResult({
        ready: false,
        status: 'download_available',
        source: 'none',
        action: 'download_in_app',
        missingPiece: 'CUDA 13 + cuDNN 9 runtime',
        reason: 'NVIDIA GPU and CUDA 13 driver detected.',
        guidance: 'Download the Parakeet CUDA 13 runtime from Settings > Transcription. CPU (int8) transcription is also available.',
      });
    }
    return buildResult({
      ready: false,
      status: 'missing_components',
      source: 'none',
      action: 'install_nvidia_and_recheck',
      missingPiece: 'CUDA 13 Toolkit and cuDNN 9 (for CUDA 13)',
      reason: 'Store builds cannot download executable CUDA runtimes.',
      guidance: 'Install NVIDIA CUDA 13 Toolkit and cuDNN 9 from NVIDIA, then select Re-check. CPU (int8) transcription does not need GPU setup.',
      links: [CUDA_13_LINK, CUDNN_13_LINK],
    });
  }

  return buildResult({
    ready: false,
    status: 'unsupported_platform',
    source: 'none',
    action: 'cpu_only',
    missingPiece: 'Supported feature',
    reason: `Unknown GPU feature: ${feature}`,
  });
}

function resolveFeatureGpuRuntime({
  platform = process.platform,
  arch = process.arch,
  channel = null,
  distributionMode = null,
  feature = 'parakeetGpu',
  systemCuda = null,
  linuxGpuStatus = null,
  existingManaged = false,
  legacyCuda12Managed = false,
} = {}) {
  const normalizedChannel = normalizeChannel(channel, distributionMode);
  const normalizedFeature = normalizeFeature(feature);

  if (platform === 'darwin') {
    if (arch === 'arm64') {
      return buildResult({
        ready: true,
        status: 'ready',
        source: 'apple_silicon',
        action: 'none',
        reason: 'Apple Silicon Metal, MLX, and CoreML acceleration is built in.',
      });
    }
    return buildResult({
      ready: false,
      status: 'unsupported_platform',
      source: 'none',
      action: 'cpu_only',
      missingPiece: 'Apple Silicon',
      reason: 'Intel Macs are not supported for Parakeet v3 transcription or local AI features.',
      guidance: 'Apple Silicon (arm64) is required on macOS for Parakeet v3, Speaker Identification, and Summaries & Chat.',
    });
  }

  if (platform === 'win32' && arch === 'x64') {
    return resolveWindowsFeature({
      channel: normalizedChannel,
      feature: normalizedFeature,
      systemCuda,
      existingManaged: Boolean(existingManaged),
      legacyCuda12Managed: Boolean(legacyCuda12Managed),
    });
  }

  if (platform === 'linux' && arch === 'x64') {
    return resolveLinuxFeature({
      channel: normalizedChannel,
      feature: normalizedFeature,
      linuxGpuStatus,
      existingManaged: Boolean(existingManaged),
      legacyCuda12Managed: Boolean(legacyCuda12Managed),
    });
  }

  return buildResult({
    ready: false,
    status: 'unsupported_platform',
    source: 'none',
    action: 'cpu_only',
    missingPiece: 'Supported platform',
    reason: 'GPU acceleration is not supported on this platform or architecture.',
    guidance: 'Recording and CPU (int8) transcription do not need GPU acceleration.',
  });
}

function resolveAllFeatureGpuRuntimes({
  platform = process.platform,
  arch = process.arch,
  channel = null,
  distributionMode = null,
  systemCuda = null,
  linuxGpuStatus = null,
  managedRuntimes = {},
} = {}) {
  const managed = managedRuntimes && typeof managedRuntimes === 'object' ? managedRuntimes : {};
  return {
    parakeetGpu: resolveFeatureGpuRuntime({
      platform,
      arch,
      channel,
      distributionMode,
      feature: 'parakeetGpu',
      systemCuda,
      linuxGpuStatus,
      existingManaged: Boolean(managed.parakeetGpu),
    }),
    summaries: resolveFeatureGpuRuntime({
      platform,
      arch,
      channel,
      distributionMode,
      feature: 'summaries',
      systemCuda,
      linuxGpuStatus,
      existingManaged: Boolean(managed.summaries),
      legacyCuda12Managed: Boolean(managed.summariesLegacyCuda12),
    }),
    diarization: resolveFeatureGpuRuntime({
      platform,
      arch,
      channel,
      distributionMode,
      feature: 'diarization',
      systemCuda,
      linuxGpuStatus,
      existingManaged: Boolean(managed.diarization),
    }),
  };
}

module.exports = {
  CUDA_13_MIN_COMPUTE_CAPABILITY,
  CUDA_SINGLE_MAJOR,
  GPU_CHANNELS,
  GPU_FEATURES,
  resolveAllFeatureGpuRuntimes,
  resolveFeatureGpuRuntime,
};
