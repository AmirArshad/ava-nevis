// What each step of the onboarding wizard shows. onboarding-wizard-helpers.js exports these builders too.
(function initOnboardingWizardStepHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./record-banner-helpers'),
      require('./history-detail-helpers'),
      require('./gpu-status-helpers'),
      require('./transcription-engine-helpers'),
      require('./cuda-migration-helpers'),
      require('./app-repair-helpers'),
      require('./formatters'),
      require('./error-message-helpers'),
      require('./transcription-error-helpers'),
      require('./ai-addon-error-helpers'),
    );
    return;
  }

  root.onboardingWizardStepHelpers = factory(
    root.recordBannerHelpers,
    root.historyDetailHelpers,
    root.gpuStatusHelpers,
    root.transcriptionEngineHelpers,
    root.cudaMigrationHelpers,
    root.appRepairHelpers,
    root.formatters,
    root.errorMessageHelpers,
    root.transcriptionErrorHelpers,
    root.aiAddonErrorHelpers,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildOnboardingWizardStepHelpers(
  recordBannerHelpers,
  historyDetailHelpers,
  gpuStatusHelpers,
  transcriptionEngineHelpers,
  cudaMigrationHelpers,
  appRepairHelpers,
  formatters,
  errorMessageHelpers,
  transcriptionErrorHelpers,
  aiAddonErrorHelpers,
) {
  'use strict';

  const LINUX_SPEAKRS_MIN_DRIVER = '525.60.13';
  const LINUX_CUDA13_MIN_DRIVER = '580.65.06';

  const ACTIVE_PARAKEET_STATES = new Set([
    'checking-device',
    'downloading',
    'verifying',
    'waiting-for-validation',
    'validating',
  ]);

  const TIER_LABELS = Object.freeze({
    compact: 'Compact',
    balanced: 'Balanced',
    'high-capability': 'Large',
  });

  const CAPTURE_MODE_OPTIONS = Object.freeze([
    { value: 'mic-and-desktop', label: 'Mic and desktop audio' },
    { value: 'mic-only', label: 'Microphone only' },
    { value: 'desktop-only', label: 'Desktop audio only' },
  ]);

  /** What a step shows about a failure: the sentence, and the technical text for Details. */
  function errorFields(error) {
    const { message, details } = errorMessageHelpers.shownError(error);
    return { errorText: message, errorDetails: details };
  }

  /** Why an engine cannot run on this computer, or '' when main gives no reason that a person can use. */
  function describeUnsupported(engine, status) {
    const view = transcriptionErrorHelpers.describeEngineError(status, { engine, action: '' });
    return view.known ? view.message : '';
  }

  /** Why an add-on cannot run on this computer. A reason that nobody knows becomes what the add-on needs. */
  function describeAddonLimit(feature, reason, needs, { isStoreBuild, platform }) {
    const view = aiAddonErrorHelpers.describeAddonError(String(reason), { feature, isStoreBuild, platform });
    return view.known ? view.message : needs;
  }

  function resolveFormatBytes(fn) {
    return typeof fn === 'function' ? fn : formatters.formatBytes;
  }

  function compareDriverVersions(versionA, versionB) {
    const parse = (raw) => {
      const text = String(raw == null ? '' : raw).trim();
      if (!/^\d+(?:\.\d+)*$/.test(text)) return null;
      return text.split('.').map((part) => Number(part));
    };
    const a = parse(versionA);
    const b = parse(versionB);
    if (!a || !b) return null;
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i += 1) {
      const va = a[i] || 0;
      const vb = b[i] || 0;
      if (va !== vb) return va < vb ? -1 : 1;
    }
    return 0;
  }

  function resolveDriverVersion({ gpuInfo = null, cudaInfo = null, systemCuda = null } = {}) {
    const candidate = (gpuInfo && gpuInfo.driverVersion)
      || (systemCuda && systemCuda.driver && systemCuda.driver.driverVersion)
      || (cudaInfo && cudaInfo.driverVersion)
      || '';
    return String(candidate || '').trim();
  }

  function resolveComputeCapability({ gpuInfo = null, systemCuda = null } = {}) {
    const raw = (gpuInfo && gpuInfo.computeCapability != null && gpuInfo.computeCapability !== '')
      ? gpuInfo.computeCapability
      : (systemCuda && systemCuda.driver && systemCuda.driver.computeCapability != null && systemCuda.driver.computeCapability !== ''
        ? systemCuda.driver.computeCapability
        : null);
    if (raw == null || raw === '') return null;
    const numeric = Number(raw);
    return Number.isFinite(numeric) ? numeric : null;
  }

  function hasDetectedNvidiaGpu({ hasNvidiaGpu = false, gpuInfo = null, systemCuda = null } = {}) {
    return Boolean(
      hasNvidiaGpu
      || (gpuInfo && gpuInfo.hasGPU === true)
      || (systemCuda && systemCuda.driver && systemCuda.driver.available === true),
    );
  }

  function isLinuxDriverBelow(driverVersion, minVersion) {
    if (!driverVersion) return false;
    const cmp = compareDriverVersions(driverVersion, minVersion);
    return cmp !== null && cmp < 0;
  }

  // Summaries & Chat reports itself unsupported until the CUDA probe answers.
  function isSummaryDeviceCheckPending(aiStatus) {
    const models = aiStatus && aiStatus.summaryLibrary && aiStatus.summaryLibrary.models;
    return Array.isArray(models)
      && models.some((model) => model && model.fit && model.fit.status === 'runtime_checking');
  }

  function detectLegacyCudaContext({
    platform = '',
    isStoreBuild = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    parakeetStatus = null,
    parakeetCudaStatus = null,
    aiStatus = null,
  } = {}) {
    if (!cudaMigrationHelpers || typeof cudaMigrationHelpers.detectCudaMigrationState !== 'function') {
      return { visible: false, hasLegacyItems: false };
    }
    return cudaMigrationHelpers.detectCudaMigrationState({
      platform,
      distributionMode: { isStoreBuild: Boolean(isStoreBuild), allowsRuntimeCodeDownload: !isStoreBuild },
      gpuInfo,
      cudaInfo,
      systemCuda,
      parakeetEngineStatus: parakeetStatus,
      parakeetCudaStatus,
      aiStatus,
    });
  }

  // Linux GPU checks return only the GPU name, so the Summaries & Chat gate is
  // what reports a driver or GPU that cannot run CUDA 13.
  function getLinuxSummaryGpuBlocker(aiStatus) {
    const availability = aiStatus && aiStatus.features && aiStatus.features.summary && aiStatus.features.summary.availability;
    if (!availability || availability.supported !== false || isSummaryDeviceCheckPending(aiStatus)) {
      return '';
    }
    const reason = String(availability.reason || '').trim();
    if (!/driver|cuda\s*13|turing|580/i.test(reason)) return '';
    const view = aiAddonErrorHelpers.describeAddonError(reason, { feature: 'summary' });
    return view.known ? view.message : 'Summaries & Chat cannot use this GPU at the moment.';
  }

  // ==========================================================================
  // Step 1: CUDA / GPU Check View
  // ==========================================================================

  function buildOnboardingCudaStepView({
    platform = '',
    arch = '',
    isStoreBuild = false,
    hasNvidiaGpu = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    parakeetStatus = null,
    parakeetCudaStatus = null,
    aiStatus = null,
    isRechecking = false,
    recheckError = '',
  } = {}) {
    const normalizedPlatform = String(platform || '').trim().toLowerCase();
    const effectiveSystemCuda = systemCuda || (gpuInfo && gpuInfo.systemCuda) || null;
    const driverInfo = effectiveSystemCuda && effectiveSystemCuda.driver ? effectiveSystemCuda.driver : null;
    const gpuName = (gpuInfo && gpuInfo.gpuName) || (driverInfo && driverInfo.gpuName) || 'NVIDIA GPU';
    const driverVersion = resolveDriverVersion({ gpuInfo, cudaInfo, systemCuda: effectiveSystemCuda });
    const computeCap = resolveComputeCapability({ gpuInfo, systemCuda: effectiveSystemCuda });
    const migration = detectLegacyCudaContext({
      platform: normalizedPlatform,
      isStoreBuild,
      gpuInfo,
      cudaInfo,
      systemCuda: effectiveSystemCuda,
      parakeetStatus,
      parakeetCudaStatus,
      aiStatus,
    });
    const hasLegacyCuda12 = Boolean(migration && migration.visible && migration.hasLegacyItems);
    const nvidiaDriverUrl = (gpuStatusHelpers && gpuStatusHelpers.STORE_NVIDIA_URLS && gpuStatusHelpers.STORE_NVIDIA_URLS.nvidiaDrivers)
      || 'https://www.nvidia.com/drivers';

    if (normalizedPlatform === 'win32' && isStoreBuild === true) {
      const storeVm = gpuStatusHelpers && typeof gpuStatusHelpers.buildStoreGpuStatusViewModel === 'function'
        ? gpuStatusHelpers.buildStoreGpuStatusViewModel(effectiveSystemCuda, { isRechecking, recheckError })
        : null;
      const isReady = Boolean(effectiveSystemCuda && effectiveSystemCuda.overallStatus === 'ready');
      return {
        isStoreBuild: true,
        gpuName,
        driverVersion,
        badgeText: storeVm ? storeVm.badgeText : (isReady ? 'GPU ready' : 'Setup needed'),
        badgeTone: isReady ? 'ready' : 'warning',
        summary: 'GPU features in the Microsoft Store version use the NVIDIA driver, CUDA 13 Toolkit and cuDNN 9 for CUDA 13 installed on this device. You can record now and set up CPU transcription in the next step.',
        components: storeVm && Array.isArray(storeVm.components) ? storeVm.components : [],
        guidanceTitle: (storeVm && storeVm.guidance && storeVm.guidance.title) || (isReady ? 'NVIDIA GPU and CUDA 13 ready' : 'Optional GPU setup'),
        guidanceBody: (storeVm && storeVm.guidance && storeVm.guidance.body)
          || (isReady
            ? 'The NVIDIA driver, CUDA 13 Toolkit and cuDNN 9 on this device are ready for GPU features.'
            : 'To use GPU transcription or Summaries & Chat, install the missing NVIDIA components, then select Re-check system CUDA.'),
        guidanceDetails: storeVm?.guidance?.details || '',
        links: (storeVm && storeVm.guidance && Array.isArray(storeVm.guidance.links)) ? storeVm.guidance.links : [],
        showRecheckButton: true,
        recheckDisabled: Boolean(isRechecking),
        recheckButtonLabel: isRechecking ? 'Re-checking…' : 'Re-check system CUDA',
        hasLegacyCuda12: Boolean(migration && migration.storeSystemCuda12Only),
        legacyCudaNote: migration && migration.storeSystemCuda12Only
          ? 'CUDA 12 Toolkit was detected. GPU transcription and Summaries & Chat require CUDA 13 Toolkit.'
          : '',
        showOpenSettingsLink: false,
      };
    }

    const unsupportedGpu = computeCap !== null && computeCap < 7.5;
    if (unsupportedGpu) {
      return {
        isStoreBuild: false,
        gpuName,
        driverVersion,
        badgeText: 'CPU only',
        badgeTone: 'muted',
        summary: `${gpuName} is older than Turing (compute capability below 7.5). You can record now and set up CPU transcription in the next step.`,
        components: [
          { id: 'gpu', label: 'Detected GPU', value: gpuName, tone: 'muted' },
          ...(driverVersion ? [{ id: 'driver', label: 'NVIDIA Driver', value: driverVersion, tone: 'muted' }] : []),
        ],
        guidanceTitle: 'GPU older than Turing',
        guidanceBody: 'GPU transcription, Speaker Identification and Summaries & Chat require a Turing or newer NVIDIA GPU.',
        links: [],
        showRecheckButton: false,
        recheckDisabled: false,
        recheckButtonLabel: '',
        hasLegacyCuda12,
        legacyCudaNote: hasLegacyCuda12
          ? 'CUDA 12 files were also detected. You can remove them in Settings > AI Add-ons.'
          : '',
        showOpenSettingsLink: hasLegacyCuda12,
      };
    }

    const linuxOldDriver = normalizedPlatform === 'linux' && isLinuxDriverBelow(driverVersion, LINUX_CUDA13_MIN_DRIVER);
    const winOldDriver = normalizedPlatform === 'win32' && Boolean(
      effectiveSystemCuda
      && effectiveSystemCuda.backends
      && (
        (effectiveSystemCuda.backends.parakeetGpu && effectiveSystemCuda.backends.parakeetGpu.status === 'driver_too_old')
        || (effectiveSystemCuda.backends.llamaCpp && effectiveSystemCuda.backends.llamaCpp.status === 'driver_too_old')
      ),
    );
    const driverTooOld = linuxOldDriver || winOldDriver;
    const linuxGpuBlocker = normalizedPlatform === 'linux' && !driverTooOld ? getLinuxSummaryGpuBlocker(aiStatus) : '';

    const components = [
      { id: 'gpu', label: 'Detected GPU', value: gpuName, tone: hasDetectedNvidiaGpu({ hasNvidiaGpu, gpuInfo, systemCuda: effectiveSystemCuda }) ? 'success' : 'muted' },
    ];
    if (driverVersion) {
      components.push({
        id: 'driver',
        label: 'NVIDIA Driver',
        value: driverVersion,
        tone: driverTooOld ? 'warning' : 'success',
      });
    }
    if (hasLegacyCuda12) {
      components.push({
        id: 'legacy-cuda',
        label: 'CUDA 12 files',
        value: 'Detected',
        tone: 'warning',
      });
    }

    let guidanceTitle = 'NVIDIA GPU detected';
    let guidanceBody = 'Speaker Identification uses the NVIDIA driver and does not need CUDA 13.';
    const links = [];

    if (driverTooOld) {
      const minDriver = normalizedPlatform === 'linux' ? LINUX_CUDA13_MIN_DRIVER : '580.00';
      const speakrsStillOk = normalizedPlatform === 'linux'
        && !isLinuxDriverBelow(driverVersion, LINUX_SPEAKRS_MIN_DRIVER);
      guidanceTitle = 'CUDA 13 needs a newer NVIDIA driver';
      guidanceBody = speakrsStillOk
        ? `Driver ${driverVersion} supports Speaker Identification. GPU transcription and Summaries & Chat require NVIDIA driver ${minDriver} or newer. To use them, update the driver and restart AvaNevis.`
        : `GPU transcription and Summaries & Chat require NVIDIA driver ${minDriver} or newer. To use them, update the driver and restart AvaNevis.`;
      links.push({ label: 'Download NVIDIA drivers', url: nvidiaDriverUrl });
    } else if (hasLegacyCuda12) {
      guidanceTitle = 'CUDA 12 files detected';
      guidanceBody = 'GPU transcription and Summaries & Chat now use CUDA 13. You can finish setup first and upgrade later.';
    }

    if (linuxGpuBlocker) {
      const legacyGuidance = hasLegacyCuda12 ? ` ${guidanceBody}` : '';
      guidanceTitle = 'CUDA 13 isn’t available on this GPU or driver';
      guidanceBody = `${linuxGpuBlocker} If the GPU is Turing or newer, update the NVIDIA driver to ${LINUX_CUDA13_MIN_DRIVER} or newer and restart AvaNevis.${legacyGuidance}`;
      links.push({ label: 'Download NVIDIA drivers', url: nvidiaDriverUrl });
    }

    return {
      isStoreBuild: false,
      gpuName,
      driverVersion,
      badgeText: driverTooOld ? 'Driver update needed' : (hasLegacyCuda12 ? 'CUDA 12 detected' : 'Check GPU'),
      badgeTone: 'warning',
      summary: 'GPU transcription and Summaries & Chat require CUDA 13. You can record now and set up CPU transcription in the next step.',
      components,
      guidanceTitle,
      guidanceBody,
      links,
      showRecheckButton: false,
      recheckDisabled: false,
      recheckButtonLabel: '',
      hasLegacyCuda12,
      legacyCudaNote: hasLegacyCuda12
        ? 'Upgrade or remove the CUDA 12 runtimes in Settings > AI Add-ons.'
        : '',
      showOpenSettingsLink: hasLegacyCuda12,
    };
  }

  // ==========================================================================
  // Step 2: Transcription (Parakeet v3) View
  // ==========================================================================

  function isParakeetCudaEligible({
    platform = '',
    arch = '',
    isStoreBuild = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    aiStatus = null,
  } = {}) {
    const normalizedPlatform = String(platform || '').trim().toLowerCase();
    if (normalizedPlatform !== 'win32' && normalizedPlatform !== 'linux') {
      return false;
    }
    const effectiveSystemCuda = systemCuda || (gpuInfo && gpuInfo.systemCuda) || null;
    if (normalizedPlatform === 'linux') {
      const driverVersion = resolveDriverVersion({ gpuInfo, cudaInfo, systemCuda: effectiveSystemCuda });
      if (isLinuxDriverBelow(driverVersion, LINUX_CUDA13_MIN_DRIVER)) {
        return false;
      }
      if ((gpuInfo && gpuInfo.cuda13Supported === false) || (cudaInfo && cudaInfo.cuda13Supported === false)) {
        return false;
      }
      // Parakeet GPU and Summaries & Chat share the Linux CUDA 13 driver and GPU floor.
      if (getLinuxSummaryGpuBlocker(aiStatus)) {
        return false;
      }
    }
    if (!gpuStatusHelpers || typeof gpuStatusHelpers.buildBackendGpuGuidance !== 'function') {
      return Boolean(!isStoreBuild && gpuInfo && gpuInfo.hasGPU);
    }
    const guidance = gpuStatusHelpers.buildBackendGpuGuidance({
      backend: 'parakeet',
      platform: normalizedPlatform,
      arch,
      isStoreBuild: Boolean(isStoreBuild),
      gpuInfo: gpuInfo || { hasGPU: false },
      cudaInfo,
      systemCuda: effectiveSystemCuda,
    });
    return Boolean(guidance && !guidance.missingComponent);
  }

  /** The step on a device that has no transcription engine. */
  function buildUnsupportedTranscriptionStepView({ sourceStatus, normalizedPlatform, error }) {
    const msg = normalizedPlatform === 'darwin'
      ? 'Parakeet v3 needs an Apple Silicon Mac. This Mac can record audio, but can’t transcribe it.'
      : (describeUnsupported('parakeet', sourceStatus) || 'Parakeet v3 can’t run on this device. You can still record audio.');
    return {
      state: 'unsupported',
      isUnsupported: true,
      isReady: false,
      isBusy: false,
      canSetup: false,
      canCancel: false,
      showVariantPicker: false,
      variants: [],
      selectedAdapterId: '',
      selectedDevice: '',
      variantTitle: '',
      variantDetail: '',
      downloadBytes: null,
      downloadSummary: '',
      consentNote: '',
      gpuNote: '',
      unsupportedMessage: msg,
      statusBadge: 'Unavailable',
      statusTone: 'muted',
      setupButtonLabel: '',
      setupOperation: 'install',
      cancelButtonLabel: 'Cancel',
      ...errorFields(error),
      progress: { visible: false, percent: null, indeterminate: false, text: '' },
    };
  }

  /** The CPU and GPU choices. The caller offers them only when both adapters can be installed. */
  function buildTranscriptionVariantOptions({
    cpuAdapter, cudaAdapter, cpuBytes, cudaBytes, chosenCuda, describeVariant, fmt,
  }) {
    return [
      {
        adapterId: cpuAdapter.adapterId,
        device: 'cpu',
        label: 'Processor (CPU)',
        badge: 'Recommended',
        downloadBytes: cpuBytes,
        detail: describeVariant('cpu'),
        selected: !chosenCuda,
      },
      {
        adapterId: cudaAdapter.adapterId,
        device: 'cuda',
        label: 'Graphics card (NVIDIA CUDA 13)',
        badge: 'Optional',
        downloadBytes: cudaBytes,
        detail: describeVariant('cuda'),
        selected: chosenCuda,
      },
    ];
  }

  /** Why this PC has an NVIDIA GPU but cannot use it for transcription, or an empty string. */
  function describeUnavailableTranscriptionGpu({
    gpuInfo, systemCuda, cudaEligible, store, normalizedPlatform, hasInstall,
  }) {
    let gpuNote = '';
    const hasGpu = hasDetectedNvidiaGpu({ gpuInfo, systemCuda });
    if (hasGpu && !cudaEligible) {
      if (store) {
        gpuNote = `Graphics-card transcription needs NVIDIA graphics software (CUDA 13 and cuDNN 9) on this device. You can still transcribe on your processor.`;
      } else {
        const computeCap = resolveComputeCapability({ gpuInfo, systemCuda });
        if (computeCap !== null && computeCap < 7.5) {
          gpuNote = `Graphics-card transcription needs a newer NVIDIA graphics card (Turing or newer). You can still transcribe on your processor.`;
        } else {
          const minDriver = normalizedPlatform === 'linux' ? LINUX_CUDA13_MIN_DRIVER : '580.00';
          gpuNote = `Graphics-card transcription needs NVIDIA driver ${minDriver} or newer. You can still transcribe on your processor.`;
        }
      }
    }
    return gpuNote;
  }

  function buildOnboardingTranscriptionStepView({
    parakeetStatus = null,
    platform = '',
    arch = '',
    isStoreBuild = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    aiStatus = null,
    selectedAdapterId = '',
    savedAdapterId = '',
    setupBlocked = false,
    operation = null,
    progress = null,
    error = '',
    cancelRequested = false,
    formatBytes = null,
  } = {}) {
    const fmt = resolveFormatBytes(formatBytes);
    const normalizedPlatform = String(platform || '').trim().toLowerCase();
    const normalizedArch = String(arch || '').trim().toLowerCase();
    const store = Boolean(isStoreBuild);
    const sourceStatus = parakeetStatus && typeof parakeetStatus === 'object' ? parakeetStatus : {};
    const rawStatus = String(sourceStatus.status || 'unknown').trim().toLowerCase();
    const phase = String((progress && progress.phase) || '').trim().toLowerCase();

    const isBusy = Boolean(
      operation === 'install'
      || operation === 'repair'
      || operation === 'validate'
      || ACTIVE_PARAKEET_STATES.has(phase)
      || ACTIVE_PARAKEET_STATES.has(rawStatus),
    );
    const isUnsupported = Boolean(
      rawStatus === 'unsupported'
      || (normalizedPlatform === 'darwin' && normalizedArch && normalizedArch !== 'arm64'),
    );
    const isReady = rawStatus === 'ready' && !isBusy;
    const needsRepair = ['repair-required', 'corrupt', 'device-unavailable'].includes(rawStatus);
    const isRepair = needsRepair && !isBusy;
    // An existing install keeps its own adapter here. Changing the device belongs to Settings.
    const hasInstall = rawStatus === 'ready' || needsRepair;

    const settingsView = transcriptionEngineHelpers && typeof transcriptionEngineHelpers.buildParakeetSettingsView === 'function'
      ? transcriptionEngineHelpers.buildParakeetSettingsView({
        status: sourceStatus,
        operation,
        progress,
        error,
        formatBytes: fmt,
        isStoreBuild: store,
        platform: normalizedPlatform,
        arch: normalizedArch,
        gpuInfo,
        cudaInfo,
        systemCuda,
      })
      : null;

    if (isUnsupported) {
      return buildUnsupportedTranscriptionStepView({ sourceStatus, normalizedPlatform, error });
    }

    const positiveBytes = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null);
    // The size of the download stands in its own block; this line keeps the disk space setup needs.
    const freeSpaceNote = (adapter) => {
      const requiredBytes = positiveBytes(adapter && adapter.requiredFreeBytes)
        ?? (adapter && adapter.adapterId === sourceStatus.adapterId ? positiveBytes(sourceStatus.requiredFreeBytes) : null);
      return requiredBytes ? `Needs about ${formatters.formatBytesRoundedUp(requiredBytes)} of free disk space.` : '';
    };
    const statusBadge = isReady
      ? 'Ready'
      : (isBusy
        ? (settingsView ? settingsView.statusLabel : 'Setting up')
        : (rawStatus === 'device-unavailable' && settingsView
          ? settingsView.statusLabel
          : (isRepair ? 'Needs repair' : 'Not set up')));
    const setupFields = {
      canSetup: !isReady && !isBusy && rawStatus !== 'unknown' && rawStatus !== 'checking',
      setupDisabled: Boolean(setupBlocked),
      statusBadge,
    };
    const blockedNote = setupBlocked && !isBusy && !isReady ? 'Wait for the NVIDIA graphics (CUDA 13) upgrade to finish first.' : '';

    // The download starts only from this button, so the note names it.
    const localNote = 'Audio stays on this device.';
    const consentNote = blockedNote || (isBusy ? localNote
      : isRepair ? 'Select Repair Parakeet v3 to download fresh files. Audio stays on this device.' : 'Select Set up Parakeet v3 to start the download. Audio stays on this device.');
    const describeVariant = (device) => {
      if (device === 'cuda') {
        return store
          ? 'Downloads only Parakeet v3. Uses the NVIDIA graphics software (CUDA 13) already on this device.'
          : 'Downloads Parakeet v3 and NVIDIA graphics software (CUDA 13) to run transcription on your graphics card.';
      }
      return 'Downloads only Parakeet v3. Runs on your processor with no graphics card needed.';
    };

    const availableAdapters = Array.isArray(sourceStatus.availableAdapters) ? sourceStatus.availableAdapters : [];
    const cpuAdapter = availableAdapters.find((a) => a && a.device === 'cpu') || null;
    const cudaAdapter = availableAdapters.find((a) => a && a.device === 'cuda') || null;
    const metalAdapter = availableAdapters.find((a) => a && (a.device === 'metal' || a.device === 'mps')) || null;

    // macOS Apple Silicon (MLX Metal)
    if (normalizedPlatform === 'darwin') {
      const dlBytes = positiveBytes(metalAdapter && metalAdapter.downloadBytes) ?? positiveBytes(sourceStatus.downloadBytes);
      return {
        state: isBusy ? (phase || 'downloading') : rawStatus,
        isUnsupported: false,
        isReady,
        isBusy,
        ...setupFields,
        canCancel: isBusy && !cancelRequested,
        showVariantPicker: false,
        variants: [],
        selectedAdapterId: (metalAdapter && metalAdapter.adapterId) || sourceStatus.adapterId || '',
        selectedDevice: 'metal',
        variantTitle: 'Apple Silicon Mac',
        variantDetail: 'Downloads only Parakeet v3. Built to run on Apple Silicon.',
        downloadBytes: dlBytes,
        downloadFacts: sourceStatus.downloadFacts || metalAdapter?.downloadFacts || null,
        downloadSummary: freeSpaceNote(metalAdapter || sourceStatus),
        consentNote,
        gpuNote: '',
        unsupportedMessage: '',
        statusTone: isReady ? 'ready' : (isBusy ? 'active' : (isRepair ? 'warning' : 'muted')),
        setupButtonLabel: isRepair ? 'Repair Parakeet v3' : 'Set up Parakeet v3',
        setupOperation: isRepair ? 'repair' : 'install',
        cancelButtonLabel: cancelRequested ? 'Cancelling…' : 'Cancel',
        ...errorFields(error),
        progress: {
          visible: isBusy,
          percent: settingsView ? settingsView.progressPercent : null,
          indeterminate: isBusy && (settingsView ? settingsView.progressPercent == null : true),
          text: settingsView ? settingsView.progressText : 'Downloading Parakeet v3…',
        },
      };
    }

    // Windows / Linux: CPU int8 default; CUDA 13 only via explicit opt-in when GPU gate passes
    const cudaEligible = isParakeetCudaEligible({
      platform: normalizedPlatform,
      arch: normalizedArch,
      isStoreBuild: store,
      gpuInfo,
      cudaInfo,
      systemCuda,
      aiStatus,
    });

    const bytesFor = (adapter) => positiveBytes(adapter && adapter.downloadBytes)
      ?? (adapter && adapter.device === sourceStatus.device ? positiveBytes(sourceStatus.downloadBytes) : null);
    const cpuBytes = bytesFor(cpuAdapter || { device: 'cpu' });
    const cudaBytes = bytesFor(cudaAdapter || { device: 'cuda' });

    const canOfferCudaOptIn = Boolean(cudaEligible && cpuAdapter && cudaAdapter);
    const statusAdapter = sourceStatus.adapterId || sourceStatus.device
      ? (availableAdapters.find((a) => a && (sourceStatus.adapterId ? a.adapterId === sourceStatus.adapterId : a.device === sourceStatus.device))
        || { adapterId: sourceStatus.adapterId || '', device: sourceStatus.device || 'cpu' })
      : null;
    // New installs: what the user picked here, else the device saved earlier, else CPU.
    const requestedAdapterId = String(selectedAdapterId || savedAdapterId || '').trim();
    const requestedCuda = canOfferCudaOptIn && requestedAdapterId === cudaAdapter.adapterId;
    const effectiveAdapter = (hasInstall && statusAdapter)
      || (requestedCuda ? cudaAdapter : (cpuAdapter || statusAdapter));
    const effectiveDevice = (effectiveAdapter && effectiveAdapter.device) || 'cpu';
    const chosenCuda = effectiveDevice === 'cuda';
    const effectiveAdapterId = (effectiveAdapter && effectiveAdapter.adapterId) || '';
    const effectiveBytes = chosenCuda ? cudaBytes : cpuBytes;

    const variants = canOfferCudaOptIn
      ? buildTranscriptionVariantOptions({
        cpuAdapter, cudaAdapter, cpuBytes, cudaBytes, chosenCuda, describeVariant, fmt,
      })
      : [];

    const gpuNote = describeUnavailableTranscriptionGpu({
      gpuInfo, systemCuda, cudaEligible, store, normalizedPlatform, hasInstall,
    });

    const showVariantPicker = canOfferCudaOptIn && !hasInstall;
    let variantTitle = effectiveDevice === 'cuda' ? 'Graphics card (NVIDIA CUDA 13)' : 'Processor (CPU)';
    if (showVariantPicker) variantTitle = 'Where Parakeet v3 runs';
    const variantDetail = describeVariant(effectiveDevice);

    // The status speaks for its own device, also of a repair; another device has its adapter's facts.
    const statusSpeaks = !effectiveAdapter || effectiveAdapter.device === sourceStatus.device;
    const downloadFacts = (statusSpeaks && sourceStatus.downloadFacts) || effectiveAdapter?.downloadFacts || null;

    return {
      state: isBusy ? (phase || 'downloading') : rawStatus,
      isUnsupported: false,
      isReady,
      isBusy,
      ...setupFields,
      canCancel: isBusy && !cancelRequested,
      showVariantPicker,
      variants,
      selectedAdapterId: effectiveAdapterId,
      selectedDevice: effectiveDevice,
      variantTitle,
      variantDetail,
      downloadBytes: effectiveBytes,
      downloadFacts,
      downloadSummary: freeSpaceNote(effectiveAdapter),
      consentNote,
      gpuNote,
      unsupportedMessage: '',
      statusTone: isReady ? 'ready' : (isBusy ? 'active' : (isRepair ? 'warning' : 'muted')),
      setupButtonLabel: isRepair ? 'Repair Parakeet v3' : 'Set up Parakeet v3',
      setupOperation: isRepair ? 'repair' : 'install',
      cancelButtonLabel: cancelRequested ? 'Cancelling…' : 'Cancel',
      ...errorFields(error),
      progress: {
        visible: isBusy,
        percent: settingsView ? settingsView.progressPercent : null,
        indeterminate: isBusy && (settingsView ? settingsView.progressPercent == null : true),
        text: settingsView ? settingsView.progressText : 'Downloading Parakeet v3…',
      },
    };
  }

  // ==========================================================================
  // Step 2b: Transcription (Qwen3-ASR) View
  // ==========================================================================

  function buildOnboardingQwenStepView({
    qwenStatus = null,
    selectedModelId = '',
    savedModelId = '',
    operation = null,
    operationModelId = '',
    progress = null,
    error = '',
    cancelRequested = false,
    setupBlocked = false,
    formatBytes = null,
  } = {}) {
    const fmt = resolveFormatBytes(formatBytes);
    const settingsView = transcriptionEngineHelpers && typeof transcriptionEngineHelpers.buildQwen3AsrSettingsView === 'function'
      ? transcriptionEngineHelpers.buildQwen3AsrSettingsView({
        status: qwenStatus,
        activeEngine: 'qwen3-asr',
        activeModelId: savedModelId || selectedModelId || '',
        operation,
        operationModelId,
        progress,
        error,
        cancelRequested,
        actionBlocked: setupBlocked,
        formatBytes: fmt,
      })
      : null;

    const models = settingsView ? settingsView.models : [];
    const isUnsupported = settingsView ? !settingsView.supported : false;
    const isChecking = settingsView ? settingsView.checking : true;
    // The status could not be read. Then only another check is offered, as in Settings.
    const isUnknown = String(qwenStatus?.status || '').toLowerCase() === 'unknown';
    const isBusy = Boolean(
      operation === 'install'
      || operation === 'repair'
      || operation === 'validate'
      || models.some((m) => m.isBusy),
    );
    const anyReady = models.some((m) => m.ready);

    const pickModel = () => {
      if (isBusy && operationModelId) {
        const activeOpModel = models.find((m) => m.id === operationModelId);
        if (activeOpModel) return activeOpModel;
      }
      if (selectedModelId) {
        const chosen = models.find((m) => m.id === selectedModelId);
        if (chosen && !chosen.hardBlocked) return chosen;
      }
      if (savedModelId) {
        const saved = models.find((m) => m.id === savedModelId);
        if (saved && !saved.hardBlocked) return saved;
      }
      const recommended = models.find((m) => m.isRecommended && !m.hardBlocked);
      if (recommended) return recommended;
      const readyModel = models.find((m) => m.ready);
      if (readyModel) return readyModel;
      const firstAllowed = models.find((m) => !m.hardBlocked);
      return firstAllowed || models[0] || null;
    };

    const chosenModel = pickModel();
    const effectiveModelId = chosenModel ? chosenModel.id : 'qwen3-asr-0.6b';
    const effectiveShortLabel = chosenModel ? chosenModel.shortLabel : '0.6B';
    const selectedReady = Boolean(chosenModel && chosenModel.ready && !isBusy);
    const selectedRepair = Boolean(chosenModel && chosenModel.needsRepair && !isBusy);
    const selectedBlocked = Boolean(chosenModel && chosenModel.hardBlocked);

    const variants = models.map((model) => ({
      modelId: model.id,
      shortLabel: model.shortLabel,
      title: model.title,
      description: model.description,
      sizeLabel: model.sizeLabel,
      detail: [model.sizeLabel, model.description].filter(Boolean).join(' · '),
      fitStatus: model.fitStatus,
      fitBadge: model.fitBadge,
      fitBadgeTone: model.fitBadgeTone,
      fitNote: model.fitNote,
      hardBlocked: model.hardBlocked,
      ready: model.ready,
      installed: model.installed,
      selected: model.id === effectiveModelId,
      disabled: Boolean(isUnsupported || model.hardBlocked || isBusy || setupBlocked),
    }));

    const deviceLabel = settingsView ? settingsView.deviceLabel : 'processor (CPU)';
    const requiredFreeNote = chosenModel && chosenModel.requiredFreeBytes
      ? ` · Needs ${formatters.formatBytesRoundedUp(chosenModel.requiredFreeBytes)} free`
      : '';
    const downloadSummary = isUnsupported || isUnknown
      ? ''
      : (selectedReady
        ? 'Ready to transcribe on this device.'
        : `Runs on ${deviceLabel}${requiredFreeNote}`);

    const fitNote = isUnsupported
      ? (settingsView.unsupportedMessage || 'Qwen3-ASR can’t run on this device.')
      : (chosenModel && chosenModel.fitNote ? chosenModel.fitNote : '');

    const canSetup = Boolean(!isUnsupported && !isChecking && !selectedReady && !isBusy && !selectedBlocked);
    const activeProgress = chosenModel && chosenModel.progress && chosenModel.progress.visible
      ? chosenModel.progress
      : (models.find((m) => m.progress && m.progress.visible)?.progress || {
        visible: isBusy,
        percent: null,
        indeterminate: isBusy,
        text: `Downloading Qwen3-ASR ${effectiveShortLabel}…`,
      });

    const statusBadge = anyReady && !isBusy
      ? 'Ready'
      : (isBusy ? 'Setting up' : (isUnsupported ? 'Unavailable' : (isUnknown ? 'Could not check' : (selectedRepair ? 'Needs repair' : 'Not set up'))));

    return {
      engine: 'qwen3-asr',
      isUnsupported,
      unsupportedMessage: isUnsupported ? (settingsView.unsupportedMessage || 'Qwen3-ASR can’t run on this device.') : '',
      isChecking,
      isReady: selectedReady,
      anyReady,
      isBusy,
      canSetup,
      setupDisabled: Boolean(setupBlocked || isChecking || selectedBlocked),
      canCancel: isBusy && !cancelRequested,
      selectedModelId: effectiveModelId,
      selectedShortLabel: effectiveShortLabel,
      variants,
      fitNote,
      downloadFacts: (!isUnknown && chosenModel?.downloadFacts) || null,
      downloadSummary,
      statusBadge,
      statusTone: anyReady && !isBusy ? 'ready' : (isBusy ? 'active' : (selectedRepair ? 'warning' : 'muted')),
      setupButtonLabel: isUnknown ? 'Re-check' : (selectedRepair ? 'Repair Qwen3-ASR' : 'Set up Qwen3-ASR'),
      setupOperation: isUnknown ? 'recheck' : (selectedRepair ? 'repair' : 'install'),
      cancelButtonLabel: cancelRequested ? 'Cancelling…' : 'Cancel',
      ...errorFields(error),
      progress: activeProgress,
    };
  }

  /**
   * The badge of an engine card. A state such as Ready or Setting up comes first, and then "Recommended"
   * moves into the card. "Not set up" is only said when the picked languages need both engines.
   */
  function buildOnboardingEngineBadge(view, { isRecommended = false, needsBoth = false } = {}) {
    const hasState = view.statusBadge !== 'Not set up';
    const text = hasState ? view.statusBadge : (isRecommended ? 'Recommended' : (needsBoth ? view.statusBadge : ''));
    return {
      text,
      tone: hasState ? view.statusTone : (isRecommended ? 'accent' : 'muted'),
      isPill: !hasState,
      showsRecommendationInCard: hasState && isRecommended,
    };
  }

  // ==========================================================================
  // Step 3: Preferred Settings (Audio & Capture) View
  // ==========================================================================

  // ==========================================================================
  // Step 4: Optional AI Add-ons & Inline Summaries Model Picker
  // ==========================================================================

  function selectOnboardingSummaryModel(modelOptions, { preferredModelId = '', suggestedModelId = '', defaultModelId = '' } = {}) {
    if (!Array.isArray(modelOptions) || modelOptions.length === 0) {
      return null;
    }
    const enabled = modelOptions.filter((m) => m && !m.disabled);
    if (enabled.length === 0) {
      return null;
    }
    const preferred = String(preferredModelId || '').trim();
    if (preferred) {
      const match = enabled.find((m) => m.modelId === preferred);
      if (match) return match;
    }
    // With nothing that works, the installed model to repair comes before a model to download.
    if (!enabled.some((m) => m.ready)) {
      const broken = enabled.find((m) => m.needsRepair && m.modelId === defaultModelId) || enabled.find((m) => m.needsRepair);
      if (broken) return broken;
    }
    const suggested = enabled.find((m) => m.modelId === String(suggestedModelId || '').trim());
    if (suggested) return suggested;
    const defId = String(defaultModelId || '').trim();
    if (defId) {
      const match = enabled.find((m) => m.modelId === defId);
      if (match) return match;
    }
    const recommended = enabled.find((m) => m.recommended && !m.ready);
    if (recommended) return recommended;
    const anyRecommended = enabled.find((m) => m.recommended);
    if (anyRecommended) return anyRecommended;
    const firstUninstalled = enabled.find((m) => !m.ready);
    if (firstUninstalled) return firstUninstalled;
    return enabled[0];
  }

  function buildSummaryModelOptions(summaryLibrary) {
    const models = summaryLibrary && Array.isArray(summaryLibrary.models) ? summaryLibrary.models : [];
    return models
      .filter((model) => model && typeof model === 'object' && model.modelId)
      .map((model) => {
        const needsRepair = Boolean(model.installed && historyDetailHelpers.summaryModelNeedsRepair(model));
        const ready = Boolean(model.installed && model.setupComplete && model.status === 'ready' && !needsRepair);
        const fit = model.fit && typeof model.fit === 'object' ? model.fit : null;
        const memoryBlocked = Boolean(fit && (fit.status === 'needs_more_memory' || fit.blocked === true));
        const storageBlocked = Boolean(model.storageFit && (model.storageFit.blocked === true || model.storageFit.ok === false));
        const disabled = !ready && !needsRepair && (memoryBlocked || storageBlocked);

        let fitLabel = (fit && fit.label) || '';
        if (!fitLabel && fit && fit.status) {
          if (fit.status === 'fits') fitLabel = 'Fits on this device';
          else if (fit.status === 'likely_fits') fitLabel = 'Should fit';
          else if (fit.status === 'tight') fitLabel = 'Tight on memory';
          else if (fit.status === 'needs_more_memory') fitLabel = 'Needs more memory';
        }

        let disabledReason = '';
        if (disabled) {
          if (memoryBlocked) {
            disabledReason = (fit && fit.reason) || 'This model needs more graphics memory (or shared memory on Mac) than this device has.';
          } else if (storageBlocked) {
            disabledReason = (model.storageFit && model.storageFit.reason) || 'Not enough free disk space for this model.';
          }
        }

        return {
          modelId: String(model.modelId),
          modelName: String(model.modelName || model.modelId),
          tier: model.tier || null,
          tierLabel: TIER_LABELS[model.tier] || '',
          recommended: Boolean(model.recommended),
          installed: Boolean(model.installed),
          ready,
          needsRepair,
          downloadFacts: model.downloadFacts || null,
          requiredFreeBytes: Number((model.storageFit && model.storageFit.requiredBytes) ?? model.peakFreeBytes) || null,
          fitStatus: (fit && fit.status) || 'unknown',
          fitLabel,
          fitReason: (fit && fit.reason) || '',
          memoryBlocked,
          storageBlocked,
          disabled,
          disabledReason,
        };
      });
  }

  /** The Speaker Identification card. `device` is what the step found out about this computer. */
  function buildSpeakerIdAddonView({ diarization, diarizationProgress, diarizationBusy, summaryBusy }, {
    normalizedPlatform, normalizedArch, store, hasNvidiaGpu, gpuInfo, cudaInfo, effectiveSystemCuda, driverVersion,
  }) {
    const diarizationReady = Boolean(diarization && (diarization.status === 'ready' || diarization.setupComplete));
    const diarizationCancelling = Boolean(diarizationProgress && diarizationProgress.cancelling);
    const cliMissing = Boolean(diarization && diarization.cliPresent === false);

    let speakrsEligible = recordBannerHelpers && typeof recordBannerHelpers.isSpeakerIdHardwareEligible === 'function'
      ? recordBannerHelpers.isSpeakerIdHardwareEligible({
        diarization,
        platform: normalizedPlatform,
        arch: normalizedArch,
        isStoreBuild: store,
        hasNvidiaGpu: hasDetectedNvidiaGpu({ hasNvidiaGpu, gpuInfo, systemCuda: effectiveSystemCuda }),
        gpuInfo,
        cudaInfo,
        systemCuda: effectiveSystemCuda,
      })
      : Boolean(normalizedPlatform === 'darwin' ? normalizedArch === 'arm64' : hasDetectedNvidiaGpu({ hasNvidiaGpu, gpuInfo, systemCuda: effectiveSystemCuda }));

    if (normalizedPlatform === 'linux' && isLinuxDriverBelow(driverVersion, LINUX_SPEAKRS_MIN_DRIVER)) {
      speakrsEligible = false;
    }
    if (cliMissing) {
      speakrsEligible = false;
    }

    const diarizationNeeds = 'Requires Apple Silicon or a supported NVIDIA GPU (Turing or newer).';
    let diarizationRequirement = '';
    if (!speakrsEligible) {
      if (cliMissing) {
        diarizationRequirement = diarization.cliMissingMessage || `Speaker Identification components are missing. ${appRepairHelpers.getAppRepairAdvice()}`;
      } else if (diarization && diarization.availability && diarization.availability.supported === false && diarization.availability.reason) {
        diarizationRequirement = describeAddonLimit('diarization', diarization.availability.reason, diarizationNeeds, { isStoreBuild: store, platform: normalizedPlatform });
      } else if (normalizedPlatform === 'linux' && isLinuxDriverBelow(driverVersion, LINUX_SPEAKRS_MIN_DRIVER)) {
        diarizationRequirement = `Speaker Identification on Linux requires an NVIDIA GPU (Turing or newer) and driver ${LINUX_SPEAKRS_MIN_DRIVER} or newer. No CUDA Toolkit install is required.`;
      } else if (gpuStatusHelpers && typeof gpuStatusHelpers.buildBackendGpuGuidance === 'function') {
        const g = gpuStatusHelpers.buildBackendGpuGuidance({
          backend: 'speakrs',
          platform: normalizedPlatform,
          arch: normalizedArch,
          isStoreBuild: store,
          gpuInfo: gpuInfo || { hasGPU: Boolean(hasNvidiaGpu) },
          cudaInfo,
          systemCuda: effectiveSystemCuda,
          availability: diarization && diarization.availability ? diarization.availability : null,
        });
        diarizationRequirement = (g && g.message) || diarizationNeeds;
      } else {
        diarizationRequirement = diarizationNeeds;
      }
    }

    const diarizationDownloadNote = `${store ? 'Model files only. ' : ''}Runs on this device. No account or token is required.`;

    return {
      isEligible: speakrsEligible,
      isReady: diarizationReady,
      isBusy: diarizationBusy,
      isCancelling: diarizationCancelling,
      showSetupButton: Boolean(speakrsEligible && !diarizationReady && !diarizationBusy),
      setupDisabled: Boolean(summaryBusy),
      showCancelButton: diarizationBusy,
      cancelDisabled: diarizationCancelling,
      buttonLabel: 'Set up Speaker Identification',
      cancelButtonLabel: diarizationCancelling ? 'Cancelling…' : 'Cancel',
      statusBadge: diarizationReady ? 'Ready' : (diarizationBusy ? 'Setting up' : (speakrsEligible ? 'Optional' : 'Unavailable')),
      statusTone: diarizationReady ? 'ready' : (diarizationBusy ? 'active' : 'muted'),
      downloadFacts: diarization?.storage?.downloadFacts || null,
      downloadNote: diarizationDownloadNote,
      requirementText: diarizationRequirement,
      progress: {
        visible: diarizationBusy,
        percent: diarizationProgress && Number.isFinite(diarizationProgress.percent) ? Math.round(diarizationProgress.percent) : null,
        text: (diarizationProgress && diarizationProgress.message) || 'Setting up Speaker Identification…',
      },
      ...errorFields(diarizationProgress && diarizationProgress.error ? { message: diarizationProgress.message, details: diarizationProgress.details } : ''),
    };
  }

  /** The Summaries & Chat card with its model choice. `device` as in buildSpeakerIdAddonView. */
  function buildSummaryAddonView({
    summary, summaryLibrary, summaryProgress, selectedSummaryModelId, suggestedSummaryModelId, diarizationBusy, summaryBusy, fmt,
  }, {
    normalizedPlatform, normalizedArch, store, hasNvidiaGpu, gpuInfo, cudaInfo, effectiveSystemCuda, driverVersion,
  }) {
    const summaryCancelling = Boolean(summaryProgress && summaryProgress.cancelling);

    let summaryEligible = historyDetailHelpers && typeof historyDetailHelpers.isSummaryHardwareEligible === 'function'
      ? historyDetailHelpers.isSummaryHardwareEligible({
        summary,
        platform: normalizedPlatform,
        arch: normalizedArch,
        isStoreBuild: store,
        hasNvidiaGpu: hasDetectedNvidiaGpu({ hasNvidiaGpu, gpuInfo, systemCuda: effectiveSystemCuda }),
        gpuInfo,
        cudaInfo,
        systemCuda: effectiveSystemCuda,
      })
      : Boolean(normalizedPlatform === 'darwin' ? normalizedArch === 'arm64' : hasDetectedNvidiaGpu({ hasNvidiaGpu, gpuInfo, systemCuda: effectiveSystemCuda }));

    if (normalizedPlatform === 'linux' && isLinuxDriverBelow(driverVersion, LINUX_CUDA13_MIN_DRIVER)) {
      summaryEligible = false;
    }

    const modelOptions = buildSummaryModelOptions(summaryLibrary);
    const readyModels = modelOptions.filter((m) => m.ready);
    // The models speak for themselves; the add-on status only counts without a library.
    const featureReady = Boolean(modelOptions.length === 0 && summary && summary.status === 'ready' && summary.setupComplete);
    const summaryReady = readyModels.length > 0 || (featureReady && summary.runtimeOutdated !== true);
    const needsRepair = Boolean(summaryEligible && !summaryReady && !summaryBusy
      && (modelOptions.some((m) => m.needsRepair) || (featureReady && summary.runtimeOutdated === true)));
    const installedModelName = readyModels.length > 0
      ? ((summaryLibrary && summaryLibrary.defaultModelId && readyModels.find((m) => m.modelId === summaryLibrary.defaultModelId)?.modelName) || readyModels[0].modelName)
      : ((summary && summary.modelName) || '');

    const selectedModel = selectOnboardingSummaryModel(modelOptions, {
      preferredModelId: selectedSummaryModelId,
      suggestedModelId: suggestedSummaryModelId,
      defaultModelId: summaryLibrary && summaryLibrary.defaultModelId ? summaryLibrary.defaultModelId : '',
    });

    // A running download may be for another model than the selected one, for example after the wizard was reopened.
    const downloadingModel = summaryBusy
      ? modelOptions.find((m) => m.modelId === String((summaryProgress && summaryProgress.modelId) || ''))
      : null;

    const memoryInsufficient = Boolean(
      summaryEligible
      && !summaryReady
      && modelOptions.length > 0
      && !selectedModel
      && modelOptions.every((m) => m.memoryBlocked),
    );
    const storageInsufficient = Boolean(
      summaryEligible
      && !summaryReady
      && modelOptions.length > 0
      && !selectedModel
      && !memoryInsufficient
      && modelOptions.every((m) => m.disabled),
    );

    const summaryNeeds = `Needs an Apple Silicon Mac or a compatible NVIDIA graphics card${store ? ' with CUDA 13 graphics software' : ''}.`;
    let summaryRequirement = '';
    if (!summaryEligible) {
      if (summary && summary.availability && summary.availability.supported === false && summary.availability.reason) {
        summaryRequirement = describeAddonLimit('summary', summary.availability.reason, summaryNeeds, { isStoreBuild: store, platform: normalizedPlatform });
      } else if (normalizedPlatform === 'linux' && isLinuxDriverBelow(driverVersion, LINUX_CUDA13_MIN_DRIVER)) {
        summaryRequirement = `On Linux, Summaries & Chat needs an NVIDIA graphics card (Turing or newer) and driver ${LINUX_CUDA13_MIN_DRIVER} or newer.`;
      } else if (gpuStatusHelpers && typeof gpuStatusHelpers.buildBackendGpuGuidance === 'function') {
        const g = gpuStatusHelpers.buildBackendGpuGuidance({
          backend: 'summary',
          platform: normalizedPlatform,
          arch: normalizedArch,
          isStoreBuild: store,
          gpuInfo: gpuInfo || { hasGPU: Boolean(hasNvidiaGpu) },
          cudaInfo,
          systemCuda: effectiveSystemCuda,
          availability: summary && summary.availability ? summary.availability : null,
        });
        summaryRequirement = (g && g.message) || summaryNeeds;
      } else {
        summaryRequirement = summaryNeeds;
      }
    } else if (memoryInsufficient) {
      const firstReason = modelOptions.find((m) => m.disabledReason)?.disabledReason || '';
      summaryRequirement = firstReason || 'This device doesn’t have enough graphics memory (or shared memory on Mac) for Summaries & Chat models.';
    } else if (storageInsufficient) {
      const firstReason = modelOptions.find((m) => m.disabledReason)?.disabledReason || '';
      summaryRequirement = firstReason || 'Not enough free disk space for a Summaries & Chat model. Free up space and try again.';
    }

    const showModelPicker = Boolean(summaryEligible && !memoryInsufficient && !storageInsufficient && modelOptions.length > 0);
    const selectedIsReady = Boolean(selectedModel && selectedModel.ready);
    const showSummarySetupButton = Boolean(
      summaryEligible
      && !memoryInsufficient
      && !storageInsufficient
      && !summaryBusy
      && (showModelPicker ? Boolean(selectedModel && !selectedIsReady) : !summaryReady),
    );

    const summaryFreeSpaceNote = selectedModel?.requiredFreeBytes
      ? `Needs about ${formatters.formatBytesRoundedUp(selectedModel.requiredFreeBytes)} of free disk space. ` : '';
    const summaryDownloadNote = `${summaryFreeSpaceNote}Runs on this device.`;

    return {
      isEligible: summaryEligible,
      isReady: summaryReady,
      isBusy: summaryBusy,
      isCancelling: summaryCancelling,
      memoryInsufficient,
      storageInsufficient,
      installedModelName,
      showModelPicker,
      modelOptions,
      selectedModelId: selectedModel ? selectedModel.modelId : null,
      downloadingModelId: downloadingModel ? downloadingModel.modelId : null,
      selectedModelName: (summaryBusy ? downloadingModel : selectedModel)?.modelName || '',
      selectedModelReady: selectedIsReady,
      showSetupButton: showSummarySetupButton,
      setupDisabled: Boolean(diarizationBusy),
      showCancelButton: summaryBusy,
      cancelDisabled: summaryCancelling,
      needsRepair,
      buttonLabel: selectedModel
        ? `${selectedModel.needsRepair ? 'Repair' : 'Download'} ${selectedModel.modelName}` : 'Set up Summaries & Chat',
      cancelButtonLabel: summaryCancelling ? 'Cancelling…' : 'Cancel',
      statusBadge: summaryReady ? 'Ready' : (summaryBusy ? 'Setting up' : (needsRepair ? 'Needs repair'
        : (summaryEligible && !memoryInsufficient && !storageInsufficient ? 'Optional' : 'Unavailable'))),
      statusTone: summaryReady ? 'ready' : (summaryBusy ? 'active' : (needsRepair ? 'warning' : 'muted')),
      downloadFacts: selectedModel?.downloadFacts || null,
      downloadNote: summaryDownloadNote,
      requirementText: summaryRequirement,
      progress: {
        visible: summaryBusy,
        percent: summaryProgress && Number.isFinite(summaryProgress.percent) ? Math.round(summaryProgress.percent) : null,
        text: (summaryProgress && summaryProgress.message) || 'Setting up Summaries & Chat…',
      },
      ...errorFields(summaryProgress && summaryProgress.error ? { message: summaryProgress.message, details: summaryProgress.details } : ''),
    };
  }

  function buildOnboardingAddonsStepView({
    aiStatus = null,
    platform = '',
    arch = '',
    isStoreBuild = false,
    hasNvidiaGpu = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    diarizationProgress = null,
    summaryProgress = null,
    selectedSummaryModelId = '',
    suggestedSummaryModelId = '',
    formatBytes = null,
  } = {}) {
    const fmt = resolveFormatBytes(formatBytes);
    const normalizedPlatform = String(platform || '').trim().toLowerCase();
    const normalizedArch = String(arch || '').trim().toLowerCase();
    const store = Boolean(isStoreBuild);
    const effectiveSystemCuda = systemCuda || (gpuInfo && gpuInfo.systemCuda) || null;
    const driverVersion = resolveDriverVersion({ gpuInfo, cudaInfo, systemCuda: effectiveSystemCuda });

    const diarization = aiStatus && aiStatus.features ? aiStatus.features.diarization : null;
    const summary = aiStatus && aiStatus.features ? aiStatus.features.summary : null;
    const summaryLibrary = aiStatus && aiStatus.summaryLibrary ? aiStatus.summaryLibrary : null;

    const diarizationBusy = Boolean(
      (diarizationProgress && diarizationProgress.active && !diarizationProgress.terminal)
      || (diarization && (diarization.status === 'downloading' || diarization.status === 'validating')),
    );
    const summaryBusy = Boolean(
      (summaryProgress && summaryProgress.active && !summaryProgress.terminal)
      || (summary && (summary.status === 'downloading' || summary.status === 'validating')),
    );
    const anyAddonBusy = diarizationBusy || summaryBusy;
    const device = {
      normalizedPlatform, normalizedArch, store, hasNvidiaGpu, gpuInfo, cudaInfo, effectiveSystemCuda, driverVersion,
    };

    return {
      anyAddonBusy,
      diarization: buildSpeakerIdAddonView({ diarization, diarizationProgress, diarizationBusy, summaryBusy }, device),
      summary: buildSummaryAddonView({
        summary, summaryLibrary, summaryProgress, selectedSummaryModelId, suggestedSummaryModelId, diarizationBusy, summaryBusy, fmt,
      }, device),
    };
  }

  // ==========================================================================
  // Step 5: Finish Summary View
  // ==========================================================================

  const FINISH_ACTIVE_STATUS = Object.freeze({
    status: 'Setting up',
    detail: 'Ready after setup finishes.',
    tone: 'active',
  });

  function buildFinishTranscriptionStatus(view, engineName = 'Parakeet v3') {
    if (view.isBusy) return FINISH_ACTIVE_STATUS;
    if (view.isReady) {
      return { status: view.statusBadge, detail: 'New recordings are transcribed on this device.', tone: 'ready' };
    }
    if (view.isUnsupported) {
      return { status: view.statusBadge, detail: view.unsupportedMessage, tone: 'muted' };
    }
    if (view.setupOperation === 'repair') {
      return {
        status: view.statusBadge,
        detail: view.state === 'device-unavailable'
          ? `Check the device or repair ${engineName} in Settings > Transcription. You can still record audio.`
          : `Repair ${engineName} in Settings > Transcription. You can still record audio.`,
        tone: 'warning',
      };
    }
    if (view.errorText && view.setupOperation !== 'recheck') {
      return { status: 'Setup failed', detail: `Try setting up ${engineName} again in Settings > Transcription. You can still record audio.`, tone: 'warning' };
    }
    if (!view.canSetup || view.setupOperation === 'recheck') {
      return { status: 'Not checked', detail: `Check ${engineName} in Settings > Transcription. You can still record audio.`, tone: 'muted' };
    }
    return { status: view.statusBadge, detail: `You can record now and set up ${engineName} later in Settings > Transcription.`, tone: 'muted' };
  }

  /**
   * The transcription row of the last step: the engine in use, never the engine whose card was opened. Until
   * something was set up it names none, because Parakeet is then in use only by default.
   */
  function buildFinishTranscriptionItem(parakeet, qwen, activeQwen) {
    if (activeQwen?.view) {
      const { modelId, view } = activeQwen;
      const shortLabel = view.variants?.find((item) => item.modelId === modelId)?.shortLabel || view.selectedShortLabel || '0.6B';
      // Only a model that can run comes here. The badge and the set-up of the view can belong to another size.
      const ready = { isReady: true, statusBadge: view.isReady ? view.statusBadge : 'Ready' };
      return { label: `Transcription (Qwen3-ASR ${shortLabel})`, ...buildFinishTranscriptionStatus(ready, 'Qwen3-ASR') };
    }
    // Set up, being set up, or broken: anything but untouched.
    const isStarted = (view) => Boolean(view && !view.isUnsupported && view.setupOperation !== 'recheck' && (view.statusBadge !== 'Not set up' || view.errorText));
    if (parakeet.isReady && qwen?.anyReady) {
      return { label: 'Transcription (Parakeet v3 & Qwen3-ASR)', ...buildFinishTranscriptionStatus(parakeet) };
    }
    const isParakeet = isStarted(parakeet) || Boolean(qwen?.anyReady);
    if (!isParakeet && isStarted(qwen)) {
      return { label: `Transcription (Qwen3-ASR ${qwen.selectedShortLabel || '0.6B'})`, ...buildFinishTranscriptionStatus(qwen, 'Qwen3-ASR') };
    }
    const status = buildFinishTranscriptionStatus(parakeet);
    if (isParakeet) return { label: 'Transcription (Parakeet v3)', ...status };
    return {
      label: 'Transcription',
      ...(parakeet.isUnsupported && (!qwen || qwen.isUnsupported)
        ? status
        : { status: 'Not set up', detail: 'You can record now and set up transcription later in Settings > Transcription.', tone: 'muted' }),
    };
  }

  /**
   * The transcription row while Qwen3-ASR is the engine in use and its model cannot run. It names that model,
   * whatever card is open and whatever else is ready, and offers Parakeet. Null when the usual row is true.
   */
  function buildFinishUnusableQwenItem(parakeet, qwen, modelId) {
    const model = qwen.variants.find((item) => item.modelId === modelId);
    if (model ? model.ready : qwen.isReady) return null;
    const label = `Transcription (Qwen3-ASR ${model?.shortLabel || qwen.selectedShortLabel})`;
    const status = { ...buildFinishTranscriptionStatus({ ...qwen, isReady: false }, 'Qwen3-ASR') };
    if (!qwen.isUnsupported && (qwen.isChecking || qwen.setupOperation === 'recheck')) return { label, ...status };
    // `qwen` describes another model while that one is being set up, and when this computer cannot run this one.
    const isOther = qwen.selectedModelId !== modelId;
    if (qwen.isBusy && !isOther) return { label, ...FINISH_ACTIVE_STATUS };
    const isBlocked = Boolean(model?.hardBlocked);
    const needsRepair = !isBlocked && (isOther ? Boolean(model?.installed) : qwen.setupOperation === 'repair');
    if (needsRepair && isOther) {
      Object.assign(status, { detail: 'Repair Qwen3-ASR in Settings > Transcription. You can still record audio.', tone: 'warning' });
    }
    if (!qwen.isUnsupported && !needsRepair && (isBlocked || isOther || !qwen.errorText)) {
      Object.assign(status, {
        status: 'Not set up',
        detail: (isBlocked && model.fitNote) || 'Set up this model in Settings > Transcription to transcribe new recordings.',
        tone: 'warning',
      });
    } else if (needsRepair) {
      status.status = 'Needs repair'; // The badge of the engine can stand for another model.
    }
    let action = null;
    // A model that is being set up becomes the engine in use when it is done, so a change now would not last.
    if (!qwen.isBusy && !parakeet.setupDisabled) {
      if (parakeet.isReady) action = { id: 'use-parakeet', label: 'Use Parakeet v3' };
      else if (parakeet.canSetup) action = { id: 'use-parakeet', label: 'Set up Parakeet v3' };
    }
    return { label, ...status, ...(action ? { action } : {}) };
  }

  function buildFinishAddonStatus(view, readyDetail) {
    if (view.isBusy) return FINISH_ACTIVE_STATUS;
    if (view.isReady) return { status: view.statusBadge, detail: readyDetail, tone: 'ready' };
    if (view.errorText) return { status: 'Setup failed', detail: 'Try again in Settings > AI Add-ons.', tone: 'warning' };
    if (view.needsRepair) return { status: view.statusBadge, detail: 'Repair Summaries & Chat in Settings > AI Add-ons.', tone: 'warning' };
    if (view.requirementText) return { status: view.statusBadge, detail: view.requirementText, tone: 'muted' };
    return { status: view.statusBadge, detail: 'You can set this up later in Settings > AI Add-ons.', tone: 'muted' };
  }

  // Takes the views of the earlier steps, so a setup state cannot read differently here.
  function buildOnboardingFinishStepView({
    transcriptionView = null,
    qwenView = null,
    activeQwen = null, // Set while Qwen3-ASR is the engine in use: its model, and the view of that model.
    addonsView = null,
    selectedMicId = '',
    selectedMicName = '',
    defaultCaptureMode = 'mic-and-desktop',
    recordingLanguages = [],
  } = {}) {
    const transcription = transcriptionView || buildOnboardingTranscriptionStepView();
    const addons = addonsView || buildOnboardingAddonsStepView();
    const transcriptionItem = {
      id: 'transcription',
      ...((activeQwen?.view && buildFinishUnusableQwenItem(transcription, activeQwen.view, activeQwen.modelId))
        || buildFinishTranscriptionItem(transcription, qwenView, activeQwen)),
    };
    const diarizationItem = {
      id: 'diarization',
      label: 'Speaker Identification',
      ...buildFinishAddonStatus(addons.diarization, 'New transcripts include speaker labels.'),
    };
    const summaryItem = {
      id: 'summary',
      label: 'Summaries & Chat',
      ...buildFinishAddonStatus(addons.summary, addons.summary.installedModelName
        ? `Installed: ${addons.summary.installedModelName}. Manage models in Settings > AI Add-ons.`
        : 'Summaries and Chat run on this device.'),
    };

    const modeOption = CAPTURE_MODE_OPTIONS.find((opt) => opt.value === defaultCaptureMode) || CAPTURE_MODE_OPTIONS[0];
    const languages = transcriptionEngineHelpers.sortLanguages(recordingLanguages);
    const languageItem = {
      id: 'languages',
      label: 'Your languages',
      status: '',
      detail: languages.map(transcriptionEngineHelpers.getTranscriptionLanguageLabel).join(', ') || 'None picked',
    };
    // Without a microphone the name is only the prompt of the list. Desktop audio alone needs none.
    const micText = selectedMicId ? String(selectedMicName || '').trim() : '';
    const isMicMissing = !selectedMicId && modeOption.value !== 'desktop-only';
    const audioItem = {
      id: 'audio',
      label: 'Audio',
      status: isMicMissing ? 'Not chosen' : 'Ready',
      detail: isMicMissing ? 'Choose a microphone on the Record page.' : [micText, modeOption.label].filter(Boolean).join(' · '),
      tone: isMicMissing ? 'warning' : 'ready',
    };

    const hasBackgroundDownloads = Boolean(transcription.isBusy || (qwenView && qwenView.isBusy) || addons.anyAddonBusy);
    return {
      items: [languageItem, transcriptionItem, audioItem, diarizationItem, summaryItem],
      hasBackgroundDownloads,
      backgroundDownloadsNote: hasBackgroundDownloads
        ? 'Downloads continue in the background. Check progress in Downloads.'
        : '',
      finishButtonLabel: 'Start using AvaNevis',
    };
  }

  return {
    ACTIVE_PARAKEET_STATES,
    LINUX_CUDA13_MIN_DRIVER,
    detectLegacyCudaContext,
    getLinuxSummaryGpuBlocker,
    hasDetectedNvidiaGpu,
    isLinuxDriverBelow,
    isSummaryDeviceCheckPending,
    resolveComputeCapability,
    resolveDriverVersion,
    buildOnboardingCudaStepView,
    buildOnboardingTranscriptionStepView,
    buildOnboardingQwenStepView,
    buildOnboardingEngineBadge,
    buildOnboardingAddonsStepView,
    buildOnboardingFinishStepView,
    selectOnboardingSummaryModel,
  };
}));
