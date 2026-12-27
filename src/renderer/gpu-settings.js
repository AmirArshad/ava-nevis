// Settings for the GPU: checks, status and guidance.

function renderStoreGpuStatusPanel(systemCuda, { isRechecking = false, recheckError = '' } = {}) {
  const panel = document.getElementById('store-gpu-panel');
  const statusBadge = document.getElementById('gpu-status-badge');
  const gpuDescription = document.getElementById('gpu-description');
  const gpuInfoEl = document.getElementById('gpu-info');
  const gpuActions = document.getElementById('gpu-actions');
  const componentsEl = document.getElementById('store-gpu-components');
  const featuresEl = document.getElementById('store-gpu-feature-list');
  const guidanceEl = document.getElementById('store-gpu-guidance');
  const guidanceTitle = document.getElementById('store-gpu-guidance-title');
  const guidanceBody = document.getElementById('store-gpu-guidance-body');
  const linksEl = document.getElementById('store-gpu-links');

  if (!panel) {
    return;
  }

  const vm = buildStoreGpuStatusViewModel(systemCuda, { isRechecking, recheckError });
  if (!vm) {
    return;
  }

  if (gpuInfoEl) gpuInfoEl.style.display = 'none';
  if (gpuActions) gpuActions.style.display = 'none';
  panel.hidden = false;

  if (statusBadge) {
    statusBadge.textContent = vm.badgeText;
    statusBadge.className = vm.badgeClass ? `setting-badge ${vm.badgeClass}` : 'setting-badge';
  }
  if (gpuDescription) {
    gpuDescription.textContent = vm.description;
  }

  if (componentsEl) {
    componentsEl.replaceChildren();
    for (const item of vm.components) {
      const card = document.createElement('div');
      card.className = 'store-gpu-component-card';
      card.dataset.componentId = item.id;

      const label = document.createElement('span');
      label.className = 'store-gpu-component-label';
      label.textContent = item.label;

      const value = document.createElement('span');
      value.className = `store-gpu-component-value ${item.tone}`;
      value.textContent = item.value;

      if (item.detail) {
        const detail = document.createElement('span');
        detail.className = 'store-gpu-component-detail';
        detail.textContent = item.detail;
        card.append(label, value, detail);
      } else {
        card.append(label, value);
      }
      componentsEl.appendChild(card);
    }
  }

  if (featuresEl) {
    featuresEl.replaceChildren();
    for (const feature of vm.features) {
      const row = document.createElement('div');
      row.className = 'store-gpu-feature-row';
      row.setAttribute('role', 'listitem');
      row.dataset.featureId = feature.id;

      const main = document.createElement('div');
      main.className = 'store-gpu-feature-main';

      const label = document.createElement('span');
      label.className = 'store-gpu-feature-label';
      label.textContent = feature.label;

      const detail = document.createElement('span');
      detail.className = 'store-gpu-feature-detail';
      detail.textContent = feature.detail;

      main.append(label, detail);

      const status = document.createElement('span');
      status.className = `store-gpu-feature-status ${feature.tone}`;
      status.textContent = feature.statusText;

      row.append(main, status);
      featuresEl.appendChild(row);
    }
  }

  if (guidanceEl) {
    if (vm.guidance && vm.guidance.visible) {
      guidanceEl.hidden = false;
      if (guidanceTitle) guidanceTitle.textContent = vm.guidance.title;
      if (guidanceBody) guidanceBody.textContent = vm.guidance.body;
      if (linksEl) renderOfficialGuidanceLinks(linksEl, vm.guidance.links || []);
    } else {
      guidanceEl.hidden = true;
    }
  }

  renderStoreGpuRecheckButton(vm);
}

function renderStoreGpuRecheckButton(vm) {
  const recheckBtn = document.getElementById('recheck-system-cuda-btn');
  if (recheckBtn && vm) {
    recheckBtn.textContent = vm.recheckButtonLabel;
    recheckBtn.disabled = vm.recheckDisabled;
  }
}

/** The GPU answer inside one system scan of Windows. */
function readScannedGpu(systemCuda) {
  const driver = (systemCuda && systemCuda.driver) || {};
  return {
    hasGPU: Boolean(driver.available),
    gpuName: driver.gpuName || null,
    ...(driver.probeError ? { probeError: driver.probeError } : {}),
  };
}

/** The CUDA answer inside one system scan of a Store build, as `check-cuda` gives it. */
function readScannedCuda(systemCuda) {
  const parakeet = systemCuda && systemCuda.backends && systemCuda.backends.parakeetGpu;
  return { installed: Boolean(parakeet && parakeet.ready), systemCuda };
}

async function recheckStoreSystemCuda() {
  if (isRecheckingSystemCuda || !window.electronAPI || typeof window.electronAPI.recheckSystemCuda !== 'function') {
    return;
  }
  isRecheckingSystemCuda = true;
  const isNewest = gpuStatusChecks.begin();
  let recheckError = '';
  renderStoreGpuStatusPanel(lastStoreSystemCudaStatus, { isRechecking: true });
  try {
    const refreshed = await window.electronAPI.recheckSystemCuda();
    if (isNewest()) {
      lastStoreSystemCudaStatus = refreshed;
      lastGpuCheckInfo = readScannedGpu(refreshed);
      lastCudaCheckInfo = readScannedCuda(refreshed);
      homePromptContext = {
        ...homePromptContext,
        hasNvidiaGpu: readHasNvidiaGpu(lastGpuCheckInfo, false),
        cudaInstalled: lastCudaCheckInfo.installed,
      };
    }
    if (typeof syncActivityPacingState === 'function') {
      syncActivityPacingState(transcriptionQueueState.jobs);
    }
    if (typeof renderActivityList === 'function') {
      renderActivityList();
    }
    if (typeof refreshTranscriptionEngineStatus === 'function') {
      await refreshTranscriptionEngineStatus().catch(() => {});
    }
    if (typeof refreshAiAddonSettings === 'function') {
      await refreshAiAddonSettings().catch(() => {});
    }
    if (typeof renderChatOnboardingAndComposer === 'function') {
      renderChatOnboardingAndComposer();
    }
    if (typeof refreshCurrentMeetingEmptySummaryPlaceholder === 'function') {
      refreshCurrentMeetingEmptySummaryPlaceholder();
    }
  } catch (error) {
    console.error('Failed to re-check system CUDA:', error);
    recheckError = error && error.message
      ? String(error.message)
      : 'Unable to re-check system CUDA right now.';
  } finally {
    isRecheckingSystemCuda = false;
    if (isNewest()) {
      renderStoreGpuStatusPanel(lastStoreSystemCudaStatus, { isRechecking: false, recheckError });
    } else {
      renderStoreGpuRecheckButton(buildStoreGpuStatusViewModel(lastStoreSystemCudaStatus));
    }
    if (typeof renderCudaMigrationCard === 'function') {
      renderCudaMigrationCard();
    }
  }
}

function getGpuStatusElements() {
  return {
    statusBadge: document.getElementById('gpu-status-badge'),
    gpuDescription: document.getElementById('gpu-description'),
    gpuInfoEl: document.getElementById('gpu-info'),
    storeGpuPanel: document.getElementById('store-gpu-panel'),
    gpuLabel1: document.getElementById('gpu-label-1'),
    gpuValue1: document.getElementById('gpu-value-1'),
    gpuLabel2: document.getElementById('gpu-label-2'),
    gpuValue2: document.getElementById('gpu-value-2'),
    gpuLabel3: document.getElementById('gpu-label-3'),
    gpuValue3: document.getElementById('gpu-value-3'),
    gpuRow3: document.getElementById('gpu-row-3'),
    gpuLabel4: document.getElementById('gpu-label-4'),
    gpuValue4: document.getElementById('gpu-value-4'),
    gpuRow4: document.getElementById('gpu-row-4'),
    installBtn: document.getElementById('install-gpu-btn'),
    uninstallBtn: document.getElementById('uninstall-gpu-btn'),
    gpuActions: document.getElementById('gpu-actions'),
  };
}

function resetGpuStatusCard(elements) {
  const { statusBadge, gpuValue3, gpuRow3, gpuValue4, gpuRow4, installBtn } = elements;
  const resetInstallButton = () => {
    installBtn.textContent = 'Install GPU acceleration';
    installBtn.dataset.mode = 'install';
    installBtn.title = 'Install CUDA libraries needed by AvaNevis';
  };
  resetInstallButton();

  statusBadge.textContent = 'Checking…';
  statusBadge.className = 'setting-badge';
  if (gpuRow3) {
    gpuRow3.hidden = false;
    gpuRow3.style.display = '';
  }
  if (gpuValue3) {
    gpuValue3.textContent = '';
    gpuValue3.className = 'info-value';
  }
  if (gpuRow4) {
    gpuRow4.hidden = true;
    gpuRow4.style.display = '';
  }
  if (gpuValue4) {
    gpuValue4.textContent = '';
    gpuValue4.className = 'info-value';
  }
}

function renderMacGpuStatus(elements, isAppleSilicon) {
  const {
    statusBadge, gpuLabel1, gpuValue1, gpuLabel2, gpuValue2, gpuLabel3, gpuValue3, gpuRow3, gpuLabel4, gpuValue4, gpuRow4,
    gpuActions,
  } = elements;
  if (isAppleSilicon) {
    // Apple Silicon - Metal always available
    gpuLabel1.textContent = 'GPU';
    gpuValue1.textContent = 'Apple Silicon (Metal)';
    gpuValue1.className = 'info-value success';

    gpuLabel2.textContent = 'Framework';
    gpuValue2.textContent = 'MLX (Metal acceleration)';
    gpuValue2.className = 'info-value success';

    gpuLabel3.textContent = 'Status';
    gpuValue3.textContent = 'Enabled by default';
    gpuValue3.className = 'info-value success';
    if (gpuRow3) gpuRow3.hidden = false;
    if (gpuLabel4) gpuLabel4.textContent = 'Diagnostics';
    if (gpuValue4) {
      gpuValue4.textContent = 'Built in on Apple Silicon. No extra setup needed.';
      gpuValue4.className = 'info-value';
    }
    if (gpuRow4) gpuRow4.hidden = false;

    statusBadge.textContent = 'Enabled (Metal)';
    statusBadge.classList.add('enabled');
  } else {
    // Intel Mac — Apple Silicon (arm64) is required on macOS
    gpuLabel1.textContent = 'Chip';
    gpuValue1.textContent = 'Intel (x64)';
    gpuValue1.className = 'info-value';

    gpuLabel2.textContent = 'Acceleration';
    gpuValue2.textContent = 'Unsupported on macOS (requires Apple Silicon)';
    gpuValue2.className = 'info-value warning';

    gpuLabel3.textContent = 'Framework';
    gpuValue3.textContent = 'Apple Silicon required (Parakeet v3 / MLX / CoreML)';
    gpuValue3.className = 'info-value';
    if (gpuRow3) gpuRow3.hidden = false;
    if (gpuLabel4) gpuLabel4.textContent = 'Diagnostics';
    if (gpuValue4) {
      gpuValue4.textContent = 'Apple Silicon (arm64) is required on macOS for Parakeet v3 and local AI.';
      gpuValue4.className = 'info-value';
    }
    if (gpuRow4) gpuRow4.hidden = false;

    statusBadge.textContent = 'Apple Silicon required';
    statusBadge.classList.add('disabled');
  }

  // Hide install/uninstall buttons on macOS (MLX is bundled)
  gpuActions.style.display = 'none';
}

function renderWindowsGpuStatus(elements, platform, gpuInfo) {
  const {
    statusBadge, gpuDescription, gpuLabel1, gpuValue1, gpuLabel2, gpuValue2, gpuLabel3, gpuValue3, gpuRow3, gpuLabel4, gpuValue4,
    gpuRow4, installBtn, gpuActions,
  } = elements;
  const hasGpu = Boolean(gpuInfo && gpuInfo.hasGPU);
  const systemCuda = (gpuInfo && gpuInfo.systemCuda) || null;
  const directGuidance = typeof buildDirectGpuSettingsGuidance === 'function'
    ? buildDirectGpuSettingsGuidance({ platform, arch: homePromptContext.arch || 'x64', gpuInfo, systemCuda })
    : null;
  gpuDescription.textContent = (directGuidance && directGuidance.description)
    || 'Speaker Identification uses your NVIDIA driver directly. GPU transcription and Summaries & Chat download their own CUDA 13 files when you set them up.';
  const badgeLabel = (directGuidance && directGuidance.statusLabel) || (hasGpu ? 'Driver detected' : 'CPU only');
  const isUnchecked = Boolean(!hasGpu && gpuInfo && gpuInfo.probeError);
  const isDirectCpuOnly = !hasGpu || badgeLabel === 'CPU only';
  const isDirectDriverTooOld = badgeLabel === 'Driver update needed';
  const detectedDriverVersion = (systemCuda && systemCuda.driver && typeof systemCuda.driver.driverVersion === 'string' && systemCuda.driver.driverVersion.trim())
    ? systemCuda.driver.driverVersion.trim()
    : '';
  const hasSystemCuda13 = Boolean(systemCuda && systemCuda.cuda13 && systemCuda.cuda13.version);
  const cudnnInstallations = systemCuda && systemCuda.cudnn9 && Array.isArray(systemCuda.cudnn9.installations)
    ? systemCuda.cudnn9.installations
    : [];
  const hasVerifiedCudnn13 = Boolean(
    systemCuda
    && systemCuda.cudnn9
    && systemCuda.cudnn9.found
    && (cudnnInstallations.length > 0
      ? cudnnInstallations.some((item) => item && item.cudaMajor === 13)
      : systemCuda.cudnn9.cudaMajor === 13),
  );

  gpuLabel1.textContent = 'GPU detected';
  gpuValue1.textContent = hasGpu
    ? (gpuInfo.gpuName || 'NVIDIA GPU')
    : (isUnchecked ? 'Could not check' : 'No NVIDIA GPU detected');
  gpuValue1.className = hasGpu && !isDirectCpuOnly ? 'info-value success' : 'info-value warning';

  gpuLabel2.textContent = 'NVIDIA driver';
  if (!hasGpu) {
    gpuValue2.textContent = isUnchecked ? 'Could not check' : 'Not detected';
    gpuValue2.className = 'info-value warning';
  } else if (isDirectDriverTooOld) {
    gpuValue2.textContent = detectedDriverVersion
      ? `${detectedDriverVersion} · Update needed`
      : 'Update needed';
    gpuValue2.className = 'info-value warning';
  } else {
    gpuValue2.textContent = detectedDriverVersion || 'Detected';
    gpuValue2.className = 'info-value';
  }

  gpuLabel3.textContent = 'GPU setup';
  if (!isDirectCpuOnly && !isDirectDriverTooOld && hasSystemCuda13) {
    gpuValue3.textContent = hasVerifiedCudnn13
      ? `System CUDA ${systemCuda.cuda13.version} · cuDNN 9`
      : `System CUDA ${systemCuda.cuda13.version}`;
    gpuValue3.className = 'info-value';
    if (gpuRow3) gpuRow3.hidden = false;
  } else if (isDirectCpuOnly) {
    gpuValue3.textContent = 'CPU (int8) transcription';
    gpuValue3.className = 'info-value';
    if (gpuRow3) gpuRow3.hidden = false;
  } else {
    gpuValue3.textContent = '';
    gpuValue3.className = 'info-value';
    if (gpuRow3) gpuRow3.hidden = true;
  }

  if (gpuLabel4) gpuLabel4.textContent = 'Diagnostics';
  if (gpuValue4) {
    gpuValue4.textContent = '';
    gpuValue4.className = 'info-value';
  }
  if (gpuRow4) gpuRow4.hidden = true;

  statusBadge.textContent = badgeLabel;
  statusBadge.classList.add(!isDirectCpuOnly && !isDirectDriverTooOld ? 'enabled' : 'disabled');
  gpuActions.style.display = 'none';
  installBtn.disabled = true;
}

function renderLinuxGpuStatus(elements, platform, gpuInfo, cudaInfo) {
  const {
    statusBadge, gpuDescription, gpuLabel1, gpuValue1, gpuLabel2, gpuValue2, gpuLabel3, gpuValue3, gpuRow3, gpuLabel4, gpuValue4,
    gpuRow4, installBtn, uninstallBtn, gpuActions,
  } = elements;
  const hasGpu = Boolean(gpuInfo && gpuInfo.hasGPU);
  const isUnchecked = Boolean(gpuInfo && gpuInfo.probeError);
  const legacyRuntime = shouldShowGpuUninstallButton(platform, cudaInfo);
  const unsupportedCopy = getUnsupportedGpuSettingsCopy(platform);
  const directGuidance = typeof buildDirectGpuSettingsGuidance === 'function'
    ? buildDirectGpuSettingsGuidance({ platform, arch: homePromptContext.arch || 'x64', gpuInfo, cudaInfo })
    : null;
  const computeCap = (gpuInfo && gpuInfo.computeCapability) || null;
  const isPreTuring = hasGpu && computeCap != null && computeCap !== '' && Number(computeCap) < 7.5;
  const linuxDriverVersion = (gpuInfo && typeof gpuInfo.driverVersion === 'string' && gpuInfo.driverVersion.trim())
    ? gpuInfo.driverVersion.trim()
    : ((cudaInfo && typeof cudaInfo.driverVersion === 'string' && cudaInfo.driverVersion.trim())
      ? cudaInfo.driverVersion.trim()
      : '');

  const isDriverTooOld = Boolean(directGuidance && directGuidance.statusLabel === 'Driver update needed');
  gpuDescription.textContent = hasGpu && !isPreTuring && !isDriverTooOld && !isUnchecked
    ? getLinuxCudaSettingsDescription()
    : ((directGuidance && directGuidance.description) || unsupportedCopy.description);

  gpuLabel1.textContent = 'GPU detected';
  gpuValue1.textContent = hasGpu
    ? (gpuInfo.gpuName || 'NVIDIA GPU')
    : (isUnchecked ? 'Could not check' : 'No NVIDIA GPU detected');
  gpuValue1.className = hasGpu && !isPreTuring ? 'info-value success' : 'info-value warning';

  gpuLabel2.textContent = 'NVIDIA driver';
  if (isUnchecked) {
    gpuValue2.textContent = 'Could not check';
  } else {
    gpuValue2.textContent = hasGpu ? `${linuxDriverVersion || 'Detected'}${isDriverTooOld ? ' · Update needed' : ''}` : 'Not detected';
  }
  gpuValue2.className = hasGpu && !isDriverTooOld && !isUnchecked ? 'info-value' : 'info-value warning';

  gpuLabel3.textContent = 'GPU setup';
  if (legacyRuntime) {
    gpuValue3.textContent = 'Older CUDA 12 runtime installed';
    gpuValue3.className = 'info-value warning';
    if (gpuRow3) gpuRow3.hidden = false;
  } else if (!hasGpu || isPreTuring) {
    gpuValue3.textContent = 'CPU (int8) transcription';
    gpuValue3.className = 'info-value';
    if (gpuRow3) gpuRow3.hidden = false;
  } else {
    gpuValue3.textContent = '';
    gpuValue3.className = 'info-value';
    if (gpuRow3) gpuRow3.hidden = true;
  }

  if (gpuLabel4) gpuLabel4.textContent = 'Diagnostics';
  if (gpuValue4) {
    gpuValue4.textContent = '';
    gpuValue4.className = 'info-value';
  }
  if (gpuRow4) gpuRow4.hidden = true;

  statusBadge.textContent = (directGuidance && directGuidance.statusLabel)
    || (hasGpu && !isPreTuring ? 'Driver detected' : unsupportedCopy.statusLabel);
  statusBadge.classList.add(hasGpu && !isPreTuring && !isDriverTooOld && !isUnchecked ? 'enabled' : 'disabled');
  installBtn.style.display = 'none';
  installBtn.disabled = true;
  uninstallBtn.style.display = legacyRuntime ? 'block' : 'none';
  gpuActions.style.display = legacyRuntime ? 'flex' : 'none';
}

function renderUnsupportedGpuStatus(elements, platform) {
  const {
    statusBadge, gpuDescription, gpuLabel1, gpuValue1, gpuLabel2, gpuValue2, gpuLabel3, gpuValue3, gpuRow3, gpuLabel4, gpuValue4,
    gpuRow4, installBtn, gpuActions,
  } = elements;
  const copy = getUnsupportedGpuSettingsCopy(platform);
  gpuDescription.textContent = copy.description;
  gpuLabel1.textContent = 'Platform';
  gpuValue1.textContent = platform || 'unknown';
  gpuValue1.className = 'info-value';
  gpuLabel2.textContent = 'Acceleration';
  gpuValue2.textContent = 'CPU only';
  gpuValue2.className = 'info-value';
  gpuLabel3.textContent = 'GPU setup';
  gpuValue3.textContent = copy.statusLabel;
  gpuValue3.className = 'info-value warning';
  if (gpuRow3) gpuRow3.hidden = false;
  if (gpuLabel4) gpuLabel4.textContent = 'Diagnostics';
  if (gpuValue4) {
    gpuValue4.textContent = copy.diagnostics;
    gpuValue4.className = 'info-value';
  }
  if (gpuRow4) gpuRow4.hidden = false;
  statusBadge.textContent = copy.statusLabel;
  statusBadge.classList.add('disabled');
  gpuActions.style.display = 'none';
  installBtn.disabled = true;
}

function renderFailedGpuStatus(elements) {
  const { statusBadge, gpuDescription, gpuValue1, gpuValue2, gpuRow3, gpuRow4, gpuActions } = elements;
  statusBadge.textContent = 'Error';
  statusBadge.classList.add('disabled');
  gpuDescription.textContent = 'Failed to detect system configuration.';
  if (gpuValue1) {
    gpuValue1.textContent = 'Unavailable';
    gpuValue1.className = 'info-value';
  }
  if (gpuValue2) {
    gpuValue2.textContent = 'Unavailable';
    gpuValue2.className = 'info-value';
  }
  if (gpuRow3) gpuRow3.hidden = true;
  if (gpuRow4) gpuRow4.hidden = true;
  if (gpuActions) gpuActions.style.display = 'none';
}

/** Tells every view that depends on the GPU, the platform or the CUDA files about the result of a check. */
function refreshGpuDependentViews(ctaState, arch, checkFailed) {
  if (checkFailed) {
    const directGpuGuidanceEl = document.getElementById('direct-gpu-guidance');
    if (directGpuGuidanceEl) {
      directGpuGuidanceEl.hidden = true;
    }
  } else if (typeof renderDirectGpuSettingsGuidance === 'function') {
    renderDirectGpuSettingsGuidance({
      platform: ctaState.platform,
      arch,
      gpuInfo: ctaState.gpuInfo,
      cudaInfo: ctaState.cudaInfo,
      systemCuda: (ctaState.gpuInfo && ctaState.gpuInfo.systemCuda) || null,
      isStoreBuild: Boolean(ctaState.distributionMode && ctaState.distributionMode.isStoreBuild),
    });
  }
  if (typeof syncActivityPacingState === 'function') {
    syncActivityPacingState(transcriptionQueueState.jobs);
  }
  if (typeof renderActivityList === 'function') {
    renderActivityList();
  }
  updateHomeAiAddonCTA(aiAddonStatusSnapshot);
  if (typeof renderChatOnboardingAndComposer === 'function') {
    renderChatOnboardingAndComposer();
  }
  if (typeof refreshCurrentMeetingEmptySummaryPlaceholder === 'function') {
    refreshCurrentMeetingEmptySummaryPlaceholder();
  }
  if (aiAddonStatusSnapshot && typeof updateAiAddonSettings === 'function') {
    updateAiAddonSettings(aiAddonStatusSnapshot);
  }
  if (typeof renderCudaMigrationCard === 'function') {
    renderCudaMigrationCard();
  }
}

/** True or false only after an answer; null when the check failed, which says nothing about the computer. */
function readHasNvidiaGpu(gpuInfo, checkFailed) {
  if (gpuInfo ? gpuInfo.probeError && !gpuInfo.hasGPU : checkFailed) return null;
  return Boolean(gpuInfo && gpuInfo.hasGPU);
}

/**
 * The Re-check button of direct builds. Windows keeps the last good answer, so there a new scan is asked for, and
 * the page shows that one also when it failed.
 */
async function recheckDirectGpu() {
  const button = document.getElementById('direct-gpu-recheck-btn');
  if (button) button.disabled = true;
  try {
    let scan = null;
    if (homePromptContext.platform === 'win32') {
      scan = await window.electronAPI.recheckSystemCuda().catch((error) => {
        console.warn('Could not re-check the NVIDIA GPU:', error);
        return { driver: { available: false, probeError: (error && error.message) || 'The check did not work.' } };
      });
    }
    await checkGPUStatus(scan);
    await Promise.allSettled([refreshTranscriptionEngineStatus(), refreshAiAddonSettings()]);
  } finally {
    if (button) button.disabled = false;
  }
}

/**
 * Ends when the result of the newest check is shown, also for a caller whose own check was replaced.
 * `scan` is a system scan of Windows that was just made: the page then shows that one and asks for no other.
 */
async function checkGPUStatus(scan = null) {
  let check = runGpuStatusCheck(scan);
  newestGpuStatusCheck = check;
  await check;
  while (check !== newestGpuStatusCheck) {
    check = newestGpuStatusCheck;
    await check;
  }
}

async function runGpuStatusCheck(scan) {
  const isNewest = gpuStatusChecks.begin();
  const elements = getGpuStatusElements();
  const { gpuDescription, gpuInfoEl, storeGpuPanel } = elements;
  const ctaState = { platform: null, gpuInfo: null, cudaInfo: null, distributionMode: null };
  let checkFailed = false;
  resetGpuStatusCard(elements);

  try {
    // Get platform and distribution mode info
    const platform = await window.electronAPI.getPlatform();
    const distributionMode = await getCachedDistributionMode();
    if (!isNewest()) return;
    ctaState.platform = platform;
    ctaState.distributionMode = distributionMode;

    if (shouldShowStoreGpuStatusPanel({ platform, distributionMode })) {
      const cudaInfo = scan ? readScannedCuda(scan) : await window.electronAPI.checkCUDA();
      ctaState.cudaInfo = cudaInfo;
      const systemCuda = (cudaInfo && cudaInfo.systemCuda)
        || (typeof window.electronAPI.recheckSystemCuda === 'function'
          ? await window.electronAPI.recheckSystemCuda()
          : null);
      if (!isNewest()) return;
      lastStoreSystemCudaStatus = systemCuda;
      ctaState.gpuInfo = readScannedGpu(systemCuda);
      renderStoreGpuStatusPanel(systemCuda, { isRechecking: false });
      return;
    }

    if (storeGpuPanel) {
      storeGpuPanel.hidden = true;
    }
    if (gpuInfoEl) {
      gpuInfoEl.style.display = '';
    }

    if (platform === 'darwin') {
      // ============ macOS: Show Metal/MLX Status ============
      gpuDescription.textContent = 'Uses Apple Silicon GPU acceleration (Metal) automatically for faster transcription.';
      
      // Check if Apple Silicon
      const arch = await window.electronAPI.getArch();
      if (!isNewest()) return;
      const isAppleSilicon = arch === 'arm64';
      renderMacGpuStatus(elements, isAppleSilicon);
    } else if (platform === 'win32') {
      // Direct Windows (Decision C1, H-8): system CUDA 13 detection runs in
      // direct builds too. Verified system CUDA 13 is reported when present;
      // otherwise Parakeet GPU and Summaries & Chat offer explicit in-app
      // downloads of their pinned CUDA 13 runtimes.
      const gpuInfo = scan ? { ...readScannedGpu(scan), systemCuda: scan } : await window.electronAPI.checkGPU();
      if (!isNewest()) return;
      ctaState.gpuInfo = gpuInfo;
      renderWindowsGpuStatus(elements, platform, gpuInfo);
    } else if (platform === 'linux') {
      // Linux (H-7): Speaker ID uses the NVIDIA driver directly; Summaries & Chat
      // and Parakeet GPU have separate CUDA 13 requirements. A leftover managed
      // CUDA 12 tree from an earlier version can only be uninstalled here.
      const gpuInfo = await window.electronAPI.checkGPU();
      ctaState.gpuInfo = gpuInfo;
      const cudaInfo = await window.electronAPI.checkCUDA();
      if (!isNewest()) return;
      ctaState.cudaInfo = cudaInfo;
      renderLinuxGpuStatus(elements, platform, gpuInfo, cudaInfo);
    } else {
      renderUnsupportedGpuStatus(elements, platform);
    }
  } catch (error) {
    checkFailed = true;
    console.error('Failed to check GPU status:', error);
    if (isNewest()) renderFailedGpuStatus(elements);
  } finally {
    updateGPUCTA(ctaState);
    updateCudaRuntimeWarning(ctaState);
    let arch = homePromptContext.arch;
    try {
      arch = await window.electronAPI.getArch();
    } catch (_error) {
      arch = homePromptContext.arch;
    }
    if (!isNewest()) return;
    homePromptContext = {
      platform: ctaState.platform,
      arch,
      hasNvidiaGpu: readHasNvidiaGpu(ctaState.gpuInfo, checkFailed),
      cudaInstalled: Boolean(ctaState.cudaInfo && ctaState.cudaInfo.installed),
    };
    lastGpuCheckInfo = ctaState.gpuInfo || lastGpuCheckInfo;
    lastCudaCheckInfo = ctaState.cudaInfo || lastCudaCheckInfo;
    refreshGpuDependentViews(ctaState, arch, checkFailed);
  }
}

// The Record-tab "set up GPU runtime" CTA and the CUDA runtime warning only
// ever served the Linux managed CUDA 12 install, which was retired in H-7.
// Nothing installs a CUDA runtime now, so both stay hidden.
function updateGPUCTA() {
  const cta = document.getElementById('gpu-cta');
  if (cta) cta.style.display = 'none';
}

function updateCudaRuntimeWarning() {
  const warning = document.getElementById('cuda-runtime-warning');
  if (warning) warning.style.display = 'none';
}

function setupGPUCTA() {
  const cta = document.getElementById('gpu-cta');
  if (cta) {
    cta.addEventListener('click', () => {
      activateTab('settings');
    });
  }

  const warningAction = document.getElementById('cuda-runtime-warning-action');
  if (warningAction) {
    warningAction.addEventListener('click', () => {
      activateTab('settings');
    });
  }
}

async function refreshHomePrompts() {
  try {
    await checkGPUStatus();
  } catch (error) {
    console.warn('Could not refresh home setup prompts:', error);
  }
}

async function uninstallGPUAcceleration() {
  const confirmed = confirm(
    'Remove the older AvaNevis CUDA 12 runtime? Other CUDA versions on this computer will not be modified.\n\n' +
    getLinuxCudaUninstallConfirmSuffix() +
    'Continue?'
  );

  if (!confirmed) return;

  const statusBadge = document.getElementById('gpu-status-badge');
  statusBadge.textContent = 'Uninstalling…';
  statusBadge.className = 'setting-badge';

  try {
    await window.electronAPI.uninstallGPU();
    if (typeof clearResolvedDownloadFailures === 'function') {
      clearResolvedDownloadFailures('legacy-cuda12');
    }
    await checkGPUStatus();
    await refreshAiAddonSettings();
    alert(
      'The older AvaNevis CUDA 12 runtime was uninstalled.\n\n' +
      'Other CUDA runtimes used by other applications were not removed.',
    );
  } catch (error) {
    console.error('Uninstall failed:', error);
    // The badge still says that the removal runs, and a part of it may have happened.
    await checkGPUStatus();
    if (isGpuRuntimeActionBusyError(error)) {
      alert(formatGpuRuntimeBusyAlertMessage(error));
    } else {
      alert(
        'Failed to uninstall the older AvaNevis CUDA 12 runtime.\n\n' +
        'No changes were made to system CUDA runtimes used by other applications.',
      );
    }
  }
}

function appendGPULog(text) {
  const logOutput = document.getElementById('gpu-log-output');
  logOutput.textContent += text;
  logOutput.scrollTop = logOutput.scrollHeight;
}

// ============================================================================
// v0.5.0 Workstream F & G — GPU links, Mic preflight, Settings sync, Storage & ZIP export
// ============================================================================

function createExternalLinkIcon() {
  if (typeof document === 'undefined' || typeof document.createElementNS !== 'function') {
    return null;
  }
  const svgNs = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNs, 'svg');
  svg.setAttribute('class', 'store-gpu-link-icon');
  svg.setAttribute('width', '11');
  svg.setAttribute('height', '11');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const boxPath = document.createElementNS(svgNs, 'path');
  boxPath.setAttribute('d', 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6');
  const arrowHead = document.createElementNS(svgNs, 'polyline');
  arrowHead.setAttribute('points', '15 3 21 3 21 9');
  const arrowStem = document.createElementNS(svgNs, 'line');
  arrowStem.setAttribute('x1', '10');
  arrowStem.setAttribute('y1', '14');
  arrowStem.setAttribute('x2', '21');
  arrowStem.setAttribute('y2', '3');

  svg.append(boxPath, arrowHead, arrowStem);
  return svg;
}

function renderOfficialGuidanceLinks(container, links) {
  if (!container) return;
  container.replaceChildren();
  const list = Array.isArray(links) ? links : [];
  for (const link of list) {
    if (!link || typeof link.url !== 'string' || !link.url.startsWith('https://')) {
      continue;
    }
    const anchor = document.createElement('a');
    anchor.className = 'store-gpu-link';
    anchor.href = link.url;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.textContent = link.label || link.url;
    const icon = createExternalLinkIcon();
    if (icon && typeof anchor.appendChild === 'function') {
      anchor.appendChild(icon);
    }
    container.appendChild(anchor);
  }
}

function renderInlineGpuGuidanceBox(container, guidance) {
  if (!container) return;
  const links = Array.isArray(guidance && guidance.links)
    ? guidance.links.filter((l) => l && typeof l.url === 'string' && l.url.startsWith('https://'))
    : [];
  if (!guidance || (!guidance.missingComponent && links.length === 0)) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.replaceChildren();
  if (guidance.title) {
    const titleEl = document.createElement('p');
    titleEl.className = 'inline-gpu-guidance-title';
    titleEl.textContent = guidance.title;
    container.appendChild(titleEl);
  }
  if (guidance.message) {
    const bodyEl = document.createElement('p');
    bodyEl.className = 'inline-gpu-guidance-body';
    bodyEl.textContent = guidance.message;
    container.appendChild(bodyEl);
  }
  if (links.length > 0) {
    const linksEl = document.createElement('div');
    linksEl.className = 'store-gpu-links';
    renderOfficialGuidanceLinks(linksEl, links);
    container.appendChild(linksEl);
  }
  container.hidden = false;
}

function renderDirectGpuSettingsGuidance({ platform, arch, gpuInfo, cudaInfo, systemCuda = null, isStoreBuild = false } = {}) {
  const container = document.getElementById('direct-gpu-guidance');
  const titleEl = document.getElementById('direct-gpu-guidance-title');
  const bodyEl = document.getElementById('direct-gpu-guidance-body');
  const linksEl = document.getElementById('direct-gpu-guidance-links');
  if (!container) return;
  if (isStoreBuild || typeof buildDirectGpuSettingsGuidance !== 'function') {
    container.hidden = true;
    if (titleEl) titleEl.textContent = '';
    if (bodyEl) bodyEl.textContent = '';
    if (linksEl) linksEl.replaceChildren();
    return;
  }
  const guidance = buildDirectGpuSettingsGuidance({ platform, arch, gpuInfo, cudaInfo, systemCuda });
  const hasLinks = Boolean(guidance && Array.isArray(guidance.links) && guidance.links.length > 0);
  if (!guidance || (!guidance.guidanceTitle && !hasLinks)) {
    container.hidden = true;
    if (titleEl) titleEl.textContent = '';
    if (bodyEl) bodyEl.textContent = '';
    if (linksEl) linksEl.replaceChildren();
    return;
  }
  if (titleEl) titleEl.textContent = guidance.guidanceTitle || '';
  if (bodyEl) bodyEl.textContent = guidance.guidanceBody || '';
  if (linksEl) renderOfficialGuidanceLinks(linksEl, guidance.links || []);
  const recheckBtn = document.getElementById('direct-gpu-recheck-btn');
  if (recheckBtn) recheckBtn.hidden = guidance.canRecheck !== true;
  container.hidden = false;

  // Never duplicate diagnostics text in #gpu-row-4 while #direct-gpu-guidance is visible.
  const gpuRow4 = document.getElementById('gpu-row-4');
  const gpuValue4 = document.getElementById('gpu-value-4');
  if (gpuRow4) {
    gpuRow4.hidden = true;
    gpuRow4.style.display = '';
  }
  if (gpuValue4) {
    gpuValue4.textContent = '';
    gpuValue4.className = 'info-value';
  }
}
