// The prompts on Home: what is still to set up, what was dismissed, and the transcript gate.

function getRendererPlatform() {
  return homePromptContext.platform || inferRendererHostFamily(navigator.platform);
}

let summarySetupPromptsDismissedSession = false;
let diarizationSetupPromptDismissedSession = false;

function getRendererLocalStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch (_error) {
    return null;
  }
}

function isDiarizationSetupPromptDismissed() {
  if (diarizationSetupPromptDismissedSession) {
    return true;
  }
  const storage = getRendererLocalStorage();
  const reader = typeof readDiarizationSetupPromptDismissed === 'function'
    ? readDiarizationSetupPromptDismissed
    : (typeof window !== 'undefined' && window.recordBannerHelpers && window.recordBannerHelpers.readDiarizationSetupPromptDismissed);
  if (typeof reader === 'function') {
    return reader(storage);
  }
  try {
    return Boolean(storage && storage.getItem('avanevis-diarization-setup-prompt-dismissed') === '1');
  } catch (_error) {
    return false;
  }
}

function dismissDiarizationSetupPrompt() {
  diarizationSetupPromptDismissedSession = true;
  const storage = getRendererLocalStorage();
  const writer = typeof writeDiarizationSetupPromptDismissed === 'function'
    ? writeDiarizationSetupPromptDismissed
    : (typeof window !== 'undefined' && window.recordBannerHelpers && window.recordBannerHelpers.writeDiarizationSetupPromptDismissed);
  if (typeof writer === 'function') {
    writer(true, storage);
  } else {
    try {
      if (storage && typeof storage.setItem === 'function') {
        storage.setItem('avanevis-diarization-setup-prompt-dismissed', '1');
      }
    } catch (_error) {
      // Ignore storage errors in restricted contexts; in-memory fallback remains active.
    }
  }
  if (typeof copySettingsToMain === 'function') copySettingsToMain();
  if (typeof updateHomeAiAddonCTA === 'function') {
    updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
  }
}

function isSummarySetupPromptsDismissed() {
  if (summarySetupPromptsDismissedSession) {
    return true;
  }
  const storage = getRendererLocalStorage();
  if (typeof readSummarySetupPromptsDismissed === 'function') {
    return readSummarySetupPromptsDismissed(storage);
  }
  try {
    return Boolean(storage && storage.getItem('avanevis-summary-setup-prompts-dismissed') === '1');
  } catch (_error) {
    return false;
  }
}

function getSummaryHardwareContext(aiStatus = typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null) {
  const summary = aiStatus && aiStatus.features ? aiStatus.features.summary : null;
  const library = aiStatus && aiStatus.summaryLibrary ? aiStatus.summaryLibrary : null;
  const hasPromptCtx = typeof homePromptContext !== 'undefined' && homePromptContext;
  return {
    summary,
    summaryLibrary: library,
    platform: typeof getRendererPlatform === 'function' ? getRendererPlatform() : '',
    arch: hasPromptCtx && homePromptContext.arch ? homePromptContext.arch : '',
    isStoreBuild: Boolean(typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild),
    hasNvidiaGpu: Boolean(hasPromptCtx && homePromptContext.hasNvidiaGpu),
    gpuInfo: typeof lastGpuCheckInfo !== 'undefined' ? lastGpuCheckInfo : null,
    cudaInfo: typeof lastCudaCheckInfo !== 'undefined' ? lastCudaCheckInfo : null,
    systemCuda: typeof lastStoreSystemCudaStatus !== 'undefined' ? lastStoreSystemCudaStatus : null,
  };
}

// Whether the open recording has a transcript for Summary, Chat, Copy and Export to use.
let currentMeetingTranscriptGate = {
  available: true, state: 'available', reason: '', summaryAvailable: true, summaryReason: '', summaryMessage: '',
};

function updateTranscriptActions(meeting, { loaded = true, held = false } = {}) {
  const audioOnly = isAudioOnlyMeeting(meeting) || audioOnlyTranscriptionsInFlight.has(String(meeting?.id || ''));
  const waitsForUser = waitsForTranscribe(meeting, getTranscriptionRetryContext());
  const retry = getMeetingRetry(meeting);
  currentMeetingTranscriptGate = getTranscriptActionGate(meeting, {
    loaded,
    held,
    running: isTranscriptionRunning(meeting),
    retryAvailable: !isMeetingTranscriptionRetryable(meeting)
      || (waitsForUser ? retry.available : canStillBeTranscribed(meeting, retry)),
    ...(audioOnly ? { audioOnlyState: getAudioOnlyTranscriptionState(meeting) } : {}),
  });
  const { available, reason } = currentMeetingTranscriptGate;
  for (const id of ['ask-meeting-in-chat-btn', 'copy-transcript-btn', 'save-meeting-transcript-btn']) {
    const button = document.getElementById(id);
    if (!button) continue;
    if (button.dataset.defaultTitle === undefined) button.dataset.defaultTitle = button.title || '';
    button.disabled = !available;
    button.title = available ? button.dataset.defaultTitle : reason;
  }
  updateSummaryGenerationButtons();
}

function resolveEmptySummaryPlaceholderText(aiStatus = typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null) {
  const hasUsableModel = Boolean(
    (typeof usableSummaryModels === 'function' && usableSummaryModels().length > 0)
    || (aiStatus?.features?.summary?.status === 'ready' && aiStatus?.features?.summary?.setupComplete),
  );
  const hardwareSupported = typeof isSummaryHardwareEligible === 'function'
    ? isSummaryHardwareEligible(getSummaryHardwareContext(aiStatus))
    : true;
  return typeof getEmptySummaryPlaceholderMessage === 'function'
    ? getEmptySummaryPlaceholderMessage({
      hasUsableModel,
      hardwareSupported,
      dismissed: isSummarySetupPromptsDismissed(),
      platform: getRendererPlatform(),
      transcriptMessage: typeof currentMeetingTranscriptGate !== 'undefined' ? currentMeetingTranscriptGate.summaryMessage : '',
    })
    : 'No summary yet. Set up Summaries & Chat to make one.';
}

function refreshCurrentMeetingEmptySummaryPlaceholder() {
  const summaryEl = document.getElementById('meeting-summary');
  if (!summaryEl || !summaryEl.classList?.contains('is-empty') || summaryEl.dataset?.markdown) {
    return;
  }
  const activeMeetingId = typeof currentMeetingId !== 'undefined' ? currentMeetingId : null;
  if (!activeMeetingId) {
    return;
  }
  if (
    typeof summaryGenerationMeetingId !== 'undefined'
    && summaryGenerationMeetingId
    && String(summaryGenerationMeetingId) === String(activeMeetingId)
  ) {
    return;
  }
  if (typeof summaryEl.querySelector === 'function' && summaryEl.querySelector('.placeholder.error')) {
    return;
  }
  if (typeof showSummaryMessage === 'function') {
    showSummaryMessage(resolveEmptySummaryPlaceholderText());
  }
}

function dismissSummarySetupPrompts() {
  summarySetupPromptsDismissedSession = true;
  const storage = getRendererLocalStorage();
  if (typeof writeSummarySetupPromptsDismissed === 'function') {
    writeSummarySetupPromptsDismissed(true, storage);
  } else {
    try {
      if (storage && typeof storage.setItem === 'function') {
        storage.setItem('avanevis-summary-setup-prompts-dismissed', '1');
      }
    } catch (_error) {
      // Ignore storage errors in restricted contexts; in-memory fallback remains active.
    }
  }
  if (typeof copySettingsToMain === 'function') copySettingsToMain();
  if (typeof updateHomeAiAddonCTA === 'function') {
    updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
  }
  if (typeof renderChatOnboardingAndComposer === 'function') {
    renderChatOnboardingAndComposer();
  }
  refreshCurrentMeetingEmptySummaryPlaceholder();
}

/**
 * A Parakeet install or repair that this window is not tracking through parakeetEngineOperation: a
 * step of the CUDA upgrade, or a setup that was already running when the window reloaded.
 */
function getUntrackedParakeetSetup() {
  if (parakeetEngineOperation) return null;
  const entry = downloadsIndicatorState?.entries?.parakeet;
  return entry && entry.status !== 'error' ? entry : null;
}

/** 'install', 'repair', 'validate' or 'remove' while that runs, however it was started. */
function getParakeetOperation() {
  return parakeetEngineOperation || getUntrackedParakeetSetup()?.operation || null;
}

/**
 * At start-up: Record, History and the import window name what is missing, so they need the status of TinyASR, and
 * that of Qwen3-ASR when a language uses it, or when Parakeet is not ready. This only reads.
 */
function readQwenStatusForPrompts() {
  const used = window.languageChoiceHelpers.listUsedModels(getLanguagePreferences(), getLanguageContext());
  if (used.some(({ engine }) => engine === ENGINE_QWEN3_ASR) || getTranscriptionModel().engine === ENGINE_QWEN3_ASR || parakeetEngineStatus?.status !== 'ready') {
    void refreshQwen3AsrEngineStatus({ includeStorage: false, allowWhileBusy: qwenEngineStatus === null });
  }
  void refreshTinyAsrEngineStatus();
}

/**
 * The one state of the model that transcribes the language on Record, or `language`, behind the Record banner, the Start
 * prompt and the import window.
 */
function getParakeetRecordStatus(language = undefined) {
  return describeChosenEngineStatus(
    getTranscriptionRetryContext(),
    resolveParakeetRecordStatus(parakeetEngineStatus, getParakeetOperation()),
    language ?? getRecordLanguage(),
  );
}

function updateHomeAiAddonCTA(aiStatus) {
  // Every engine status and every choice in Settings ends here.
  if (typeof refreshRetryEngineUI === 'function') refreshRetryEngineUI();
  if (typeof renderNextStopHint === 'function') renderNextStopHint();
  if (typeof syncModelUpdate === 'function') syncModelUpdate();
  const parakeetBanner = document.getElementById('parakeet-setup-banner');
  const ctaRow = document.getElementById('ai-addon-cta-row');
  const cta = document.getElementById('ai-addon-cta');
  const ctaDismiss = document.getElementById('ai-addon-cta-dismiss');
  const speakerPrompt = document.getElementById('diarization-setup-prompt');
  const speakerDismiss = document.getElementById('diarization-setup-prompt-dismiss');
  const isStoreBuild = Boolean(typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild);
  const bannerSelector = typeof selectRecordSetupBanner === 'function'
    ? selectRecordSetupBanner
    : (typeof window !== 'undefined' && window.recordBannerHelpers && typeof window.recordBannerHelpers.selectRecordSetupBanner === 'function'
      ? window.recordBannerHelpers.selectRecordSetupBanner
      : null);
  const recordStatus = bannerSelector ? getParakeetRecordStatus() : null;
  const needsSetup = recordStatus?.modelId && !['ready', 'unsupported', 'unknown'].includes(recordStatus.status)
    && typeof getSpeechSetupOffer === 'function';
  const prompt = bannerSelector
    ? bannerSelector({
      speech: needsSetup ? getSpeechSetupOffer(recordStatus.modelId) : null,
      parakeetStatus: recordStatus,
      isUpdating: typeof isUpdatingEngine === 'function' && isUpdatingEngine(getParakeetRecordStatus()?.engine),
      aiStatus,
      platform: getRendererPlatform(),
      arch: typeof homePromptContext !== 'undefined' && homePromptContext && homePromptContext.arch ? homePromptContext.arch : '',
      isStoreBuild,
      hasNvidiaGpu: Boolean(typeof homePromptContext !== 'undefined' && homePromptContext && homePromptContext.hasNvidiaGpu),
      gpuInfo: typeof lastGpuCheckInfo !== 'undefined' ? lastGpuCheckInfo : null,
      cudaInfo: typeof lastCudaCheckInfo !== 'undefined' ? lastCudaCheckInfo : null,
      systemCuda: typeof lastStoreSystemCudaStatus !== 'undefined' ? lastStoreSystemCudaStatus : null,
      diarizationProgressActive: Boolean(aiAddonDownloadState.diarization.active),
      diarizationProgressError: Boolean(aiAddonDownloadState.diarization.active && aiAddonDownloadState.diarization.error),
      diarizationDismissed: typeof isDiarizationSetupPromptDismissed === 'function' ? isDiarizationSetupPromptDismissed() : false,
      summaryDismissed: typeof isSummarySetupPromptsDismissed === 'function' ? isSummarySetupPromptsDismissed() : false,
    })
    : buildHomeAiAddonPrompt({
      aiStatus,
      platform: getRendererPlatform(),
      arch: typeof homePromptContext !== 'undefined' && homePromptContext && homePromptContext.arch ? homePromptContext.arch : '',
      cudaInstalled: homePromptContext.cudaInstalled,
      hasNvidiaGpu: homePromptContext.hasNvidiaGpu,
      gpuInfo: typeof lastGpuCheckInfo !== 'undefined' ? lastGpuCheckInfo : null,
      cudaInfo: typeof lastCudaCheckInfo !== 'undefined' ? lastCudaCheckInfo : null,
      systemCuda: typeof lastStoreSystemCudaStatus !== 'undefined' ? lastStoreSystemCudaStatus : null,
      progressActive: Boolean(aiAddonDownloadState.diarization.active),
      isStoreBuild,
      summarySetupPromptDismissed: typeof isSummarySetupPromptsDismissed === 'function' ? isSummarySetupPromptsDismissed() : false,
    });

  if (!prompt) {
    if (parakeetBanner) {
      parakeetBanner.classList?.remove('is-error');
      parakeetBanner.style.display = 'none';
    }
    if (ctaRow) {
      ctaRow.style.display = 'none';
    }
    if (cta) {
      cta.classList?.remove('is-error');
      cta.disabled = true;
      cta.style.display = 'none';
    }
    if (speakerPrompt) {
      speakerPrompt.classList?.remove('is-error');
      speakerPrompt.style.display = 'none';
    }
    return;
  }

  if (prompt.feature === 'parakeet' && parakeetBanner) {
    if (ctaRow) {
      ctaRow.style.display = 'none';
    }
    if (cta) {
      cta.classList?.remove('is-error');
      cta.disabled = true;
      cta.style.display = 'none';
    }
    if (speakerPrompt) {
      speakerPrompt.classList?.remove('is-error');
      speakerPrompt.style.display = 'none';
    }
    const title = document.getElementById('parakeet-setup-banner-title');
    const message = document.getElementById('parakeet-setup-banner-message');
    const actionBtn = document.getElementById('parakeet-setup-banner-btn');
    if (title) title.textContent = prompt.title;
    if (message) message.textContent = prompt.message;
    if (actionBtn) {
      actionBtn.textContent = prompt.buttonLabel;
    }
    parakeetBanner.dataset.focusRepair = prompt.focusRepair ? 'true' : 'false';
    parakeetBanner.dataset.engine = prompt.engine;
    parakeetBanner.dataset.offers = prompt.offers ? 'true' : 'false';
    parakeetBanner.classList?.toggle('is-error', Boolean(prompt.isError));
    parakeetBanner.style.display = 'flex';
    return;
  }

  if (parakeetBanner) {
    parakeetBanner.classList?.remove('is-error');
    parakeetBanner.style.display = 'none';
  }

  if (prompt.feature === 'diarization' && speakerPrompt) {
    if (ctaRow) {
      ctaRow.style.display = 'none';
    }
    if (cta) {
      cta.classList?.remove('is-error');
      cta.disabled = true;
      cta.style.display = 'none';
    }
    const title = document.getElementById('diarization-setup-prompt-title');
    const message = document.getElementById('diarization-setup-prompt-message');
    const diarization = aiStatus && aiStatus.features ? aiStatus.features.diarization : null;
    const progressError = Boolean(aiAddonDownloadState.diarization.active && aiAddonDownloadState.diarization.error);
    const isErrorState = Boolean((diarization && diarization.status === 'error') || progressError);
    if (title) title.textContent = prompt.title;
    // A failed set-up says why in the progress block below, with its Details.
    if (message) message.textContent = prompt.message;
    speakerPrompt.classList?.toggle('is-error', isErrorState);
    const diarizationControlState = buildAiAddonControlState({
      feature: diarization,
      type: 'diarization',
      setupActive: isAiAddonSetupLockingControls({
        featureStatus: diarization && diarization.status,
        progressActive: aiAddonDownloadState.diarization.active,
        progressTerminal: Boolean(aiAddonDownloadState.diarization.terminal),
      }),
      unsupported: diarization && diarization.status === 'unsupported',
    });
    applyAiAddonButtonState({
      setupButton: document.getElementById('home-setup-diarization-btn'),
      controlState: diarizationControlState,
      setupLabel: isErrorState ? 'Retry setup' : getDiarizationSetupButtonLabel(),
      validateLabel: getAiAddonValidateButtonLabel(),
      removeLabel: getAiAddonRemoveButtonLabel(),
    });
    if (speakerDismiss) {
      speakerDismiss.hidden = prompt.dismissible === false || diarizationControlState.isBusy;
    }
    renderAiAddonProgress('diarization');
    speakerPrompt.style.display = 'flex';
    return;
  }

  if (speakerPrompt) {
    speakerPrompt.classList?.remove('is-error');
    speakerPrompt.style.display = 'none';
  }
  if (!cta) {
    return;
  }
  const title = document.getElementById('ai-addon-cta-title');
  const sub = document.getElementById('ai-addon-cta-sub');
  if (title) title.textContent = prompt.title;
  if (sub) sub.textContent = prompt.message;
  cta.title = prompt.title;
  if (typeof cta.setAttribute === 'function') {
    cta.setAttribute('aria-label', prompt.title);
  }
  cta.dataset.feature = prompt.feature;
  cta.classList?.toggle('is-error', Boolean(prompt.isError));
  cta.disabled = false;
  cta.style.display = 'flex';
  if (ctaDismiss) {
    ctaDismiss.hidden = prompt.dismissible === false;
  }
  if (ctaRow) {
    ctaRow.style.display = 'flex';
  }
}

function setupHomeAiAddonCTA() {
  const parakeetBannerBtn = document.getElementById('parakeet-setup-banner-btn');
  if (parakeetBannerBtn) {
    parakeetBannerBtn.addEventListener('click', () => {
      const banner = document.getElementById('parakeet-setup-banner');
      if (banner?.dataset?.offers === 'true') {
        const { modelId, languageLabel } = getParakeetRecordStatus();
        void offerSpeechSetup(modelId, { language: languageLabel });
        return;
      }
      if (typeof openSettingsAtTranscription === 'function') {
        openSettingsAtTranscription({ focusRepair: banner?.dataset?.focusRepair === 'true', engine: banner?.dataset?.engine });
      }
    });
  }
  const speakerDismiss = document.getElementById('diarization-setup-prompt-dismiss');
  if (speakerDismiss) {
    speakerDismiss.addEventListener('click', (event) => {
      event.stopPropagation();
      dismissDiarizationSetupPrompt();
    });
  }
  const cta = document.getElementById('ai-addon-cta');
  if (cta) {
    cta.addEventListener('click', openSettingsAtSummaryAddon);
  }
  const ctaDismiss = document.getElementById('ai-addon-cta-dismiss');
  if (ctaDismiss) {
    ctaDismiss.addEventListener('click', (event) => {
      event.stopPropagation();
      dismissSummarySetupPrompts();
    });
  }
  setupAiAddonSettingsListeners();
}
