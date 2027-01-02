/**
 * Renderer process - UI logic for AvaNevis (Redesigned)
 */

const COPY_SUCCESS_TIMEOUT_MS = 2000;
const DEFAULT_SUMMARY_PROFILE = 'balanced';
const MAX_PROGRESS_LOG_ENTRIES = 250;
const {
  normalizeCaptureMode,
  getCaptureModeSources,
  normalizeMutedSources,
  isAllActiveRecordingSourcesMuted,
  getRecordingSourceStatusText,
  getSourceMuteButtonView,
  resolveRecordModeMenuKeyAction,
  getRecordButtonAction,
  getRecordingPresenceView,
  shouldShowDiscardRecordingControl,
  isStartRecordingResultDiscarded,
  shouldIssueCompensatingCancelAfterStart,
  resolveCompensatingCancelOutcome,
  isRecordingStopInProgressError,
  isRecordingCancelFinalizedError,
  isRecordingDiscardIncompleteError,
  canHydratedRendererStopRecording,
} = window.recordingStateHelpers;
const {
  getIdleStatusPillText,
  getRecordButtonLabel,
  buildResumePendingBannerView,
  countResumablePendingMeetings,
  buildActivityRows,
  buildRecordingRow,
  getActivityEmptyStateText,
  getActivityChipLabel,
  isCpuTranscriptionJob,
  shouldApplyTranscriptionQueueState,
  buildCompletionToastView,
  buildBackgroundTranscriptionTipView,
  buildSoftQueueDepthWarningView,
} = window.transcriptionActivityHelpers;
const {
  ENGINE_PARAKEET = 'parakeet',
  ENGINE_QWEN3_ASR = 'qwen3-asr',
  ENGINE_TINYASR = 'tinyasr',
  QWEN3_ASR_MAX_CONTEXT_CHARS = 1000,
  normalizeActiveEngine,
  normalizeQwenModelId,
  clampQwenContextTerms,
  normalizeTranscriptionEnginePreferences,
  updateTranscriptionEnginePreferences,
  snapshotTranscriptionSelection: snapshotEngineSelection,
  buildOrdinaryRetryOptions,
  buildSetupCancellationOptions,
  isSupportedTranscriptionLanguage,
  getTranscriptionLanguageLabel,
  resolveTranscriptionResumeAvailability,
  buildParakeetSettingsView,
  getParakeetDownloadConsentMessage,
  getParakeetRepairConsentMessage,
  getAcceptedParakeetDownload,
  getParakeetReplacementConsentMessage,
  describeQwen3AsrModel,
  buildQwen3AsrSettingsView,
} = window.transcriptionEngineHelpers;
const {
  addsProcessorNote,
  canStillBeTranscribed,
  describeChosenEngineStatus,
  describeRetryEngine,
  describeRetryRun,
  describeRetryUse,
  getChoiceContext,
  getProcessorMoveKey,
  isUnsupportedLanguageCode,
  resolveTranscriptionRetryAvailability,
  waitsForTranscribe,
} = window.transcriptionRetryHelpers;
const { needsFirstRecordingLanguages, buildFirstRecordingLanguages, getComputerRecordingLanguage } = window.recordingLanguageHelpers;
const {
  convertEarlierChoices, fillChosenLanguages, hasLanguageChoices, resolveTranscriptionModel, setChosenLanguages,
} = window.languageChoiceHelpers;
const {
  getRecoveryPromptView,
  getRecoveryBannerView,
  mergeClaimedPromptIntoState,
  shouldRequeryRecoveryAfterCaptureIdle,
} = window.recoveryUiHelpers;
const {
  createDownloadsIndicatorState,
  applyAiAddonProgress: applyDownloadsIndicatorAiAddonProgress,
  applyParakeetSetupProgress: applyDownloadsIndicatorParakeetProgress,
  markDownloadCancelling,
  markDownloadFailed,
  clearDownloadEntry,
  beginDownloadAttempt,
  clearResolvedFailures,
  upsertCustomDownloadEntry,
  removeCustomDownloadEntry,
  hydrateActiveDownloadsSnapshot,
  buildDownloadsIndicatorView,
} = window.downloadsIndicatorHelpers || {};
const {
  CUDA_MIGRATION_DOWNLOAD_ID = 'cuda-migration',
  CUDA_MIGRATION_STEP_KINDS,
  detectCudaMigrationState,
  buildCudaMigrationPlan,
  getCudaMigrationPlanSignature,
  getCudaMigrationActivityBlocker,
  buildCudaMigrationCardView,
  createCudaMigrationRunnerState,
  runCudaMigrationPlan,
  buildCudaMigrationDownloadsEntry,
} = window.cudaMigrationHelpers || {};
const {
  ONBOARDING_VERSION = 1,
  evaluateOnboardingStartup,
  isSummaryDeviceCheckPending = () => false,
  buildOnboardingCompletionPatch,
  computeOnboardingSteps,
  findOnboardingResumeIndex,
  buildOnboardingStepAnnouncement,
  buildOnboardingStepperView,
  isOnboardingSetupPrimary,
  buildOnboardingCudaStepView,
  buildOnboardingTranscriptionStepView,
  buildOnboardingQwenStepView,
  buildOnboardingAddonsStepView,
  buildOnboardingFinishStepView,
  resolveOnboardingFocusTrapAction,
} = window.onboardingWizardHelpers || {};
const {
  buildAiAddonControlState,
  buildChatEmptyStateView,
  buildHomeAiAddonPrompt,
  buildRecordingSpeakerSetupGuidance,
  canRunAiAddonControlAction,
  describeFeatureReason,
  getDiarizationSetupMessage,
  getEmptySummaryPlaceholderMessage,
  getSummaryActionControlState,
  getSummaryGenerationButtonView,
  getSummarySetupMessage,
  getUnsupportedAiAddonFootprintRows,
  hasSummaryBrokenInstall,
  isSummaryHardwareEligible,
  normalizeHistoryDetailTab,
  parseTranscriptMarkdownSegments,
  readSummarySetupPromptsDismissed,
  shouldRestoreInlineEditorFocus,
  shouldShowChatOnboardingPrompt,
  shouldSkipMeetingReselect,
  writeSummarySetupPromptsDismissed,
} = window.historyDetailHelpers;
const {
  isCanonicalSpeakerKey,
  extractSpeakerSamples,
  normalizeSpeakerName,
  diffSpeakerNames,
  describeLostSpeakerNames,
} = window.speakerLabelHelpers;
const {
  buildHighlightSegmentsFromParts,
  fallbackFilterMeetingsByTitle,
  findClosestTranscriptSegmentIndex,
  formatJumpTimestamp,
  mergeSearchResultsWithMeetings,
  normalizeHistorySearchQuery,
  parseTimestampStringToSeconds,
} = window.historySearchHelpers;
const {
  RECORDING_TAGS,
  normalizeTag,
  getTagMeta,
  getUsedRecordingTags,
  filterMeetingsByTag,
  getSummaryTagMismatch,
} = window.tagHelpers;
const {
  buildUpdateViewModel,
  renderSafeReleaseNotes,
  shouldAcceptUpdateState,
  shouldAutoSurfaceUpdatePopover,
} = window.updateNotificationHelpers;
const {
  formatAiAddonProgressText,
  formatBytes,
  formatDate,
  formatElapsedDuration,
  formatRelativeDate,
  formatStatusLabel,
} = window.formatters;
const {
  isAudioOnlyMeeting,
  getHistoryRetryButtonView,
  isFirstTranscription,
  getMeetingTranscriptionStatusMessage,
  getMeetingTranscriptionStatusView,
  getSummarySetupClarityText,
  isMeetingTranscriptionRetryable,
  hasMeetingTranscript,
  getTranscriptActionGate,
  getTranscriptPlaceView,
  shouldPromptSpeakerNamesBeforeSummary,
  haveSummarySpeakerNamesChanged,
  formatSummaryFailureView,
} = window.summaryUiHelpers;
const {
  readDiarizationSetupPromptDismissed,
  writeDiarizationSetupPromptDismissed,
  selectRecordSetupBanner,
  readPreRecordParakeetStatus,
  resolveParakeetRecordStatus,
  shouldShowPreRecordParakeetPrompt,
  buildPreRecordParakeetPrompt,
} = window.recordBannerHelpers || {};
const {
  formatTransferStats,
  getAiAddonPrerequisitePrompt,
  getAiAddonRemoveButtonLabel,
  getAiAddonValidateButtonLabel,
  getDiarizationDownloadConsentMessage,
  getDiarizationHardwareRequirement,
  getDiarizationRemoveConfirmMessage,
  getDiarizationSetupButtonLabel,
  getIpcErrorMessage,
  getRetiredSummaryModelNotice,
  getSummarySetupButtonLabel,
  isAiAddonProgressPhase,
  isAiAddonSetupLockingControls,
  isAiAddonTerminalStatus,
  isRetiredSummaryRuntimeRepairOffered,
  isSetupCancelError,
  resolveAiAddonSetupOutcome,
  resolveAiAddonsHeaderStatus,
} = window.aiAddonUiHelpers;
const { clearElement } = window.domHelpers;
const { meetingIdsEqual, resolveLoadedList } = window.meetingHelpers;
const { createNewestCheck, getUnsupportedGpuSettingsCopy, getLinuxCudaSettingsDescription, getLinuxLegacyCudaRuntimeCopy, getLinuxCudaUninstallConfirmSuffix, shouldShowGpuUninstallButton, buildDirectGpuSettingsGuidance } = window.gpuSettingsHelpers;
const { shouldShowStoreGpuStatusPanel, buildStoreGpuStatusViewModel } = window.gpuStatusHelpers || {
  shouldShowStoreGpuStatusPanel: () => false,
  buildStoreGpuStatusViewModel: () => null,
};
const {
  inferRendererHostFamily,
  getEmptyMicrophoneDeviceGuidance,
  getRecordingPermissionFailureGuidance,
  toOpaqueDeviceId,
  decorateDesktopDevices,
  isDesktopCaptureDisabledSelection,
  resolveInitialDeviceSelection,
  resolveInitialDesktopSelection,
  isPlaceInDeviceList,
} = window.platformSelectionHelpers;
const {
  roundedBar,
  mapVisualizerLevel,
  advanceVisualizerEnvelope,
  visualizerHistorySize,
  visualizerBarX,
  visualizerBarHeight,
  computeCanvasBackingSize,
  releaseCanvasBackingStore,
} = window.canvasHelpers;
const {
  getKeyboardShortcutAria,
  getKeyboardShortcutBindings,
  getKeyboardShortcutDisplay,
  resolveKeyboardShortcutAction,
  shouldSuppressKeyboardShortcut,
} = window.keyboardShortcutHelpers;
const {
  buildExportFormatOptions,
} = window.subtitleExportHelpers;
const {
  MIC_PREFLIGHT_STATES,
  isMicPreflightAvailable,
  createMicPreflightController,
  mapRmsToMeterRatio,
  smoothMeterRatio,
} = window.micPreflightHelpers || {};
const {
  DEFAULT_SETTINGS_PREFERENCES,
  normalizeSettingsPreferences,
  buildPortableSettingsSnapshot,
  formatStorageBytes,
  buildStorageBreakdownRows,
  buildRetiredWhisperCacheRows,
} = window.settingsPreferencesHelpers || {};
const {
  applyTextDirections,
  findUnderscoreEmphasisEnd,
  formatCitationSeconds,
  isUntimedSummaryCitation,
  setCitationPillText,
  renderGroundedMarkdown,
} = window.markdownRenderHelpers;
const {
  MAX_QUESTION_CHARS,
  buildAssistantNoticeView,
  buildModelMemoryPillView,
  buildStarterPrompts,
  canSendChatInput,
  describeChatFailure,
  describeModelUnload,
  filterChatThreads,
  formatAssistantAnswerCopyText,
  formatAssistantTurnMeta,
  formatChatScopeLabel,
  listDeletedScopeIds,
  formatScopeMeetingDate,
  formatScopeMeetingDateTooltip,
  groupThreadsByRecency,
  resolveChatSubmitAction,
  resolveNoticeActionScope,
  shouldShowChatProgressBanner,
} = window.chatHelpers;

// UI Elements
const micSelect = document.getElementById('mic-select');
const desktopSelect = document.getElementById('desktop-select');
const languageSelect = document.getElementById('language-select');
const refreshBtn = document.getElementById('refresh-devices');
const recordBtn = document.getElementById('record-btn');
const recordModeToggle = document.getElementById('record-mode-toggle');
const recordModeMenu = document.getElementById('record-mode-menu');
/**
 * Capture mode of the current/most recent start attempt. Drives source-accurate
 * status copy and visualizer tracks. Always an explicit closed value.
 */
let activeCaptureMode = 'mic-and-desktop';
const discardRecordingBtn = document.getElementById('discard-recording-btn');
const micMuteBtn = document.getElementById('mic-mute-btn');
const desktopMuteBtn = document.getElementById('desktop-mute-btn');
const statusIndicator = document.getElementById('status-indicator');
const statusText = document.getElementById('status-text');
const activityListEl = document.getElementById('activity-list');
const resumePendingBtn = document.getElementById('resume-pending-btn');
const meetingList = document.getElementById('meeting-list');
const meetingDetails = document.getElementById('meeting-details');
const refreshHistory = document.getElementById('refresh-history');
const deleteMeeting = document.getElementById('delete-meeting');

// State
let recordingState = 'idle'; // idle, starting, recording, stopping, cancelling, countdown (transcribing no longer blocks capture)
let lastStopProgressMessage = '';
let transcriptionQueueState = { jobs: [], activeMeetingId: null, busyCount: 0, waitingForUser: [], seq: 0 };
/** meetingId → last-seen terminal status; used to reload History only on new transitions. */
let lastSeenTerminalTranscriptionStatuses = new Map();
let countdownValue = 3;
let recordingStartTime = null;
let activeRecordingSessionId = null;
let activeRecordingMutedSources = { mic: false, desktop: false };
let activeDesktopDegraded = false;
const LATE_DESKTOP_FAILURE_WARNING_CODES = new Set([
  'DESKTOP_RECORDING_FAILED',
  'DESKTOP_MONITOR_VANISHED',
  'DESKTOP_SPOOL_FAILED',
  'DESKTOP_AUDIO_FAILED',
  'DESKTOP_AUDIO_RESOURCE_EXHAUSTED',
]);
let transcriptionEnginePreferences = {
  schemaVersion: 1,
  activeEngine: 'parakeet',
  transcriptionLanguage: 'auto',
  whisper: { language: 'en', modelSize: 'small' },
};
let parakeetEngineStatus = null;
let qwenEngineStatus = null;
let qwenEngineSettingsBusy = false;
let qwenEngineOperation = null;
let qwenEngineOperationModelId = '';
let qwenSetupProgress = null;
let qwenSetupOperationId = null;
let qwenSetupCancelRequested = false;
let qwenSetupCancelSent = false;
let qwenSetupOwnedByRenderer = false;
let qwenEngineOperationError = '';
let parakeetCudaMigrationStatus = null;
const cudaMigrationUiState = {
  runnerState: typeof createCudaMigrationRunnerState === 'function'
    ? createCudaMigrationRunnerState()
    : { running: false, cancelRequested: false },
  /** True from the click that starts an upgrade until every status refresh after it has settled. */
  busy: false,
  cardVisible: false,
  parakeetChecked: false,
  activityKey: '',
  shownPlanSignature: '',
  shownPlanChangedAt: 0,
  notice: '',
  activePlan: null,
  lastProgress: null,
  lastOutcome: null,
  ranParakeetStep: false,
  ranSummaryStep: false,
};
/** Audio-only recordings whose Transcribe request from History has not settled yet. */
const audioOnlyTranscriptionsInFlight = new Set();
let parakeetEngineOperation = null;
let parakeetEngineOperationError = '';
let parakeetEngineSettingsBusy = false;
let downloadsIndicatorState = typeof createDownloadsIndicatorState === 'function'
  ? createDownloadsIndicatorState()
  : { entries: {} };
let activeCountdownCancel = null;
let frozenPresenceElapsedText = null;
let recoveryPromptOpen = false;
let currentMeetingId = null;
let historySpeakers = null;
let stopSpeakerPreview = null;
// The recording saved most recently. A summary started for it opens it in History.
let currentRecordingMeeting = null;
let summaryGenerationMeetingId = null;
let homePromptContext = { platform: null, arch: null, hasNvidiaGpu: false, cudaInstalled: false };
let startupCudaCheckPromise = null;
/** The GPU status check and the system CUDA re-check share this: the one that started last is shown. */
const gpuStatusChecks = createNewestCheck();
let newestGpuStatusCheck = null;
let meetings = [];

let audioVisualizer = null;
let isFirstRecording = true; // Track if this is first recording (for longer timeout)
let isInitializing = true; // Track if app is still initializing
let recordingHydrated = false; // Authoritative main capture state loaded; gates Start/Stop
let rendererQuitCommitted = false; // Set on app-quit-progress; rejects new Start/Stop
let meetingSearchQuery = '';
let meetingSearchQueryNormalized = '';
let meetingSearchDebounceTimer = null;
let meetingSearchResults = null;
let meetingSearchState = ''; // '', 'running' or 'failed', of the newest search.
let meetingSearchEpoch = 0;
let activeHistoryTagFilter = null;
let selectedRecordingTag = null;
let activeRecordingTag = null;
let activeOpenTagPopover = null;
const MEETING_SEARCH_DEBOUNCE_MS = 180;
const cleanupFns = [];
let aiAddonStatusRefreshPromise = null;
let aiAddonStatusSnapshot = null;
const aiAddonDownloadState = {
  diarization: { active: false, cancelling: false, terminal: false, error: false, percent: 0, message: '' },
  summary: { active: false, cancelling: false, terminal: false, error: false, percent: 0, message: '' },
};

function registerCleanup(cleanupFn) {
  if (typeof cleanupFn !== 'function') {
    return () => {};
  }

  let isActive = true;

  const wrappedCleanup = () => {
    if (!isActive) {
      return;
    }

    isActive = false;

    const index = cleanupFns.indexOf(wrappedCleanup);
    if (index !== -1) {
      cleanupFns.splice(index, 1);
    }

    cleanupFn();
  };

  cleanupFns.push(wrappedCleanup);
  return wrappedCleanup;
}

function runCleanup() {
  while (cleanupFns.length > 0) {
    const cleanupFn = cleanupFns.pop();
    try {
      cleanupFn();
    } catch (error) {
      console.error('Cleanup failed:', error);
    }
  }
}

// Fills in "Your languages" once, for people who used the app before that setting existed, and turns the engine that
// an earlier version stored into choices of languages. The recordings are read here: when that fails nothing is
// saved, and the next start tries again. Everything is stored in one step, so until then the old settings hold.
async function fillRecordingLanguagesOnce() {
  if (!needsFirstRecordingLanguages(loadSettings()) && hasLanguageChoices(loadSettings())) return;
  try {
    // The builds have different models, so nothing is converted while it is not known which one this is.
    if ((await getCachedDistributionMode()).distributionMode === 'unknown') return;
    const [recordings, systemInfo] = await Promise.all([
      needsFirstRecordingLanguages(loadSettings()) ? window.electronAPI.listMeetings() : [],
      window.electronAPI.getSystemInfo(),
    ]);
    // The settings are read again, because the user may have picked languages meanwhile.
    const settings = getLanguagePreferences();
    const computer = { systemLanguages: systemInfo?.systemLanguages, pageLocale: navigator.language };
    const filled = buildFirstRecordingLanguages({ settings: loadSettings(), recordings, ...computer });
    if (filled && hasLanguageChoices(settings)) {
      saveLanguageChange(fillChosenLanguages(settings, filled, getLanguageContext()), { isByPerson: false });
      return;
    }
    const change = convertEarlierChoices({ ...settings, ...(filled ? { recordingLanguages: filled } : {}) }, {
      ...getLanguageContext(), computerLanguage: getComputerRecordingLanguage(computer),
    });
    if (change || filled) saveLanguageChange(change || { recordingLanguages: filled }, { isByPerson: false });
  } catch (error) {
    console.warn('Could not fill in the recording languages:', error);
  }
}

// Initialize app with first-time setup
async function init() {
  const loadingScreen = document.getElementById('loading-screen');
  const loadingMessage = document.getElementById('loading-message');

  // Helper to update loading message
  const updateLoading = (message) => {
    if (loadingMessage) {
      loadingMessage.textContent = message;
    }
  };

  // Show initializing state
  setRecordingState('initializing');
  statusText.textContent = 'Starting…';

  try {
    if (typeof getCachedDistributionMode === 'function') {
      void getCachedDistributionMode().then((mode) => {
        applySponsorsLinkVisibility(mode);
        applyAboutCredits(mode);
        // The Microsoft Store build has other models for some languages.
        syncTranscriptionLanguageControls();
      });
    }
    startupCudaCheckPromise = checkGPUStatus().catch((error) => {
      console.warn('Startup CUDA/GPU check failed:', error);
    });

    // Start audio warm-up in background immediately
    const warmUpPromise = window.electronAPI.warmUpAudioSystem()
      .catch(err => console.error('Audio warm-up failed:', err));

    // Step 1: Load saved preferences. Parakeet v3 readiness is shown in
    // Settings; its model download never starts without explicit consent.
    updateLoading('Checking system setup…');
    loadTranscriptionPreferences();

    // Hide loading screen immediately to show UI
    if (loadingScreen && !loadingScreen.classList.contains('hidden')) {
      updateLoading('Ready');
      loadingScreen.classList.add('hidden');
      setTimeout(() => loadingScreen.remove(), 300);
    }

    // Step 2: Wait for audio system warm-up (while UI is visible)
    addLog('Setting up audio…');
    statusText.textContent = 'Setting up audio…';
    
    await warmUpPromise;

    // Step 3: Load audio devices
    addLog('Loading audio devices…');
    await loadAudioDevices();

    // Resume an in-progress capture before slower history/AI work so a reload
    // mid-init still exposes Stop & Transcribe.
    isInitializing = false;
    if (recordingState === 'initializing') {
      setRecordingState('idle');
    }
    await ensureRecordingHydration();

    // Step 4: Paint cached headers + Activity queue snapshot first, then run
    // the background folder scan without blocking startup interactivity.
    const queueStatePromise = typeof window.electronAPI.getTranscriptionQueueState === 'function'
      ? window.electronAPI.getTranscriptionQueueState()
        .then((queueState) => { applyTranscriptionQueueState(queueState); })
        .catch((queueError) => {
          console.warn('Could not load transcription queue state:', queueError);
          renderActivityList();
        })
      : Promise.resolve().then(() => { renderActivityList(); });
    await Promise.all([loadMeetingHistory(), queueStatePromise]);
    const backgroundScanDone = loadMeetingHistory({ scan: true }).catch((scanError) => {
      console.warn('Background startup scan failed:', scanError);
    });
    const languagesFilled = backgroundScanDone.then(() => fillRecordingLanguagesOnce());

    if (startupCudaCheckPromise) {
      await startupCudaCheckPromise;
      startupCudaCheckPromise = null;
    } else {
      await refreshHomePrompts();
    }
    await refreshHomeAiAddonPrompt();
    readQwenStatusForPrompts();
    if (typeof openOnboardingWizardAfterDeviceCheck === 'function') {
      void openOnboardingWizardAfterDeviceCheck();
    }
    if (typeof startModelUpdateReview === 'function') void Promise.resolve(languagesFilled).then(startModelUpdateReview);

    if (recordingState === 'idle' && recordingHydrated) {
      addLog('Ready to record');
      refreshIdleStatusPill();
    }
    console.log('App initialized');

  } catch (error) {
    console.error('Initialization error:', error);
    addLog(`Initialization error: ${error.message}`, 'error');
    isInitializing = false;
    if (recordingState === 'initializing') {
      setRecordingState('idle');
    }

    // Hide loading screen on error
    if (loadingScreen) {
      loadingScreen.classList.add('hidden');
      setTimeout(() => loadingScreen.remove(), 300);
    }
  } finally {
    // Never leave a recreated renderer idle while main is still capturing.
    isInitializing = false;
    await ensureRecordingHydration();
  }
}

// Create setup overlay UI (similar to GPU installation)


// Load audio devices
async function loadAudioDevices({ refresh = false } = {}) {
  const request = ++deviceListRequest;
  try {
    addLog('Loading audio devices…');
    const devices = await window.electronAPI.getAudioDevices(refresh ? { refresh: true } : undefined);
    if (request !== deviceListRequest) return;
    const hostFamily = inferRendererHostFamily(navigator.platform);

    // Check if no input devices found (likely permission issue on macOS)
    if (devices.inputs.length === 0) {
      const guidance = getEmptyMicrophoneDeviceGuidance(hostFamily);

      addLog(guidance.logMessage, 'error');
      if (guidance.openSettings && guidance.confirmMessage) {
        const shouldOpenSettings = confirm(guidance.confirmMessage);
        if (shouldOpenSettings) {
          window.electronAPI.openSystemSettings(guidance.openSettings);
        }
      }
    }

    // Restore a persisted choice when present; otherwise initialize from the
    // host default only if that exact device is available in this refresh.
    showDeviceLists(devices, hostFamily);
    addLog(`Found ${devices.inputs.length} microphones and ${devices.loopbacks.length} loopback devices`);
    applySavedSettings();
  } catch (error) {
    console.error('Failed to load devices:', error);
    if (request !== deviceListRequest) return;
    setTranscriptMessage('The audio devices could not be read. Select Refresh devices to try again.', true, stripIpcErrorPrefix(error.message));
  }
}

function setupDeviceRefreshButton() {
  refreshBtn.addEventListener('click', () => {
    if (typeof stopMicPreflight === 'function') {
      void stopMicPreflight();
    }
    refreshBtn.classList.add('spinning');
    setTimeout(() => refreshBtn.classList.remove('spinning'), 600);
    loadAudioDevices({ refresh: true });
  });
}

function setupDeviceSelectListeners() {
  // Save settings when selections change
  micSelect.addEventListener('change', () => {
    syncDeviceSelectTitle(micSelect);
    saveDeviceChoice('mic');
    if (typeof stopMicPreflight === 'function') {
      void stopMicPreflight();
    }
    if (typeof updateMicPreflightControlsVisibility === 'function') {
      updateMicPreflightControlsVisibility();
    }
    if (typeof syncOnboardingAudioDevices === 'function') {
      syncOnboardingAudioDevices();
    }
  });

  desktopSelect.addEventListener('change', () => {
    syncDeviceSelectTitle(desktopSelect);
    saveDeviceChoice('desktop');
  });

  languageSelect.addEventListener('change', () => {
    if (canChangeRunningLanguage()) void changeRunningRecordLanguage(languageSelect.value);
    else pickRecordLanguage(languageSelect.value);
  });
}

// Setup event listeners
function setupEventListeners() {
  if (setupEventListeners._bound) {
    return;
  }
  setupEventListeners._bound = true;

  setupDeviceRefreshButton();
  setupHistoryRefreshButton();
  setupRecordButtonListeners();
  setupQueueResumeButton();
  setupHistoryDetailActions();
  setupTranscriptExportDialog();
  setupSummaryActions();
  setupHistoryDetailTabs();
  setupMeetingTagListeners();
  setupHistoryListControls();
  setupDeviceSelectListeners();
  setupSourceMuteButtons();
  setupRecordingProgressEvents();
  setupQueueEvents();
  setupDiarizationEvents();
  setupSummaryEvents();
  setupCaptureEvents();

  initUpdateUi();
  if (typeof setupMicPreflightControls === 'function') {
    setupMicPreflightControls();
  }
  if (typeof setupRecordingAndExportSettings === 'function') {
    setupRecordingAndExportSettings();
  }
  if (typeof setupStorageAndZipExportSettings === 'function') {
    setupStorageAndZipExportSettings();
  }
  if (typeof setupLanguageSettings === 'function') setupLanguageSettings();
  if (typeof setupOnboardingWizardControls === 'function') {
    setupOnboardingWizardControls();
  }

  // Check if user has recorded before (for timeout settings)
  const settings = loadSettings();
  if (settings.hasRecordedBefore) {
    isFirstRecording = false;
  }
}

// Handle page visibility changes (for debugging backgrounded recording and resyncing hidden progress)
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    console.log('App backgrounded - recording should continue');
  } else {
    console.log('App foregrounded - resuming visualization');
    if (typeof window.electronAPI?.getTranscriptionQueueState === 'function') {
      window.electronAPI.getTranscriptionQueueState()
        .then((queueState) => { applyTranscriptionQueueState(queueState); })
        .catch(() => {});
    }
  }
});

window.addEventListener('beforeunload', runCleanup);

// ============================================================================
// Recorder & Transcriber Log drawer
// ============================================================================

function setupDevConsole() {
  const consoleEl = document.getElementById('dev-console');
  const toggle = document.getElementById('dev-console-toggle');
  if (!consoleEl || !toggle) return;

  const setOpen = (open) => {
    consoleEl.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', String(open));
    try { localStorage.setItem(DEV_CONSOLE_OPEN_KEY, open ? '1' : '0'); } catch (_) {}
    copySettingsToMain();
  };

  let initial = false;
  try { initial = localStorage.getItem(DEV_CONSOLE_OPEN_KEY) === '1'; } catch (_) {}
  setOpen(initial);

  toggle.addEventListener('click', () => {
    setOpen(!consoleEl.classList.contains('open'));
  });
}

setupChatWorkspace();
setupRecordingView();
setupRecordingMenu();
setupRetranscribeButtons();
setupRecordingRows();
setupWorkNotices();
void setupAppearance();

// Start the app. Keep this block last: init() runs synchronously up to its first
// await and reads module state such as onboardingWizardOpen, so every top-level
// let/const above must already be initialized.
init();
setupTabs();
setupKeyboardShortcuts();
setupSettingsAreas();
setupDevConsole();
setupCustomAudioPlayer();
setupTitleEditors();
setupHomeAiAddonCTA();
setupDownloadsIndicator();
setupAudioImport();
// At every start: a profile with settled settings changes nothing by itself.
copySettingsToMain();
