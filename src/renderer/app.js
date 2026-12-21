/**
 * Renderer process - UI logic for AvaNevis (Redesigned)
 */

const COPY_SUCCESS_TIMEOUT_MS = 2000;
const DEFAULT_SUMMARY_PROFILE = 'balanced';
const MAX_PROGRESS_LOG_ENTRIES = 250;
const AI_ADDON_PROGRESS_LOG_INTERVAL_MS = 1000;
const SVG_NS = 'http://www.w3.org/2000/svg';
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
  shouldAbortStartAfterCountdown,
  isRecordingStopInProgressError,
  isRecordingCancelFinalizedError,
  canHydratedRendererStopRecording,
} = window.recordingStateHelpers;
const {
  getIdleStatusPillText,
  getRecordButtonLabel,
  buildResumePendingBannerView,
  countResumablePendingMeetings,
  buildActivityRows,
  getActivityEmptyStateText,
  getActivityChipLabel,
  isCpuTranscriptionJob,
  shouldApplyTranscriptionQueueState,
  buildCompletionToastView,
  buildBackgroundTranscriptionTipView,
  buildSoftQueueDepthWarningView,
  resolveActivityRenameCommit,
} = window.transcriptionActivityHelpers;
const {
  ENGINE_PARAKEET = 'parakeet',
  ENGINE_QWEN3_ASR = 'qwen3-asr',
  QWEN3_ASR_MAX_CONTEXT_CHARS = 1000,
  normalizeActiveEngine,
  normalizeQwenModelId,
  clampQwenContextTerms,
  normalizeTranscriptionEnginePreferences,
  updateTranscriptionEnginePreferences,
  snapshotTranscriptionSelection: snapshotEngineSelection,
  buildOrdinaryRetryOptions,
  buildSetupCancellationOptions,
  buildTranscriptionLanguageOptions,
  isSupportedTranscriptionLanguage,
  getTranscriptionLanguageLabel,
  resolveTranscriptionRetryAvailability,
  buildParakeetSettingsView,
  getParakeetDownloadConsentMessage,
  describeQwen3AsrModel,
  formatActiveTranscriptionEngineLabel,
  getQwen3AsrRemoveConfirmMessage,
  buildQwen3AsrSettingsView,
} = window.transcriptionEngineHelpers;
const {
  getRecoveryPromptView,
  getRecoveryBannerView,
  mergeClaimedPromptIntoState,
  shouldRequeryRecoveryAfterCaptureIdle,
  resolveRecoveryFocusTrapAction,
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
  buildOnboardingStepAnnouncement,
  buildOnboardingStepperView,
  isOnboardingSetupPrimary,
  buildOnboardingCudaStepView,
  buildOnboardingTranscriptionStepView,
  buildOnboardingQwenStepView,
  buildOnboardingSettingsStepView,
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
  hasUnnamedSpeakers,
  normalizeSpeakerName,
  diffSpeakerNames,
  getDefaultHistorySpeakersExpanded,
  summarizeSpeakerChips,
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
  formatTimestamp,
} = window.formatters;
const {
  isAudioOnlyMeeting,
  resolveAudioOnlyTranscriptionState,
  getHistoryRetryButtonView,
  getMeetingTranscriptionStatusMessage,
  getSummarySetupClarityText,
  isMeetingTranscriptionRetryable,
  hasMeetingTranscript,
  getTranscriptActionGate,
  shouldAbortSummaryGenerationAfterPreflight,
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
} = window.aiAddonUiHelpers;
const { clearElement } = window.domHelpers;
const { meetingIdsEqual } = window.meetingHelpers;
const { isGpuRuntimeActionBusyError, formatGpuRuntimeBusyAlertMessage, getUnsupportedGpuSettingsCopy, getLinuxCudaSettingsDescription, getLinuxLegacyCudaRuntimeCopy, getLinuxCudaUninstallConfirmSuffix, shouldShowGpuUninstallButton, buildDirectGpuSettingsGuidance } = window.gpuSettingsHelpers;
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
  formatCitationSeconds,
  isUntimedSummaryCitation,
  renderGroundedMarkdown,
} = window.markdownRenderHelpers;
const {
  buildAssistantNoticeView,
  buildModelMemoryPillView,
  buildStarterPrompts,
  canSendChatInput,
  filterChatThreads,
  formatAssistantAnswerCopyText,
  formatAssistantTurnMeta,
  formatChatScopeLabel,
  formatScopeMeetingDate,
  formatScopeMeetingDateTooltip,
  groupThreadsByRecency,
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
const micVisualizerTrackEl = document.getElementById('mic-visualizer-track');
const desktopVisualizerTrackEl = document.getElementById('desktop-visualizer-track');
const micWaveformCanvas = document.getElementById('mic-waveform');
const desktopWaveformCanvas = document.getElementById('desktop-waveform');
const statusIndicator = document.getElementById('status-indicator');
const statusText = document.getElementById('status-text');
const timer = document.getElementById('timer');
const recordingPresenceEl = document.getElementById('recording-presence');
const recordingPresenceLabel = document.getElementById('recording-presence-label');
const recordingPresenceTime = document.getElementById('recording-presence-time');
const recoveryBannerEl = document.getElementById('recording-recovery-banner');
const recoveryBannerText = document.getElementById('recording-recovery-banner-text');
const recoveryBannerSpinner = document.getElementById('recording-recovery-banner-spinner');
const recoveryBannerPrimary = document.getElementById('recording-recovery-banner-primary');
const recoveryBannerSecondary = document.getElementById('recording-recovery-banner-secondary');
const recoveryModalEl = document.getElementById('recording-recovery-modal');
const recoveryModalTitle = document.getElementById('recording-recovery-title');
const recoveryModalBody = document.getElementById('recording-recovery-body');
const recoveryModalDetail = document.getElementById('recording-recovery-detail');
const recoveryModalCandidateList = document.getElementById('recording-recovery-candidate-list');
const recoveryModalFooter = document.getElementById('recording-recovery-footer');
const recoveryModalNowBtn = document.getElementById('recording-recovery-now-btn');
const recoveryModalLaterBtn = document.getElementById('recording-recovery-later-btn');
const progressLog = document.getElementById('progress-log');
const activityListEl = document.getElementById('activity-list');
const resumePendingBannerEl = document.getElementById('resume-pending-banner');
const resumePendingBannerText = document.getElementById('resume-pending-banner-text');
const resumePendingBtn = document.getElementById('resume-pending-btn');
const meetingList = document.getElementById('meeting-list');
const meetingDetails = document.getElementById('meeting-details');
const refreshHistory = document.getElementById('refresh-history');
const deleteMeeting = document.getElementById('delete-meeting');

// State
let recordingState = 'idle'; // idle, starting, recording, stopping, cancelling, countdown (transcribing no longer blocks capture)
let lastStopProgressMessage = '';
let transcriptionQueueState = { jobs: [], activeMeetingId: null, busyCount: 0, seq: 0 };
/** Last applied queue-state seq; ignore stale init snapshots / out-of-order pushes. */
let lastAppliedTranscriptionQueueSeq = 0;
/** meetingId → last-seen terminal status; used to reload History only on new transitions. */
let lastSeenTerminalTranscriptionStatuses = new Map();
let activityActionBusyMeetingId = null;
/** Activity-row inline rename (Electron does not support window.prompt). */
let activityRenameMeetingId = null;
let activityRenameDraft = '';
let activityRenameOriginal = '';
let countdownValue = 3;
let recordingStartTime = null;
let activeRecordingSessionId = null;
let activeRecordingMutedSources = { mic: false, desktop: false };
let activeDesktopDegraded = false;
const muteToggleInFlight = { mic: false, desktop: false };
const LATE_DESKTOP_FAILURE_WARNING_CODES = new Set([
  'DESKTOP_RECORDING_FAILED',
  'DESKTOP_MONITOR_VANISHED',
  'DESKTOP_SPOOL_FAILED',
  'DESKTOP_AUDIO_FAILED',
  'DESKTOP_AUDIO_RESOURCE_EXHAUSTED',
]);
/** Capture-time engine/language/model. Stop and finalize use this, not live Settings. */
let activeRecordingTranscriptionSelection = null;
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
let qwenEngineOperationErrorModelId = '';
let settingsTranscriptionActiveTab = 'parakeet';
let parakeetCudaMigrationStatus = null;
let cudaMigrationListenersBound = false;
/** Clicks this soon after the preview changed under the pointer do not count as consent. */
const CUDA_MIGRATION_REVIEW_MS = 700;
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
let activeRecordingAudioOnly = false;
/** Audio-only recordings whose Transcribe request from History has not settled yet. */
const audioOnlyTranscriptionsInFlight = new Set();
let parakeetPreRecordModalOpen = false;
let parakeetPreRecordCheckInFlight = false;
let parakeetEngineOperation = null;
let parakeetSetupProgress = null;
let parakeetSetupOperationId = null;
let parakeetSetupCancelRequested = false;
let parakeetSetupCancelSent = false;
let parakeetEngineOperationError = '';
let parakeetEngineSettingsBusy = false;
let transcriptionEngineSettingsListenersBound = false;
let parakeetSetupProgressListenerBound = false;
let downloadsIndicatorBound = false;
let downloadsIndicatorState = typeof createDownloadsIndicatorState === 'function'
  ? createDownloadsIndicatorState()
  : { entries: {} };
let downloadsIndicatorPopoverOpen = false;
const downloadsIndicatorCustomCancelHandlers = new Map();
let activeCountdownCancel = null;
/** Bumped to invalidate an in-flight startRecording() when Discard wins during starting/countdown. */
let startRecordingEpoch = 0;
/** Set when the user confirms Discard during starting/countdown/preflight. */
let discardRequestedForStart = false;
let timerInterval = null;
let recordingPresencePollTimer = null;
let frozenPresenceElapsedText = null;
let recoveryState = {
  status: 'idle',
  candidates: [],
  totals: { count: 0, approxBytes: 0 },
  activeCandidateIndex: null,
  failed: [],
  promptEligible: false,
};
let recoveryQueryPromise = null;
let recoveryQueryNeedsRefresh = false;
let recoveryPromptQueued = false;
let recoveryPromptOpen = false;
let recoveryPromptClaimHeld = false;
let recoveryFocusRestoreEl = null;
let recoveryActionBusy = false;
let currentAudioFile = null;
let currentRecordingDurationSeconds = 0;
let currentMeetingId = null;
let historySpeakers = null;
let stopSpeakerPreview = null;
// Tracks the meeting saved from the most recent recording (post-transcription).
// Powers the in-place rename on the post-recording transcript card and the
// default filename used by the "Save" button.
let currentRecordingMeeting = null;
let currentRecordingTranscriptMarkdown = '';
let meetingDetailRequestEpoch = 0;
let meetingSelectionRequestEpoch = 0;
let summaryGenerationMeetingId = null;
let summaryGenerationCancelling = false;
let historyLanguageCaptionMeeting = null;
let activeHistoryDetailTab = 'transcript';
let homePromptContext = { platform: null, arch: null, hasNvidiaGpu: false, cudaInstalled: false };
const activityJobStartedAt = new Map();
let activityPacingRefreshTimer = null;
let startupCudaCheckPromise = null;
let meetings = [];
let meetingHistoryRequestEpoch = 0;
let inFlightQueueHistoryRefreshPromise = null;
const inFlightMeetingDetailRequests = new Map();
const prefetchedMeetingDetails = new Map();
const meetingDetailGenerationById = new Map();
let globalMeetingDetailGeneration = 0;
let prefetchExpiryTimer = null;
const PREFETCHED_MEETING_TTL_MS = 3000;
const PREFETCHED_MEETING_MAX_ENTRIES = 12;

function getMeetingDetailGeneration(meetingId) {
  const key = String(meetingId || '');
  if (!key) return globalMeetingDetailGeneration;
  return meetingDetailGenerationById.get(key) || globalMeetingDetailGeneration;
}

function bumpMeetingDetailGeneration(meetingId) {
  if (meetingId == null) {
    globalMeetingDetailGeneration += 1;
    meetingDetailGenerationById.clear();
    return globalMeetingDetailGeneration;
  }
  const key = String(meetingId);
  const next = getMeetingDetailGeneration(key) + 1;
  meetingDetailGenerationById.set(key, next);
  return next;
}

function clearPrefetchExpiryTimer() {
  if (prefetchExpiryTimer !== null) {
    clearTimeout(prefetchExpiryTimer);
    prefetchExpiryTimer = null;
  }
}

function prunePrefetchedMeetingDetails(now = Date.now()) {
  for (const [id, entry] of prefetchedMeetingDetails.entries()) {
    if (!entry || (now - entry.fetchedAt) > PREFETCHED_MEETING_TTL_MS) {
      prefetchedMeetingDetails.delete(id);
    }
  }
  while (prefetchedMeetingDetails.size > PREFETCHED_MEETING_MAX_ENTRIES) {
    const oldestKey = prefetchedMeetingDetails.keys().next().value;
    if (oldestKey === undefined) break;
    prefetchedMeetingDetails.delete(oldestKey);
  }
  if (prefetchedMeetingDetails.size === 0) {
    clearPrefetchExpiryTimer();
  }
}

function schedulePrefetchExpirySweep() {
  if (prefetchExpiryTimer !== null || prefetchedMeetingDetails.size === 0) {
    return;
  }
  prefetchExpiryTimer = setTimeout(() => {
    prefetchExpiryTimer = null;
    prunePrefetchedMeetingDetails();
    if (prefetchedMeetingDetails.size > 0) {
      schedulePrefetchExpirySweep();
    }
  }, PREFETCHED_MEETING_TTL_MS);
  if (typeof prefetchExpiryTimer?.unref === 'function') {
    prefetchExpiryTimer.unref();
  }
}

function storePrefetchedMeeting(key, meeting, requestGen) {
  if (!key || !meeting) return;
  if (getMeetingDetailGeneration(key) !== requestGen) return;
  const now = Date.now();
  prunePrefetchedMeetingDetails(now);
  if (prefetchedMeetingDetails.has(key)) {
    prefetchedMeetingDetails.delete(key);
  }
  while (prefetchedMeetingDetails.size >= PREFETCHED_MEETING_MAX_ENTRIES) {
    const oldestKey = prefetchedMeetingDetails.keys().next().value;
    if (oldestKey === undefined) break;
    prefetchedMeetingDetails.delete(oldestKey);
  }
  prefetchedMeetingDetails.set(key, { meeting, fetchedAt: now, gen: requestGen });
  schedulePrefetchExpirySweep();
}

function clearInFlightQueueHistoryRefresh() {
  inFlightQueueHistoryRefreshPromise = null;
}

function invalidateMeetingDetailCache(meetingId) {
  bumpMeetingDetailGeneration(meetingId);
  if (meetingId == null) {
    inFlightMeetingDetailRequests.clear();
    prefetchedMeetingDetails.clear();
    clearPrefetchExpiryTimer();
    return;
  }
  const key = String(meetingId);
  inFlightMeetingDetailRequests.delete(key);
  prefetchedMeetingDetails.delete(key);
  if (prefetchedMeetingDetails.size === 0) {
    clearPrefetchExpiryTimer();
  }
}

function getFreshPrefetchedMeeting(meetingId, { consume = false } = {}) {
  const key = String(meetingId || '');
  if (!key) return null;
  const entry = prefetchedMeetingDetails.get(key);
  if (!entry) return null;
  if (
    (Date.now() - entry.fetchedAt) > PREFETCHED_MEETING_TTL_MS
    || entry.gen !== getMeetingDetailGeneration(key)
  ) {
    prefetchedMeetingDetails.delete(key);
    if (prefetchedMeetingDetails.size === 0) {
      clearPrefetchExpiryTimer();
    }
    return null;
  }
  if (consume) {
    prefetchedMeetingDetails.delete(key);
    if (prefetchedMeetingDetails.size === 0) {
      clearPrefetchExpiryTimer();
    }
  }
  return entry.meeting;
}

function fetchMeetingDetailsCoalesced(meetingId, { consumePrefetch = false, storePrefetch = false } = {}) {
  const key = String(meetingId || '');
  if (!key) return Promise.resolve(null);
  if (consumePrefetch) {
    const cached = getFreshPrefetchedMeeting(key, { consume: true });
    if (cached) {
      return Promise.resolve(cached);
    }
  }
  const requestGen = getMeetingDetailGeneration(key);
  const existing = inFlightMeetingDetailRequests.get(key);
  if (existing && existing.gen === requestGen) {
    return consumePrefetch
      ? existing.promise.then((meeting) => {
        prefetchedMeetingDetails.delete(key);
        return meeting;
      })
      : existing.promise;
  }
  const entry = { gen: requestGen, promise: null };
  const request = Promise.resolve(window.electronAPI.getMeeting(key)).then((meeting) => {
    if (
      storePrefetch
      && meeting
      && inFlightMeetingDetailRequests.get(key) === entry
      && getMeetingDetailGeneration(key) === requestGen
    ) {
      storePrefetchedMeeting(key, meeting, requestGen);
    }
    return meeting;
  });
  entry.promise = request;
  inFlightMeetingDetailRequests.set(key, entry);
  const cleanup = () => {
    if (inFlightMeetingDetailRequests.get(key) === entry) {
      inFlightMeetingDetailRequests.delete(key);
    }
  };
  // Use .then(cleanup, cleanup) instead of .finally(cleanup) to avoid spawning
  // an unhandled rejected derived promise on IPC failure (L1).
  request.then(cleanup, cleanup);
  return request;
}

function prefetchReadyMeetingDetails(meetingId) {
  const key = String(meetingId || '');
  if (!key || !window.electronAPI || typeof window.electronAPI.getMeeting !== 'function') {
    return;
  }
  invalidateMeetingDetailCache(key);
  // Keep prefetched details strictly separate from the authoritative `meetings`
  // list so a stale prefetch continuation can never resurrect a deleted
  // recording or overwrite a newer rename/tag/speaker edit (M4).
  void fetchMeetingDetailsCoalesced(key, { storePrefetch: true }).catch((error) => {
    console.warn(`Prefetch for completed recording ${key} failed:`, error);
  });
}
let audioVisualizer = null;
let isFirstRecording = true; // Track if this is first recording (for longer timeout)
let isInitializing = true; // Track if app is still initializing
let recordingHydrated = false; // Authoritative main capture state loaded; gates Start/Stop
let recordingHydrationFailed = false; // Prior capture probe failed; next success logs recovery
let hydratedCaptureState = false; // ensureRecordingHydration ran to completion; false allows retry
let rendererQuitCommitted = false; // Set on app-quit-progress; rejects new Start/Stop
const checkedMeetingIds = new Set();
let meetingSearchQuery = '';
let meetingSearchQueryNormalized = '';
let meetingSearchDebounceTimer = null;
let meetingSearchResults = null;
let meetingSearchEpoch = 0;
let activeHistoryTagFilter = null;
let selectedRecordingTag = null;
let activeRecordingTag = null;
let activeOpenTagPopover = null;
const meetingTagMutationVersions = new Map();
let pendingAudioSeekCleanup = null;
let activeCitationHighlightTimer = null;
const MEETING_SEARCH_DEBOUNCE_MS = 180;
const cleanupFns = [];
let aiAddonStatusRefreshPromise = null;
let aiAddonStatusSnapshot = null;
const aiAddonDownloadState = {
  diarization: { active: false, cancelling: false, terminal: false, error: false, percent: 0, message: '' },
  summary: { active: false, cancelling: false, terminal: false, error: false, percent: 0, message: '' },
};
const aiAddonProgressLogState = {
  diarization: { lastKey: '', lastPercent: -1, lastAt: 0 },
  summary: { lastKey: '', lastPercent: -1, lastAt: 0 },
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

function setPlaceholder(container, message, className = 'placeholder') {
  const node = document.createElement('p');
  node.className = className;
  node.textContent = message;
  container.replaceChildren(node);
}

function showSummaryMessage(message, isError = false) {
  updateSummaryTagMismatchBanner(null);
  const summaryEl = document.getElementById('meeting-summary');
  if (!summaryEl) {
    return;
  }

  summaryEl.classList.add('is-empty');
  delete summaryEl.dataset.markdown;
  setPlaceholder(summaryEl, message, isError ? 'placeholder error' : 'placeholder');
  updateSummaryActionState();
}

function findMeetingById(meetingId) {
  if (meetingId == null) {
    return null;
  }
  const targetId = String(meetingId);
  return meetings.find((meeting) => String(meeting.id) === targetId) || null;
}

function findMeetingIndexById(meetingId) {
  if (meetingId == null) {
    return -1;
  }
  const targetId = String(meetingId);
  return meetings.findIndex((meeting) => String(meeting.id) === targetId);
}

async function restoreCurrentHistorySummary(meetingId, message, { isError = false, showTab = true } = {}) {
  if (!meetingId || !meetingIdsEqual(currentMeetingId, meetingId)) {
    return;
  }

  let fullMeeting;
  try {
    fullMeeting = await window.electronAPI.getMeeting(meetingId);
  } catch (error) {
    console.warn(`Could not restore saved summary: ${error.message}`);
  }

  if (!meetingIdsEqual(currentMeetingId, meetingId)) return;
  if (fullMeeting?.summary) {
    renderSummaryMarkdown(fullMeeting.summary, { stale: fullMeeting.summaryStale });
    // The saved summary stays on screen, so say why a new one was not made.
    if (isError) showAppToast(message, 'error', 8000);
  } else {
    showSummaryMessage(message, isError);
  }
  updateSummaryTagMismatchBanner(fullMeeting);
  if (showTab) activateHistoryDetailTab('summary');
}

// Generate summary never opens Settings by itself. When no model is ready it
// leaves the user on the recording with a button that does.
function offerSummarySetupInSettings(meetingId, message, { showButton = true, buttonLabel = 'Open AI Add-ons in Settings', detailsLine = '' } = {}) {
  const summaryEl = document.getElementById('meeting-summary');
  if (!summaryEl || !meetingIdsEqual(currentMeetingId, meetingId)) {
    return;
  }
  const hasSavedSummary = !summaryEl.classList.contains('is-empty');
  if (!hasSavedSummary && !showButton && !detailsLine) {
    return;
  }
  const notice = document.createElement('div');
  notice.className = 'summary-setup-notice';
  if (hasSavedSummary) {
    const text = document.createElement('p');
    text.textContent = message;
    notice.appendChild(text);
  }
  if (detailsLine) {
    const details = document.createElement('p');
    details.className = 'summary-failure-details';
    details.textContent = `Details: ${detailsLine}`;
    notice.appendChild(details);
  }
  if (showButton) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-small btn-secondary';
    button.textContent = buttonLabel;
    button.addEventListener('click', openSettingsAtAiAddons);
    notice.appendChild(button);
  }
  if (hasSavedSummary) summaryEl.prepend(notice);
  else summaryEl.appendChild(notice);
}

function renderSummaryMarkdown(markdown, options = {}) {
  const summaryEl = document.getElementById('meeting-summary');
  if (!summaryEl) {
    return;
  }

  summaryEl.classList.remove('is-empty');
  if (markdown && markdown.trim()) {
    summaryEl.dataset.markdown = markdown;
    renderMarkdownInto(summaryEl, markdown, { aiLinkPolicy: true });
    if (options.stale) {
      const warning = document.createElement('p');
      warning.className = 'summary-stale-warning';
      warning.textContent = 'This summary may be stale because the transcript changed after it was generated. Regenerate it for the latest transcript.';
      summaryEl.prepend(warning);
    }
    updateSummaryActionState();
    return;
  }

  delete summaryEl.dataset.markdown;
  showSummaryMessage('No summary generated yet');
}

function updateSummaryActionState() {
  const summaryEl = document.getElementById('meeting-summary');
  const hasSummary = Boolean(summaryEl && summaryEl.dataset.markdown && summaryEl.dataset.markdown.trim());

  ['copy-summary-btn', 'save-summary-btn'].forEach((id) => {
    const button = document.getElementById(id);
    if (button) {
      button.disabled = !hasSummary;
    }
  });
}

let lastDefaultInputId = null;

function normalizeDefaultInputId(rawId) {
  if (rawId === null || rawId === undefined || rawId === '' || rawId === -1 || rawId === '-1') {
    return null;
  }
  return String(rawId);
}

function populateSelect(select, placeholder, devices, { defaultId = null } = {}) {
  clearElement(select);

  const defaultOption = document.createElement('option');
  defaultOption.value = '';
  defaultOption.textContent = placeholder;
  select.appendChild(defaultOption);

  const normalizedDefault = normalizeDefaultInputId(defaultId);
  const baseLabels = devices.map((device) => (
    device.sample_rate
      ? `${device.name} (${device.sample_rate} Hz)`
      : device.name
  ));
  const labelCounts = new Map();
  baseLabels.forEach((label) => {
    labelCounts.set(label, (labelCounts.get(label) || 0) + 1);
  });

  devices.forEach((device, index) => {
    const option = document.createElement('option');
    option.value = device.id;
    const baseLabel = baseLabels[index];
    const isDefault = normalizedDefault !== null && String(device.id) === normalizedDefault;
    let displayLabel = baseLabel;
    if ((labelCounts.get(baseLabel) || 0) > 1) {
      const qualifiers = [];
      if (device.host_api) {
        qualifiers.push(String(device.host_api));
      }
      if (isDefault) {
        qualifiers.push('Default');
      }
      if (qualifiers.length > 0) {
        displayLabel = `${baseLabel} [${qualifiers.join(', ')}]`;
      }
    }
    // Synthetic entries (the Linux "None (microphone only)" desktop option)
    // carry no sample rate and must not render "(48000 Hz)".
    option.textContent = displayLabel;
    if (option.dataset) {
      option.dataset.deviceName = String(device.name || '');
      option.dataset.isDefault = String(isDefault);
    }
    select.appendChild(option);
  });
}

function createSvgElement(tag, attributes = {}) {
  const element = document.createElementNS(SVG_NS, tag);

  Object.entries(attributes).forEach(([name, value]) => {
    element.setAttribute(name, value);
  });

  return element;
}

function createDeleteIcon() {
  const svg = createSvgElement('svg', {
    width: '14',
    height: '14',
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  });

  svg.appendChild(createSvgElement('polyline', { points: '3 6 5 6 21 6' }));
  svg.appendChild(createSvgElement('path', {
    d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
  }));

  return svg;
}

function createDeleteButton() {
  const button = document.createElement('button');
  button.className = 'delete-btn-list';
  button.title = 'Delete';
  button.setAttribute('aria-label', 'Delete recording');

  button.appendChild(createDeleteIcon());

  return button;
}

function createMeetingCheckbox(meetingId) {
  const box = document.createElement('div');
  box.className = 'meeting-checkbox';
  box.setAttribute('role', 'checkbox');
  box.setAttribute('aria-checked', 'false');
  box.setAttribute('tabindex', '0');
  box.title = 'Select recording';
  box.dataset.id = meetingId;

  const svg = createSvgElement('svg', {
    width: '11',
    height: '11',
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '3.2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  });
  svg.appendChild(createSvgElement('polyline', { points: '5 12 10 17 19 7' }));
  box.appendChild(svg);

  return box;
}

// ============================================================================
// Lightweight, safe markdown renderer for transcript .md files.
// Supports: # / ## / ### headings, ---/=== horizontal rules, blockquotes,
// - / * / 1. lists, **bold**, *italic*, _italic_, `code`, [text](url),
// and paragraphs separated by blank lines. Does NOT support raw HTML.
// All output goes through textContent so injection is impossible.
// ============================================================================
function renderMarkdownInto(container, markdown, options = {}) {
  clearElement(container);
  if (!markdown || typeof markdown !== 'string') return;

  const aiLinkPolicy = options.aiLinkPolicy === true;
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  // Inline parser: returns an array of DOM nodes for a line of text.
  function renderInline(text) {
    const nodes = [];
    const len = text.length;
    let buf = '';
    const flushText = () => {
      if (buf) {
        nodes.push(document.createTextNode(buf));
        buf = '';
      }
    };

    let j = 0;
    while (j < len) {
      const ch = text[j];

      // Inline code: `...`
      if (ch === '`') {
        const end = text.indexOf('`', j + 1);
        if (end > j) {
          flushText();
          const code = document.createElement('code');
          code.textContent = text.slice(j + 1, end);
          nodes.push(code);
          j = end + 1;
          continue;
        }
      }

      // Bold: **...**
      if (ch === '*' && text[j + 1] === '*') {
        const end = text.indexOf('**', j + 2);
        if (end > j + 1) {
          flushText();
          const strong = document.createElement('strong');
          strong.append(...renderInline(text.slice(j + 2, end)));
          nodes.push(strong);
          j = end + 2;
          continue;
        }
      }

      // Italic: *...* or _..._  (must not consume bold)
      if ((ch === '*' || ch === '_') && text[j + 1] !== ch) {
        const end = text.indexOf(ch, j + 1);
        if (end > j) {
          flushText();
          const em = document.createElement('em');
          em.append(...renderInline(text.slice(j + 1, end)));
          nodes.push(em);
          j = end + 1;
          continue;
        }
      }

      // Link: [text](url)
      if (ch === '[') {
        const closeBracket = text.indexOf(']', j + 1);
        if (closeBracket > j && text[closeBracket + 1] === '(') {
          const closeParen = text.indexOf(')', closeBracket + 2);
          if (closeParen > closeBracket) {
            const linkText = text.slice(j + 1, closeBracket);
            const url = text.slice(closeBracket + 2, closeParen).trim();
            const linkAllowed = aiLinkPolicy
              ? /^(https:|mailto:)/i.test(url)
              : (/^(https?:|mailto:|#)/i.test(url) || url.startsWith('/') || url.startsWith('.'));
            if (linkAllowed) {
              flushText();
              const a = document.createElement('a');
              a.href = url;
              a.target = '_blank';
              a.rel = 'noopener noreferrer';
              a.append(...renderInline(linkText));
              nodes.push(a);
              j = closeParen + 1;
              continue;
            }
          }
        }
      }

      buf += ch;
      j++;
    }
    flushText();
    return nodes;
  }

  function isHr(line) {
    const t = line.trim();
    return t === '---' || t === '***' || t === '___';
  }

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // Blank line
    if (trimmed === '') { i++; continue; }

    // Headings
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (headingMatch) {
      const level = Math.min(6, headingMatch[1].length);
      const h = document.createElement('h' + level);
      h.append(...renderInline(headingMatch[2]));
      container.appendChild(h);
      i++;
      continue;
    }

    // Horizontal rule
    if (isHr(line)) {
      container.appendChild(document.createElement('hr'));
      i++;
      continue;
    }

    // Blockquote (collapse consecutive lines)
    if (/^>\s?/.test(trimmed)) {
      const bq = document.createElement('blockquote');
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        buf.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      const p = document.createElement('p');
      p.append(...renderInline(buf.join(' ')));
      bq.appendChild(p);
      container.appendChild(bq);
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const ul = document.createElement('ul');
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        const li = document.createElement('li');
        li.append(...renderInline(lines[i].trim().replace(/^[-*+]\s+/, '')));
        ul.appendChild(li);
        i++;
      }
      container.appendChild(ul);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const ol = document.createElement('ol');
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const li = document.createElement('li');
        li.append(...renderInline(lines[i].trim().replace(/^\d+\.\s+/, '')));
        ol.appendChild(li);
        i++;
      }
      container.appendChild(ol);
      continue;
    }

    // Paragraph: collapse consecutive non-blank lines, preserving "  \n" hard breaks
    const buf = [];
    while (i < lines.length) {
      const cur = lines[i];
      const curTrim = cur.trim();
      if (curTrim === '' || isHr(cur) || /^(#{1,6})\s+/.test(curTrim) ||
          /^[-*+]\s+/.test(curTrim) || /^\d+\.\s+/.test(curTrim) ||
          /^>\s?/.test(curTrim)) break;
      // Two trailing spaces = hard break
      const hardBreak = /  $/.test(cur);
      buf.push({ text: curTrim, hardBreak });
      i++;
    }
    if (buf.length) {
      const p = document.createElement('p');
      buf.forEach((item, idx) => {
        p.append(...renderInline(item.text));
        if (item.hardBreak && idx < buf.length - 1) {
          p.appendChild(document.createElement('br'));
        } else if (idx < buf.length - 1) {
          p.appendChild(document.createTextNode(' '));
        }
      });
      container.appendChild(p);
    }
  }
}

function createMeetingListItem(meeting) {
  const item = document.createElement('div');
  item.className = 'meeting-item';
  item.dataset.id = meeting.id;

  const checkbox = createMeetingCheckbox(meeting.id);
  checkbox.setAttribute('aria-label', `Select ${meeting.title}`);

  const body = document.createElement('div');
  body.className = 'meeting-item-body';

  const info = document.createElement('button');
  info.type = 'button';
  info.className = 'meeting-info';
  info.setAttribute('aria-label', meeting.title);
  info.addEventListener('click', () => selectMeeting(meeting.id, { reveal: true }));

  const title = document.createElement('div');
  title.className = 'meeting-item-title';
  title.textContent = meeting.title;

  const metaRow = document.createElement('div');
  metaRow.className = 'meeting-meta-row';

  const date = document.createElement('span');
  date.className = 'meeting-item-date';
  date.textContent = formatRelativeDate(meeting.date);
  date.title = formatDate(meeting.date);

  const duration = document.createElement('span');
  duration.className = 'meeting-item-duration';
  duration.textContent = meeting.duration;

  const tagMeta = getTagMeta(meeting && meeting.tag);
  const tagPill = tagMeta ? document.createElement('span') : null;
  if (tagPill) {
    tagPill.className = 'meeting-item-tag-pill';
    tagPill.dataset.tag = tagMeta.slug;
    const dot = document.createElement('span');
    dot.className = 'recording-tag-dot';
    dot.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.textContent = tagMeta.shortLabel;
    tagPill.append(dot, label);
  }

  if (meeting && meeting.transcriptionStatus && meeting.transcriptionStatus !== 'completed') {
    const statusTag = document.createElement('span');
    const audioOnly = typeof isAudioOnlyMeeting === 'function' && isAudioOnlyMeeting(meeting);
    statusTag.className = audioOnly
      ? 'meeting-item-duration meeting-item-audio-only-badge'
      : 'meeting-item-duration';
    const languageUnavailable = (meeting.transcriptionStatus === 'failed' || meeting.transcriptionStatus === 'pending')
      && !resolveTranscriptionRetryAvailability(meeting).available;
    statusTag.textContent = audioOnly
      ? 'Audio only'
      : (languageUnavailable
        ? 'Language not supported'
        : (meeting.transcriptionStatus === 'failed' ? 'Transcription failed' : 'Awaiting transcription'));
    metaRow.append(date, duration, statusTag);
    if (tagPill) metaRow.appendChild(tagPill);
  } else {
    metaRow.append(date, duration);
    if (tagPill) metaRow.appendChild(tagPill);
  }
  info.append(title, metaRow);
  body.appendChild(info);

  const bestPassage = meeting && meeting.searchMeta && meeting.searchMeta.bestPassage;
  if (bestPassage) {
    const snippetRow = document.createElement('div');
    snippetRow.className = 'meeting-item-snippet-row';

    const snippetEl = document.createElement('div');
    snippetEl.className = 'meeting-item-snippet';
    const parts = buildHighlightSegmentsFromParts(bestPassage.snippetParts);
    if (parts.length > 0) {
      for (const part of parts) {
        if (part.match) {
          const mark = document.createElement('mark');
          mark.textContent = part.text;
          snippetEl.appendChild(mark);
        } else {
          snippetEl.appendChild(document.createTextNode(part.text));
        }
      }
    } else if (bestPassage.excerpt || bestPassage.text) {
      snippetEl.textContent = bestPassage.excerpt || bestPassage.text;
    }

    if (snippetEl.childNodes.length > 0) {
      snippetRow.appendChild(snippetEl);
    }

    const jumpTimeLabel = formatJumpTimestamp(bestPassage.startSec);
    if (jumpTimeLabel) {
      const jumpBtn = document.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.className = 'meeting-item-jump-pill';
      jumpBtn.textContent = jumpTimeLabel;
      jumpBtn.title = `Jump to ${jumpTimeLabel} in transcript`;
      jumpBtn.setAttribute('aria-label', `Jump to ${jumpTimeLabel} in ${meeting.title}`);
      jumpBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void openMeetingAtTimestamp(meeting.id, bestPassage.startSec);
      });
      snippetRow.appendChild(jumpBtn);
    }

    if (snippetRow.childNodes.length > 0) {
      body.appendChild(snippetRow);
    }
  }

  const deleteBtn = createDeleteButton();

  item.append(checkbox, body, deleteBtn);

  checkbox.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleMeetingChecked(meeting.id);
  });

  checkbox.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      toggleMeetingChecked(meeting.id);
    }
  });

  deleteBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    deleteMeetingHandler(meeting.id);
  });

  return item;
}

function setTranscriptMessage(message, isError = false) {
  // Home Activity replaced the inline transcript panel; keep messages in the log.
  addLog(message, isError ? 'error' : 'info');
}

function refreshIdleStatusPill() {
  if (recordingState !== 'idle') {
    return;
  }
  statusIndicator.classList.remove('recording');
  statusText.textContent = getIdleStatusPillText(transcriptionQueueState);
}

function updateResumePendingBanner() {
  if (!resumePendingBannerEl || !resumePendingBtn) {
    return;
  }
  const count = countResumablePendingMeetings(meetings, transcriptionQueueState);
  const view = buildResumePendingBannerView(count);
  resumePendingBannerEl.style.display = view.visible ? 'flex' : 'none';
  if (resumePendingBannerText) {
    resumePendingBannerText.textContent = view.label;
  }
  resumePendingBtn.textContent = view.buttonLabel || 'Resume pending transcriptions';
  resumePendingBtn.disabled = !view.visible || recordingState === 'recording'
    || recordingState === 'starting' || recordingState === 'stopping'
    || recordingState === 'cancelling';
}

function renderActivityList() {
  if (!activityListEl) {
    return;
  }
  const rows = buildActivityRows({
    queueState: transcriptionQueueState,
    meetings,
    nowMs: Date.now(),
    jobStartedAtMap: typeof activityJobStartedAt !== 'undefined' ? activityJobStartedAt : null,
    hostContext: typeof homePromptContext !== 'undefined' ? homePromptContext : null,
  });
  const activeBeforeRender = typeof document !== 'undefined' ? document.activeElement : null;
  const focusedRow = activeBeforeRender?.closest?.('.activity-row');
  const focusedRowId = focusedRow?.dataset.meetingId;
  const focusedAction = activeBeforeRender?.tagName === 'BUTTON' ? activeBeforeRender.textContent : null;
  const restoreActivityRenameFocus = shouldRestoreInlineEditorFocus({
    editorOpen: Boolean(activityRenameMeetingId),
    activeElement: activeBeforeRender,
    isEditorControl: Boolean(
      activeBeforeRender
      && activeBeforeRender.classList
      && activeBeforeRender.classList.contains('activity-rename-input')
    ),
    doc: typeof document !== 'undefined' ? document : null,
  });

  const openActivityMeetingId = activeOpenTagPopover?.activityMeetingId;
  if (openActivityMeetingId != null) closeActiveTagPopover();
  clearElement(activityListEl);
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'placeholder';
    empty.id = 'activity-empty';
    empty.textContent = getActivityEmptyStateText();
    activityListEl.appendChild(empty);
    const importLink = document.createElement('button');
    importLink.type = 'button';
    importLink.className = 'btn btn-small';
    importLink.textContent = 'Import audio';
    importLink.title = 'Import audio… (MP3, WAV, Opus)';
    importLink.addEventListener('click', () => {
      if (typeof triggerAudioImportFromUi === 'function') {
        triggerAudioImportFromUi(importLink, { openHistory: true });
      } else {
        activateTab('history');
        document.getElementById('import-audio-button')?.click();
      }
    });
    activityListEl.appendChild(importLink);
    updateResumePendingBanner();
    refreshIdleStatusPill();
    updateSoftQueueDepthWarning();
    updateBackgroundTranscriptionTip();
    restoreInlineTitleEditorFocus();
    return;
  }

  rows.forEach((row) => {
    const item = document.createElement('div');
    item.className = 'activity-row';
    item.setAttribute('role', 'listitem');
    item.dataset.meetingId = row.meetingId;
    if (row.status === 'active') item.classList.add('is-active');
    if (row.status === 'failed' || row.status === 'cancelled') item.classList.add('is-failed');
    if (row.status === 'ready') item.classList.add('is-ready');

    const main = document.createElement('div');
    main.className = 'activity-row-main';
    const busy = activityActionBusyMeetingId === row.meetingId;
    const isRenaming = activityRenameMeetingId === row.meetingId;

    if (isRenaming) {
      const form = document.createElement('form');
      form.className = 'activity-rename-form';
      form.addEventListener('click', (event) => event.stopPropagation());
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        event.stopPropagation();
        void commitActivityRename(row.meetingId);
      });
      form.addEventListener('focusout', (event) => {
        if (event.relatedTarget && form.contains(event.relatedTarget)) {
          return;
        }
        void commitActivityRename(row.meetingId);
      });

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'activity-rename-input';
      input.value = activityRenameDraft;
      input.maxLength = 120;
      input.setAttribute('aria-label', 'Recording title');
      input.disabled = busy;
      input.addEventListener('input', () => {
        activityRenameDraft = input.value;
      });
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          cancelActivityRename();
        }
      });

      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'btn btn-small btn-primary';
      saveBtn.textContent = busy ? 'Saving…' : 'Save';
      saveBtn.disabled = busy;

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-small';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.disabled = busy;
      cancelBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        cancelActivityRename();
      });

      form.appendChild(input);
      form.appendChild(saveBtn);
      form.appendChild(cancelBtn);
      main.appendChild(form);
    } else {
      const title = document.createElement('div');
      title.className = 'activity-row-title';
      title.tabIndex = -1;
      title.textContent = row.title;
      main.appendChild(title);
    }

    const meta = document.createElement('div');
    meta.className = 'activity-row-meta';
    const chip = document.createElement('span');
    chip.className = row.status === 'audio_only'
      ? 'meeting-item-audio-only-badge'
      : `activity-chip ${row.status === 'active' ? (row.phase || 'transcribing') : row.status}`;
    chip.textContent = row.chip;
    meta.appendChild(chip);
    if (row.durationLabel) {
      const duration = document.createElement('span');
      duration.className = 'activity-row-duration';
      duration.textContent = row.durationLabel;
      meta.appendChild(duration);
    }
    const rowMeeting = findMeetingById(row.meetingId);
    if (rowMeeting) {
      const rowTagAnchor = document.createElement('div');
      rowTagAnchor.className = 'activity-row-tag-anchor';
      const rowTagBtn = document.createElement('button');
      rowTagBtn.type = 'button';
      rowTagBtn.className = 'recording-tag-pill activity-tag-btn';
      const rowTagDot = document.createElement('span');
      rowTagDot.className = 'recording-tag-dot';
      rowTagDot.setAttribute('aria-hidden', 'true');
      const rowTagLabel = document.createElement('span');
      const rowTagCaret = document.createElement('span');
      rowTagCaret.className = 'recording-tag-caret';
      rowTagCaret.setAttribute('aria-hidden', 'true');
      rowTagCaret.textContent = '▾';
      rowTagBtn.append(rowTagDot, rowTagLabel, rowTagCaret);
      rowTagBtn.setAttribute('aria-haspopup', 'listbox');
      rowTagBtn.setAttribute('aria-expanded', 'false');
      applyTagPillView(rowTagBtn, rowTagLabel, rowMeeting.tag, { untaggedLabel: 'Tag' });

      const rowTagPopover = document.createElement('div');
      rowTagPopover.className = 'recording-tag-popover';
      rowTagPopover.setAttribute('role', 'listbox');
      rowTagPopover.setAttribute('aria-label', `Tag for ${row.title}`);
      rowTagPopover.hidden = true;

      rowTagBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        toggleTagPickerPopover({
          triggerBtn: rowTagBtn,
          popoverEl: rowTagPopover,
          activityMeetingId: row.meetingId,
          currentTag: normalizeTag(findMeetingById(row.meetingId)?.tag),
          onSelect: async (nextTag) => {
            await commitMeetingTagChange(row.meetingId, nextTag);
          },
        });
      });

      rowTagAnchor.append(rowTagBtn, rowTagPopover);
      if (openActivityMeetingId != null && meetingIdsEqual(openActivityMeetingId, row.meetingId)) {
        toggleTagPickerPopover({
          triggerBtn: rowTagBtn, popoverEl: rowTagPopover, activityMeetingId: row.meetingId,
          currentTag: normalizeTag(rowMeeting.tag),
          onSelect: (nextTag) => commitMeetingTagChange(row.meetingId, nextTag),
        });
      }
      meta.appendChild(rowTagAnchor);
    }
    main.appendChild(meta);
    if (row.pacingDetail) {
      const pacing = document.createElement('p');
      pacing.className = 'activity-row-pacing';
      pacing.setAttribute('role', 'status');
      pacing.textContent = row.pacingDetail;
      main.appendChild(pacing);
    }
    item.appendChild(main);

    const actions = document.createElement('div');
    actions.className = 'activity-row-actions';

    if (row.actions.includes('rename') && !isRenaming) {
      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'btn btn-small';
      renameBtn.textContent = 'Rename';
      renameBtn.disabled = busy;
      renameBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        beginActivityRename(row.meetingId, row.title);
      });
      actions.appendChild(renameBtn);
    }
    if (row.actions.includes('delete')) {
      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'btn btn-small';
      deleteBtn.textContent = busy ? 'Deleting…' : 'Delete';
      deleteBtn.disabled = busy || isRenaming;
      deleteBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        void deleteActivityMeeting(row.meetingId, row.title);
      });
      actions.appendChild(deleteBtn);
    }
    if (row.actions.includes('cancel')) {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-small';
      cancelBtn.textContent = busy ? 'Cancelling…' : 'Cancel';
      cancelBtn.disabled = busy || isRenaming;
      cancelBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        void cancelActivityTranscription(row.meetingId);
      });
      actions.appendChild(cancelBtn);
    }
    if (row.actions.includes('retry')) {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-small btn-primary';
      retryBtn.textContent = busy ? 'Retrying…' : 'Retry';
      retryBtn.disabled = busy || isRenaming;
      retryBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        void retryActivityTranscription(row.meetingId);
      });
      actions.appendChild(retryBtn);
    }
    if (row.actions.includes('open')) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn btn-small';
      openBtn.textContent = 'Open in History';
      openBtn.disabled = isRenaming;
      openBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        openMeetingInHistory(row.meetingId);
      });
      actions.appendChild(openBtn);
    }
    if (row.status === 'ready' && !isRenaming
        && (rowMeeting?.ai?.diarization?.speakerCount > 0
          || transcriptionQueueState.jobs.some((job) => String(job.meetingId) === String(row.meetingId) && job.speakerCount > 0))) {
      const nameButton = document.createElement('button');
      nameButton.type = 'button';
      nameButton.className = 'btn btn-small';
      nameButton.textContent = 'Name speakers';
      nameButton.addEventListener('click', (event) => {
        event.stopPropagation();
        void openHistorySpeakerNames(row.meetingId);
      });
      actions.appendChild(nameButton);
    }
    item.appendChild(actions);

    if (row.actions.includes('open') && !row.actions.includes('cancel') && !isRenaming) {
      item.style.cursor = 'pointer';
      item.addEventListener('click', () => openMeetingInHistory(row.meetingId));
    }

    activityListEl.appendChild(item);
  });

  updateResumePendingBanner();
  refreshIdleStatusPill();
  updateSoftQueueDepthWarning();
  updateBackgroundTranscriptionTip();
  if (restoreActivityRenameFocus) {
    focusActivityRenameInput({ select: false });
  } else if (focusedRowId) {
    const row = activityListEl.querySelector(`.activity-row[data-meeting-id="${CSS.escape(focusedRowId)}"]`);
    const action = focusedAction && [...(row?.querySelectorAll('button') || [])]
      .find((button) => button.textContent === focusedAction && !button.disabled);
    (action || row?.querySelector('.activity-row-title'))?.focus({ preventScroll: true });
  }
  restoreInlineTitleEditorFocus();
}

function applyMeetingTitleLocally(updated) {
  if (!updated || !updated.id) {
    return;
  }
  if (typeof invalidateMeetingDetailCache === 'function') {
    invalidateMeetingDetailCache(updated.id);
  }
  if (typeof clearInFlightQueueHistoryRefresh === 'function') {
    clearInFlightQueueHistoryRefresh();
  }
  const idx = findMeetingIndexById(updated.id);
  if (idx !== -1) {
    meetings[idx] = { ...meetings[idx], title: updated.title };
  }
  if (currentRecordingMeeting && meetingIdsEqual(currentRecordingMeeting.id, updated.id)) {
    currentRecordingMeeting = { ...currentRecordingMeeting, title: updated.title };
  }
  const queueJobs = Array.isArray(transcriptionQueueState.jobs) ? transcriptionQueueState.jobs : [];
  transcriptionQueueState = {
    ...transcriptionQueueState,
    jobs: queueJobs.map((job) => (
      String(job.meetingId) === String(updated.id)
        ? { ...job, title: updated.title }
        : job
    )),
  };
  renderMeetingList();
  renderActivityList();
}

function beginActivityRename(meetingId, currentTitle = '') {
  const id = String(meetingId || '').trim();
  if (!id || activityActionBusyMeetingId) {
    return;
  }
  const meeting = findMeetingById(id);
  activityRenameMeetingId = id;
  activityRenameDraft = (meeting && meeting.title) || currentTitle || '';
  activityRenameOriginal = activityRenameDraft;
  renderActivityList();
  requestAnimationFrame(() => {
    focusActivityRenameInput({ select: true });
  });
}

function cancelActivityRename() {
  if (activityActionBusyMeetingId && activityActionBusyMeetingId === activityRenameMeetingId) {
    return;
  }
  activityRenameMeetingId = null;
  activityRenameDraft = '';
  activityRenameOriginal = '';
  renderActivityList();
}

async function commitActivityRename(meetingId) {
  const id = String(meetingId || '').trim();
  if (!id || activityActionBusyMeetingId) {
    return;
  }
  const decision = resolveActivityRenameCommit({
    draft: activityRenameDraft,
    original: activityRenameOriginal,
  });
  if (decision.action !== 'save') {
    cancelActivityRename();
    return;
  }
  activityActionBusyMeetingId = id;
  renderActivityList();
  try {
    const updated = await window.electronAPI.updateMeeting(id, { title: decision.title });
    if (!updated || !updated.title) {
      throw new Error('Recording was not found.');
    }
    activityRenameMeetingId = null;
    activityRenameDraft = '';
    activityRenameOriginal = '';
    applyMeetingTitleLocally(updated);
    addLog(`Renamed recording to "${updated.title}"`);
  } catch (error) {
    addLog(`Could not rename recording: ${error.message}`, 'error');
    alert(`Could not rename recording: ${error.message}`);
  } finally {
    activityActionBusyMeetingId = null;
    renderActivityList();
  }
}

async function deleteActivityMeeting(meetingId, currentTitle = '') {
  const id = String(meetingId || '').trim();
  if (!id || activityActionBusyMeetingId) {
    return;
  }
  activityActionBusyMeetingId = id;
  renderActivityList();
  try {
    await deleteMeetingHandler(id, currentTitle);
  } finally {
    activityActionBusyMeetingId = null;
    renderActivityList();
  }
}

function showCompletionToast(job) {
  const toastEl = document.getElementById('activity-completion-toast');
  if (!toastEl || !job) {
    return;
  }
  const view = buildCompletionToastView({
    title: job.title,
    durationSeconds: job.durationSeconds,
  });
  if (!view.visible) {
    return;
  }
  const message = document.getElementById('activity-completion-message');
  const nameButton = document.getElementById('activity-completion-name-speakers');
  showCompletionToast._cleanup?.();
  const cleanup = () => {
    clearTimeout(showCompletionToast._timer);
    showCompletionToast._timer = null;
    showCompletionToast._cleanup = null;
    toastEl.removeEventListener('focusout', onFocusOut);
  };
  const hide = () => {
    cleanup();
    toastEl.classList.remove('is-visible');
    toastEl.hidden = true;
  };
  const onFocusOut = (event) => {
    if (!toastEl.contains(event.relatedTarget)) hide();
  };
  showCompletionToast._cleanup = cleanup;
  if (message) message.textContent = view.message;
  if (nameButton) {
    nameButton.hidden = !(job.speakerCount > 0);
    nameButton.onclick = () => {
      hide();
      void openHistorySpeakerNames(job.meetingId);
    };
  }
  toastEl.hidden = false;
  toastEl.classList.add('is-visible');
  showCompletionToast._timer = setTimeout(() => {
    if (toastEl.contains(document.activeElement)) {
      toastEl.addEventListener('focusout', onFocusOut);
    } else {
      hide();
    }
  }, job.speakerCount > 0 ? 8000 : 4500);
}

function updateBackgroundTranscriptionTip() {
  const tipEl = document.getElementById('background-transcription-tip');
  const tipText = document.getElementById('background-transcription-tip-text');
  const dismissBtn = document.getElementById('background-transcription-tip-dismiss');
  if (!tipEl || !tipText) {
    return;
  }
  const busy = Number(transcriptionQueueState.busyCount) || 0;
  const view = buildBackgroundTranscriptionTipView(loadSettings());
  const shouldShow = view.visible && busy > 0;
  tipEl.hidden = !shouldShow;
  tipEl.style.display = shouldShow ? 'flex' : 'none';
  tipText.textContent = view.message;
  if (dismissBtn && !dismissBtn.dataset.bound) {
    dismissBtn.dataset.bound = '1';
    dismissBtn.addEventListener('click', () => {
      saveSettings({ backgroundTranscriptionTipSeen: true });
      updateBackgroundTranscriptionTip();
    });
  }
}

function updateSoftQueueDepthWarning() {
  const warningEl = document.getElementById('soft-queue-depth-warning');
  if (!warningEl) {
    return;
  }
  const view = buildSoftQueueDepthWarningView(transcriptionQueueState.busyCount);
  warningEl.hidden = !view.visible;
  warningEl.style.display = view.visible ? 'block' : 'none';
  warningEl.textContent = view.message || '';
}

function syncActivityPacingState(jobs = []) {
  const activeIds = new Set();
  let hasActiveCpuJob = false;
  const nowMs = Date.now();

  for (const job of jobs) {
    const id = String(job && job.meetingId || '').trim();
    if (!id || String(job && job.status || '') !== 'active') {
      continue;
    }
    activeIds.add(id);
    if (!activityJobStartedAt.has(id)) {
      const explicitStart = Number(job.startedAtMs ?? job.startedAt);
      activityJobStartedAt.set(
        id,
        Number.isFinite(explicitStart) && explicitStart > 0 ? explicitStart : nowMs,
      );
    }
    const phase = String(job.phase || '');
    let effectiveJob = job;
    const hasExplicitEngine = Boolean(
      job && (job.engine || (job.transcriptionRequest && job.transcriptionRequest.engine)),
    );
    if (!hasExplicitEngine && typeof findMeetingById === 'function') {
      const matchedMeeting = findMeetingById(id);
      const meetingEngine = matchedMeeting
        && ((matchedMeeting.transcriptionRequest && matchedMeeting.transcriptionRequest.engine)
          || matchedMeeting.transcriptionEngine);
      if (meetingEngine) {
        effectiveJob = { ...job, engine: meetingEngine };
      }
    }
    if ((!phase || phase === 'transcribing') && isCpuTranscriptionJob(effectiveJob, homePromptContext)) {
      hasActiveCpuJob = true;
    }
  }

  for (const id of [...activityJobStartedAt.keys()]) {
    if (!activeIds.has(id)) {
      activityJobStartedAt.delete(id);
    }
  }

  if (hasActiveCpuJob && !activityPacingRefreshTimer) {
    activityPacingRefreshTimer = setInterval(() => {
      renderActivityList();
    }, 5000);
  } else if (!hasActiveCpuJob && activityPacingRefreshTimer) {
    clearInterval(activityPacingRefreshTimer);
    activityPacingRefreshTimer = null;
  }
}

function applyTranscriptionQueueState(payload) {
  const seq = Number(payload && payload.seq) || 0;
  // Reject stale snapshots (e.g. init await completing after a fresher push).
  if (!shouldApplyTranscriptionQueueState(payload, lastAppliedTranscriptionQueueSeq)) {
    return false;
  }
  if (seq > 0) {
    lastAppliedTranscriptionQueueSeq = seq;
  }
  const jobs = Array.isArray(payload && payload.jobs) ? payload.jobs : [];
  transcriptionQueueState = {
    jobs,
    activeMeetingId: payload && payload.activeMeetingId ? String(payload.activeMeetingId) : null,
    busyCount: Number(payload && payload.busyCount) || 0,
    seq,
  };
  syncActivityPacingState(jobs);
  renderActivityList();
  if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
    refreshCurrentMeetingAudioOnlyUI();
  }
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  return true;
}

function openMeetingInHistory(meetingId) {
  activateTab('history');
  activateHistoryDetailTab('transcript');
  void selectMeeting(meetingId, { reveal: true });
}

async function openHistorySpeakerNames(meetingId) {
  const id = String(meetingId);
  if (!findMeetingById(id)) await loadMeetingHistory();
  activateTab('history');
  activateHistoryDetailTab('transcript');
  if (meetingIdsEqual(currentMeetingId, id)) await refreshMeetingDetails(id);
  else await selectMeeting(id);
  if (!meetingIdsEqual(currentMeetingId, id)) return;
  const samples = historySpeakers?.samples || [];
  const speaker = samples.find((sample) => !historySpeakers.names[sample.speaker]) || samples[0];
  if (speaker) focusHistorySpeaker(speaker.speaker);
}

async function cancelActivityTranscription(meetingId) {
  const id = String(meetingId || '').trim();
  if (!id || activityActionBusyMeetingId) {
    return;
  }
  activityActionBusyMeetingId = id;
  renderActivityList();
  try {
    const result = await window.electronAPI.cancelPendingTranscription({ meetingId: id });
    if (!result || result.success === false) {
      addLog((result && result.message) || 'Could not cancel transcription.', 'warning');
    } else {
      addLog('Transcription cancelled.', 'warning');
    }
    await loadMeetingHistory();
  } catch (error) {
    addLog(`Cancel failed: ${error.message}`, 'error');
  } finally {
    activityActionBusyMeetingId = null;
    renderActivityList();
  }
}

async function retryActivityTranscription(meetingId) {
  const id = String(meetingId || '').trim();
  if (!id || activityActionBusyMeetingId) {
    return;
  }
  activityActionBusyMeetingId = id;
  renderActivityList();
  addLog(`Retrying transcription for ${id}...`);
  try {
    // Fire-and-forget from Home: do not block Start. Retry IPC still awaits in main;
    // we intentionally do not await here beyond enqueue acknowledgment if available.
    const resultPromise = window.electronAPI.retryTranscription(buildOrdinaryRetryOptions(id));
    // Mark busy briefly then clear so Start stays usable; queue-state drives chips.
    activityActionBusyMeetingId = null;
    renderActivityList();
    const result = await resultPromise;
    if (result && result.meeting) {
      syncMeetingInList(result.meeting);
    }
    await loadMeetingHistory();
    addLog('Transcription retry completed.');
  } catch (error) {
    addLog(`Retry failed: ${error.message}`, 'error');
    await loadMeetingHistory().catch(() => {});
  } finally {
    activityActionBusyMeetingId = null;
    renderActivityList();
  }
}

async function resumePendingTranscriptionsFromBanner() {
  if (!resumePendingBtn) {
    return;
  }
  resumePendingBtn.disabled = true;
  resumePendingBtn.textContent = 'Resuming…';
  try {
    const result = await window.electronAPI.resumePendingTranscriptions();
    const count = result && result.enqueuedCount ? result.enqueuedCount : 0;
    addLog(count
      ? `Resumed ${count} pending transcription${count === 1 ? '' : 's'}.`
      : 'No pending transcriptions to resume.');
    const skipped = result && Array.isArray(result.skipped) ? result.skipped : [];
    for (const entry of skipped) {
      const skippedMeeting = entry.meetingId ? findMeetingById(entry.meetingId) : null;
      const label = skippedMeeting?.title || entry.meetingId || 'a recording';
      const reason = entry.code === 'PARAKEET_UNSUPPORTED_LANGUAGE' && skippedMeeting
        ? (resolveTranscriptionRetryAvailability(skippedMeeting).reason || entry.error)
        : (entry.error || entry.code || 'Its saved transcription options are no longer supported.');
      addLog(`Skipped pending recording ${label}: ${reason}`, 'warning');
    }
    await loadMeetingHistory();
  } catch (error) {
    addLog(`Resume failed: ${error.message}`, 'error');
  } finally {
    updateResumePendingBanner();
  }
}

function setMeetingAudioSource(audioPath) {
  stopSpeakerPreview?.();
  if (typeof pendingAudioSeekCleanup === 'function') {
    pendingAudioSeekCleanup();
    pendingAudioSeekCleanup = null;
  }
  const audioPlayer = document.getElementById('audio-player');
  if (audioPath) audioPlayer.src = window.electronAPI.buildFileUrl(audioPath);
  else audioPlayer.removeAttribute('src');
  audioPlayer.load();
  // Reset custom player UI when a new source loads
  if (typeof window.__resetCustomAudioPlayer === 'function') {
    window.__resetCustomAudioPlayer();
  }
}

function seekMeetingAudio(targetSeconds, { player, afterSeek } = {}) {
  const numeric = Number(targetSeconds);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return;
  }
  const audioPlayer = player || document.getElementById('audio-player');
  if (!audioPlayer || !audioPlayer.getAttribute('src')) {
    return;
  }

  if (!afterSeek) stopSpeakerPreview?.();
  if (typeof pendingAudioSeekCleanup === 'function') {
    pendingAudioSeekCleanup();
    pendingAudioSeekCleanup = null;
  }

  const applySeek = () => {
    const duration = Number.isFinite(audioPlayer.duration) && audioPlayer.duration > 0
      ? audioPlayer.duration
      : null;
    const clamped = duration !== null
      ? Math.max(0, Math.min(duration, numeric))
      : Math.max(0, numeric);
    audioPlayer.currentTime = clamped;
    if (!player && typeof window.__syncCustomAudioPlayer === 'function') {
      window.__syncCustomAudioPlayer();
    }
    afterSeek?.();
  };

  if (audioPlayer.readyState >= 1) {
    applySeek();
    return;
  }

  const onLoadedMetadata = () => {
    pendingAudioSeekCleanup = null;
    applySeek();
  };
  audioPlayer.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
  pendingAudioSeekCleanup = () => {
    audioPlayer.removeEventListener('loadedmetadata', onLoadedMetadata);
  };
}

function playSpeakerSample(button, player, sample, updateButton) {
  if (button.getAttribute('aria-pressed') === 'true') {
    stopSpeakerPreview?.();
    return;
  }
  stopSpeakerPreview?.();
  const MAX_SPEAKER_SAMPLE_PLAYBACK_SEC = 12;
  const rawEndSec = Number.isFinite(sample.endSec) && sample.endSec > sample.startSec
    ? sample.endSec : sample.startSec + 5;
  const endSec = Math.min(rawEndSec, sample.startSec + MAX_SPEAKER_SAMPLE_PLAYBACK_SEC);
  const stop = () => {
    stopSpeakerPreview = null;
    pendingAudioSeekCleanup?.();
    pendingAudioSeekCleanup = null;
    player.removeEventListener('timeupdate', onTime);
    player.removeEventListener('pause', stop);
    player.removeEventListener('ended', stop);
    player.removeEventListener('error', stop);
    player.pause();
    updateButton(false);
  };
  const onTime = () => {
    if (player.currentTime >= endSec) stop();
  };
  stopSpeakerPreview = stop;
  updateButton(true);
  player.addEventListener('ended', stop);
  player.addEventListener('error', stop);
  seekMeetingAudio(sample.startSec, {
    player: player.id === 'audio-player' ? undefined : player,
    afterSeek: async () => {
      if (stopSpeakerPreview !== stop) return;
      player.addEventListener('timeupdate', onTime);
      try {
        await player.play();
        if (stopSpeakerPreview === stop) player.addEventListener('pause', stop);
      } catch {
        if (stopSpeakerPreview === stop) stop();
      }
    },
  });
}

function buildSpeakerRow(prefix, sample, names, player, signal) {
  const isHistoryCompact = prefix === 'history-speaker';
  const row = document.createElement('div');
  row.className = 'speaker-row';
  const label = document.createElement('label');
  label.htmlFor = `${prefix}-name-${sample.speaker.replace(' ', '-')}`;
  label.textContent = sample.speaker;
  const field = document.createElement('input');
  field.type = 'text';
  field.id = label.htmlFor;
  field.className = 'speaker-name-input';
  field.maxLength = 64;
  field.autocomplete = 'off';
  field.placeholder = 'Add a name';
  field.value = names[sample.speaker] || '';
  row.append(label, field);
  let previewButton = null;
  if (player?.getAttribute('src') && !player.error && sample.startSec !== null) {
    const preview = document.createElement('button');
    preview.type = 'button';
    preview.className = 'btn btn-small speaker-preview';
    previewButton = preview;
    const timestamp = formatJumpTimestamp(sample.startSec);
    const update = (playing) => {
      preview.setAttribute('aria-pressed', String(playing));
      if (isHistoryCompact) {
        preview.setAttribute('aria-label', `Play sample for ${sample.speaker} at ${timestamp}`);
        preview.textContent = `${playing ? '❚❚' : '▷'} ${timestamp}`;
      } else {
        preview.setAttribute('aria-label', `Play voice sample for ${sample.speaker} at ${timestamp}`);
        preview.textContent = `${playing ? '❚❚' : '▶'} ${timestamp}`;
      }
    };
    update(false);
    preview.addEventListener('click', () => playSpeakerSample(preview, player, sample, update));
    player.addEventListener('error', () => {
      preview.disabled = true;
      preview.title = 'Recording audio is unavailable';
    }, { once: true, signal });
    if (isHistoryCompact) {
      row.appendChild(preview);
    } else {
      const control = document.createElement('div');
      control.className = 'speaker-preview-control';
      const previewLabel = document.createElement('span');
      previewLabel.className = 'speaker-preview-label';
      previewLabel.setAttribute('aria-hidden', 'true');
      previewLabel.textContent = 'Sample';
      control.append(preview, previewLabel);
      row.appendChild(control);
    }
  }
  if (sample.excerpt) {
    const excerpt = document.createElement('p');
    excerpt.className = 'speaker-excerpt';
    excerpt.id = `${field.id}-excerpt`;
    excerpt.textContent = `“${sample.excerpt}”`;
    excerpt.title = sample.excerpt;
    field.setAttribute('aria-describedby', excerpt.id);
    if (previewButton && isHistoryCompact) {
      previewButton.setAttribute('aria-describedby', excerpt.id);
    }
    row.appendChild(excerpt);
  }
  return { row, field };
}

function setHistorySpeakerLabel(button, speaker, names) {
  const name = names[speaker] || speaker;
  const bdi = typeof button.querySelector === 'function' ? button.querySelector('bdi') : null;
  if (bdi) {
    bdi.textContent = name;
  } else {
    button.textContent = name;
  }
  button.setAttribute('aria-label', `Edit name for ${name}`);
}

function setHistorySpeakersExpanded(expanded, options = {}) {
  const toggle = document.getElementById('history-speaker-toggle');
  const chips = document.getElementById('history-speaker-chips');
  const unnamedEl = document.getElementById('history-speaker-unnamed');
  if (!historySpeakers || !toggle || !chips) return;
  const nextExpanded = Boolean(expanded);
  historySpeakers.expanded = nextExpanded;
  if (options.userInitiated && historySpeakers.meeting?.id != null) {
    renderHistorySpeakers._lastChoice = {
      meetingId: String(historySpeakers.meeting.id),
      attemptId: String(historySpeakers.meeting.transcriptionResult?.attemptId || ''),
      sampleCount: Array.isArray(historySpeakers.samples) ? historySpeakers.samples.length : 0,
      expanded: nextExpanded,
    };
  }
  const rowsEl = document.getElementById('history-speaker-rows');
  if (rowsEl) rowsEl.hidden = !nextExpanded;
  toggle.setAttribute('aria-expanded', String(nextExpanded));
  const toggleLabel = typeof toggle.querySelector === 'function'
    ? toggle.querySelector('.history-speaker-toggle-label')
    : null;
  if (toggleLabel) {
    toggleLabel.textContent = nextExpanded ? 'Hide names' : 'Edit names';
  } else {
    toggle.textContent = nextExpanded ? 'Hide names' : 'Edit names';
  }

  const isNarrow = typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(max-width: 900px)').matches;
  const maxVisibleNamed = isNarrow ? 2 : 3;
  const summarize = typeof summarizeSpeakerChips === 'function'
    ? summarizeSpeakerChips
    : (samples, names, opts) => {
      const limit = opts?.maxVisibleNamed ?? 3;
      const named = [];
      let unnamedCount = 0;
      for (const s of samples || []) {
        const clean = normalizeSpeakerName(names?.[s.speaker]);
        if (clean) named.push({ speaker: s.speaker, name: clean });
        else unnamedCount += 1;
      }
      return {
        visibleNamed: named.slice(0, limit),
        overflowNamedCount: Math.max(0, named.length - limit),
        unnamedCount,
      };
    };
  const summary = summarize(historySpeakers.samples, historySpeakers.names, { maxVisibleNamed });

  if (unnamedEl) {
    if (summary.unnamedCount > 0) {
      unnamedEl.textContent = `${summary.unnamedCount} unnamed`;
      unnamedEl.hidden = false;
    } else {
      unnamedEl.textContent = '';
      unnamedEl.hidden = true;
    }
  }

  chips.hidden = nextExpanded;
  chips.replaceChildren();
  if (nextExpanded) return;

  for (const { speaker } of summary.visibleNamed) {
    const chip = document.createElement('button');
    chip.className = 'history-transcript-speaker history-speaker-chip';
    chip.type = 'button';
    setHistorySpeakerLabel(chip, speaker, historySpeakers.names);
    chip.title = historySpeakers.names[speaker] || speaker;
    chip.addEventListener('click', () => focusHistorySpeaker(speaker));
    chips.appendChild(chip);
  }
  if (summary.overflowNamedCount > 0) {
    const more = document.createElement('span');
    more.className = 'history-speaker-overflow';
    more.textContent = `+${summary.overflowNamedCount}`;
    chips.appendChild(more);
  }
}

function focusHistorySpeaker(speaker) {
  if (!historySpeakers) return;
  setHistorySpeakersExpanded(true, { userInitiated: true });
  const field = historySpeakers.fields.get(speaker);
  if (!field) return;
  const rows = document.getElementById('history-speaker-rows');
  const row = typeof field.closest === 'function' ? field.closest('.speaker-row') : null;
  if (rows && row && typeof rows.scrollTop === 'number' && typeof row.offsetTop === 'number') {
    const rowTop = row.offsetTop - rows.offsetTop;
    const rowBottom = rowTop + (row.offsetHeight || 0);
    if (rowTop < rows.scrollTop) {
      rows.scrollTop = rowTop;
    } else if (rowBottom > rows.scrollTop + rows.clientHeight) {
      rows.scrollTop = Math.max(0, rowBottom - rows.clientHeight);
    }
  }
  try {
    field.focus({ preventScroll: true });
  } catch (_err) {
    field.focus();
  }
  if (typeof field.select === 'function' && field.value) {
    field.select();
  }
}

function clearHistorySpeakers() {
  stopSpeakerPreview?.();
  historySpeakers?.controller.abort();
  historySpeakers = null;
  const bar = document.getElementById('history-speaker-bar');
  if (bar) bar.hidden = true;
}

function renderHistorySpeakers(meeting, segments) {
  clearHistorySpeakers();
  const bar = document.getElementById('history-speaker-bar');
  const samples = extractSpeakerSamples(segments);
  if (!bar || !samples.length) return;
  const rows = document.getElementById('history-speaker-rows');
  const status = document.getElementById('history-speaker-status');
  const player = document.getElementById('audio-player');
  const pendingSaves = new Set();
  const state = {
    meeting,
    samples,
    hasSaveError: false,
    async flushPendingSaves() {
      while (pendingSaves.size) await Promise.all(pendingSaves);
    },
    names: meeting.ai?.diarization?.speakerNames || {},
    fields: new Map(),
    requestedNames: new Map(),
    controller: new AbortController(),
    transcriptHash: null,
  };
  historySpeakers = state;
  status.textContent = '';
  status.classList?.remove('is-error');
  rows.replaceChildren();
  document.getElementById('history-speaker-heading').textContent = `Speakers (${samples.length})`;
  document.getElementById('history-speaker-toggle').onclick = () => (
    setHistorySpeakersExpanded(!state.expanded, { userInitiated: true })
  );
  const collapseIfNamed = (nextFocus, activePending = null) => {
    const remainingPending = activePending && pendingSaves.has(activePending)
      ? pendingSaves.size - 1
      : pendingSaves.size;
    if (historySpeakers === state && state.expanded && remainingPending === 0 && !state.hasSaveError
        && !(typeof stopSpeakerPreview === 'function') && !rows.contains(nextFocus)
        && !hasUnnamedSpeakers({ ai: { diarization: { speakerNames: state.names } } }, samples)) {
      setHistorySpeakersExpanded(false);
    }
  };
  rows.addEventListener('focusout', (event) => collapseIfNamed(event.relatedTarget), { signal: state.controller.signal });
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(max-width: 900px)');
    const onBreakpoint = () => {
      if (historySpeakers === state && !state.expanded) {
        setHistorySpeakersExpanded(false);
      }
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onBreakpoint, { signal: state.controller.signal });
    }
  }
  for (const sample of samples) {
    const { speaker } = sample;
    const { row, field } = buildSpeakerRow('history-speaker', sample, state.names, player, state.controller.signal);
    state.fields.set(speaker, field);
    rows.appendChild(row);
    state.requestedNames.set(speaker, state.names[speaker] || '');
    const save = async (nextFocus = document.activeElement, selfPromiseRef = null) => {
      const name = normalizeSpeakerName(field.value);
      if (name === state.requestedNames.get(speaker)) {
        collapseIfNamed(nextFocus, selfPromiseRef?.current || null);
        return;
      }
      state.requestedNames.set(speaker, name);
      state.hasSaveError = false;
      field.value = name;
      status.classList?.remove('is-error');
      status.textContent = 'Saving speaker name…';
      try {
        const updated = await window.electronAPI.updateMeeting(meeting.id, {
          speakerNames: { [speaker]: name },
          expectedSourceTranscriptHash: await (state.transcriptHash ||= hashSummaryTranscript(meeting.transcript)),
          expectedTranscriptionAttemptId: meeting.transcriptionResult?.attemptId || '',
        });
        if (typeof clearInFlightQueueHistoryRefresh === 'function') {
          clearInFlightQueueHistoryRefresh();
        }
        syncMeetingInList(updated);
        if (historySpeakers !== state) return;
        state.names = updated.ai?.diarization?.speakerNames || {};
        if (state.requestedNames.get(speaker) === name) {
          if (field.value === name) field.value = state.names[speaker] || '';
          state.requestedNames.set(speaker, state.names[speaker] || '');
          status.classList?.remove('is-error');
          status.textContent = 'Speaker name saved.';
        }
        updateHistorySpeakerLabels(state, updated);
        collapseIfNamed(document.activeElement, selfPromiseRef?.current || null);
        if (meetingSearchQueryNormalized) void runHistorySearch(meetingSearchQuery);
      } catch (error) {
        if (historySpeakers !== state || state.requestedNames.get(speaker) !== name) return;
        state.requestedNames.set(speaker, state.names[speaker] || '');
        state.hasSaveError = true;
        status.classList?.add('is-error');
        status.textContent = 'Could not save the name. Press Enter to try again or Escape to restore it.';
        console.warn('Speaker name update failed:', error.message);
      }
    };
    const trackSave = (nextFocus) => {
      const ref = { current: null };
      const pending = save(nextFocus, ref).finally(() => {
        pendingSaves.delete(pending);
      });
      ref.current = pending;
      pendingSaves.add(pending);
    };
    field.addEventListener('blur', (event) => trackSave(event.relatedTarget));
    field.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        trackSave();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        field.value = state.names[speaker] || '';
        state.requestedNames.set(speaker, field.value);
        state.hasSaveError = false;
        status.classList?.remove('is-error');
        status.textContent = '';
      }
    });
  }
  bar.hidden = false;
  const savedChoice = renderHistorySpeakers._lastChoice;
  const meetingKey = meeting?.id != null ? String(meeting.id) : null;
  const attemptKey = String(meeting?.transcriptionResult?.attemptId || '');
  let initialExpanded;
  if (
    savedChoice
    && meetingKey
    && savedChoice.meetingId === meetingKey
    && savedChoice.attemptId === attemptKey
    && savedChoice.sampleCount === samples.length
  ) {
    initialExpanded = savedChoice.expanded;
  } else {
    renderHistorySpeakers._lastChoice = null;
    initialExpanded = typeof getDefaultHistorySpeakersExpanded === 'function'
      ? getDefaultHistorySpeakersExpanded(meeting, samples)
      : (samples.length <= 2 && hasUnnamedSpeakers(meeting, samples));
  }
  setHistorySpeakersExpanded(initialExpanded);
}

function updateHistorySpeakerLabels(state, meeting) {
  for (const badge of document.querySelectorAll('#meeting-transcript [data-speaker-key]')) {
    setHistorySpeakerLabel(badge, badge.dataset.speakerKey, state.names);
  }
  updateSummaryTagMismatchBanner(meeting);
  setHistorySpeakersExpanded(state.expanded);
}

function renderHistoryTranscriptMarkdown(transcriptEl, markdown, segments = parseTranscriptMarkdownSegments(markdown)) {
  transcriptEl.classList.remove('markdown-body');
  clearElement(transcriptEl);

  if (!segments.length) {
    transcriptEl.classList.add('markdown-body');
    renderMarkdownInto(transcriptEl, markdown);
    if (typeof transcriptEl.querySelectorAll === 'function') {
      transcriptEl.querySelectorAll('p, li, blockquote').forEach((el) => {
        el.setAttribute('dir', 'auto');
      });
    }
    return;
  }

  const fragment = document.createDocumentFragment();
  segments.forEach((segment) => {
    const segmentDiv = document.createElement('div');
    segmentDiv.className = 'history-transcript-segment';
    const startSec = parseTimestampStringToSeconds(segment.start);
    const endSec = parseTimestampStringToSeconds(segment.end);
    if (startSec !== null) {
      segmentDiv.dataset.startSec = String(startSec);
    }
    if (endSec !== null) {
      segmentDiv.dataset.endSec = String(endSec);
    }

    const meta = document.createElement('div');
    meta.className = 'history-transcript-meta';
    meta.setAttribute('dir', 'ltr');

    if (startSec !== null) {
      const timestamp = document.createElement('button');
      timestamp.type = 'button';
      timestamp.title = `Jump audio to ${segment.start}`;
      timestamp.setAttribute('aria-label', `Jump audio to ${segment.start}`);
      timestamp.setAttribute('dir', 'ltr');
      timestamp.addEventListener('click', () => seekMeetingAudio(startSec));
      timestamp.className = 'history-transcript-timestamp';
      timestamp.textContent = `[${segment.start} - ${segment.end}]`;
      meta.appendChild(timestamp);
    }

    if (segment.speaker) {
      const editable = historySpeakers && isCanonicalSpeakerKey(segment.speaker);
      const speaker = document.createElement(editable ? 'button' : 'span');
      speaker.className = 'history-transcript-speaker';
      speaker.setAttribute('dir', 'ltr');
      const speakerBdi = document.createElement('bdi');
      speakerBdi.setAttribute('dir', 'auto');
      speaker.appendChild(speakerBdi);
      if (editable) {
        speaker.type = 'button';
        speaker.dataset.speakerKey = segment.speaker;
        setHistorySpeakerLabel(speaker, segment.speaker, historySpeakers.names);
        speaker.addEventListener('click', () => focusHistorySpeaker(segment.speaker));
      } else {
        speakerBdi.textContent = segment.speaker;
      }
      meta.appendChild(speaker);
    }

    const text = document.createElement('div');
    text.className = 'history-transcript-text';
    text.setAttribute('dir', 'auto');
    text.textContent = segment.text || '';

    segmentDiv.append(meta, text);
    fragment.appendChild(segmentDiv);
  });
  transcriptEl.appendChild(fragment);
}

function handleMacOSPermissionFailure(permissionStatus) {
  const missingMicrophone = permissionStatus?.missingMicrophone;
  const missingScreenRecording = permissionStatus?.missingScreenRecording;
  const missingDesktopAudio = permissionStatus?.missingDesktopAudio;

  if (!missingMicrophone && !missingScreenRecording && !missingDesktopAudio) {
    return false;
  }

  if (missingDesktopAudio && !missingMicrophone && !missingScreenRecording) {
    alert(
      'Recording cannot start because macOS desktop audio capture is unavailable.\n\n' +
      'Please reinstall AvaNevis or rebuild the app so the bundled audiocapture-helper is present and signed.'
    );
    return true;
  }

  let message = 'Recording cannot start until macOS permissions are granted.\n\n';

  if (missingMicrophone) {
    message += '- Grant Microphone access in System Settings > Privacy & Security > Microphone\n';
  }

  if (missingScreenRecording) {
    message += '- Grant Screen Recording access in System Settings > Privacy & Security > Screen Recording\n';
    message += '- Restart AvaNevis after granting Screen Recording access\n';
  }

  if (missingDesktopAudio) {
    message += '- Reinstall AvaNevis or rebuild the app so desktop audio capture is bundled correctly\n';
  }

  message += '\nOpen System Settings now?';

  const shouldOpenSettings = confirm(message);
  if (shouldOpenSettings && permissionStatus.settingsTarget) {
    window.electronAPI.openSystemSettings(permissionStatus.settingsTarget);
  }

  return true;
}

function setCopyButtonState(button, label, disabled) {
  clearElement(button);

  if (label === 'Copied!') {
    const icon = document.createElement('span');
    icon.className = 'btn-icon';
    icon.textContent = '✓';
    button.appendChild(icon);
    button.append(label);
  } else {
    button.textContent = label;
  }

  button.disabled = disabled;
}

function setButtonBusy(button, busy, busyLabel = 'Working…') {
  if (!button) {
    return;
  }

  if (busy) {
    if (!button.dataset.originalLabel) {
      button.dataset.originalLabel = button.textContent;
    }
    button.textContent = busyLabel;
    button.disabled = true;
    button.classList.add('is-loading');
    return;
  }

  button.textContent = button.dataset.originalLabel || button.textContent;
  delete button.dataset.originalLabel;
  button.disabled = false;
  button.classList.remove('is-loading');
}

function getSummaryButtonMeetingId(button) {
  if (!button) {
    return null;
  }
  if (button.id === 'generate-current-summary-btn') {
    return currentRecordingMeeting && currentRecordingMeeting.id ? String(currentRecordingMeeting.id) : null;
  }
  return currentMeetingId ? String(currentMeetingId) : null;
}

function getSummaryGenerationButtons() {
  return [
    document.getElementById('generate-summary-btn'),
    document.getElementById('regenerate-summary-btn'),
  ].filter(Boolean);
}

function restoreSummaryGenerationButton(button) {
  if (!button) {
    return;
  }

  button.textContent = button.dataset.originalLabel || button.textContent || 'Generate summary';
  button.classList.remove('is-loading', 'summary-generation-active', 'is-cancelling');
  delete button.dataset.originalLabel;
  delete button.dataset.hoverLabel;
  button.removeAttribute('aria-busy');
}

function applySummaryActionAvailability() {
  const summary = aiAddonStatusSnapshot && aiAddonStatusSnapshot.features
    ? aiAddonStatusSnapshot.features.summary
    : null;
  // homePromptContext.platform is the authoritative main-process platform.
  // Until it arrives, fall back to the renderer host family so a slow first
  // status fetch cannot leave Generate Summary dead on Windows/macOS.
  const platform = homePromptContext.platform || inferRendererHostFamily(navigator.platform);
  const control = getSummaryActionControlState(summary, {
    platformSupportsSummaries: platform === 'win32' || platform === 'darwin',
  });
  if (aiAddonStatusSnapshot?.summaryLibrary && usableSummaryModels().length) { control.enabled = true; control.title = ''; }
  const transcriptGate = typeof currentMeetingTranscriptGate !== 'undefined' ? currentMeetingTranscriptGate : { available: true };
  if (control.enabled && !transcriptGate.available) { control.enabled = false; control.title = transcriptGate.reason; }
  const mismatchButton = document.getElementById('summary-tag-mismatch-regenerate');
  if (mismatchButton) mismatchButton.disabled = !control.enabled || Boolean(summaryGenerationMeetingId);
  for (const button of getSummaryGenerationButtons()) {
    button.disabled = !control.enabled;
    button.classList?.toggle('btn-primary', transcriptGate.available);
    if (control.title) {
      button.title = control.title;
    } else {
      button.removeAttribute('title');
    }
  }
}

function updateSummaryGenerationButtons() {
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  const mismatchButton = document.getElementById('summary-tag-mismatch-regenerate');
  if (mismatchButton) mismatchButton.disabled = Boolean(summaryGenerationMeetingId);
  const view = getSummaryGenerationButtonView({
    active: Boolean(summaryGenerationMeetingId),
    cancelling: summaryGenerationCancelling,
  });

  if (!view.active) {
    for (const button of getSummaryGenerationButtons()) {
      restoreSummaryGenerationButton(button);
    }
    applySummaryActionAvailability();
    return;
  }

  for (const button of getSummaryGenerationButtons()) {
    if (!button.dataset.originalLabel) {
      button.dataset.originalLabel = button.textContent;
    }
    button.textContent = view.label;
    button.dataset.hoverLabel = view.hoverLabel || view.label;
    button.title = view.title || '';
    button.disabled = getSummaryButtonMeetingId(button) !== summaryGenerationMeetingId || summaryGenerationCancelling;
    button.setAttribute('aria-busy', view.ariaBusy ? 'true' : 'false');
    button.classList.add('is-loading', 'summary-generation-active');
    button.classList.toggle('is-cancelling', summaryGenerationCancelling);
  }
}

let closeSummaryLanguageConfirmation = null;

async function cancelSummaryGeneration(meetingId) {
  if (!summaryGenerationMeetingId || summaryGenerationCancelling) {
    return;
  }

  summaryGenerationCancelling = true;
  updateSummaryGenerationButtons();
  addLog('Cancelling summary generation…');
  if (closeSummaryLanguageConfirmation) {
    closeSummaryLanguageConfirmation(null);
    return;
  }

  try {
    const result = await window.electronAPI.cancelSummaryGeneration({ meetingId: meetingId || summaryGenerationMeetingId });
    if (result && result.message && !result.canceled) {
      addLog(result.message, 'warning');
    }
  } catch (error) {
    summaryGenerationCancelling = false;
    updateSummaryGenerationButtons();
    addLog(`Failed to cancel summary generation: ${error.message}`, 'error');
  }
}

function activateHistoryDetailTab(targetTab) {
  activeHistoryDetailTab = normalizeHistoryDetailTab(targetTab);

  document.querySelectorAll('[data-history-detail-tab]').forEach((button) => {
    const isActive = button.dataset.historyDetailTab === activeHistoryDetailTab;
    button.classList.toggle('active', isActive);
    button.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });

  document.querySelectorAll('.history-detail-panel').forEach((panel) => {
    const isActive = panel.id === `history-${activeHistoryDetailTab}-panel`;
    panel.classList.toggle('active', isActive);
    panel.hidden = !isActive;
  });
}

function setupHistoryDetailTabs() {
  document.querySelectorAll('[data-history-detail-tab]').forEach((button) => {
    button.addEventListener('click', () => activateHistoryDetailTab(button.dataset.historyDetailTab));
  });
}

function activateTab(targetTab) {
  closeActiveTagPopover();
  if (targetTab !== 'chat') {
    if (typeof closeChatMobileSidebar === 'function') {
      closeChatMobileSidebar({ restoreFocus: false, animate: false });
    }
    if (typeof toggleChatScopePopover === 'function') {
      toggleChatScopePopover(false);
    }
  }
  const setupSection = typeof document.querySelector === 'function'
    ? document.querySelector('.setup-section.compact')
    : null;
  if (setupSection) {
    setupSection.hidden = targetTab !== 'record';
  }
  if (targetTab !== 'record' && typeof stopMicPreflight === 'function') {
    void stopMicPreflight();
  }
  const tabButtons = document.querySelectorAll('.tab-btn');
  const railButtons = document.querySelectorAll('.rail-btn[data-tab]');
  const tabPanes = document.querySelectorAll('.tab-pane');
  const allNavButtons = [...tabButtons, ...railButtons];

  allNavButtons.forEach((btn) => {
    const isActive = btn.dataset.tab === targetTab;
    btn.classList.toggle('active', isActive);
    if (btn.matches('.rail-btn[data-tab]')) {
      if (isActive) {
        btn.setAttribute('aria-current', 'page');
      } else {
        btn.removeAttribute('aria-current');
      }
    } else {
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    }
  });
  tabPanes.forEach((pane) => {
    pane.classList.toggle('active', pane.id === `${targetTab}-tab`);
  });

  if (typeof audioVisualizer !== 'undefined' && audioVisualizer && typeof audioVisualizer.setTabVisible === 'function') {
    audioVisualizer.setTabVisible(targetTab === 'record');
  }

  if (targetTab === 'settings') {
    initSettingsTab().catch((error) => console.error('Failed to initialize settings tab:', error));
    if (typeof syncRecordingAndExportSettingsControls === 'function') {
      syncRecordingAndExportSettingsControls();
    }
    if (typeof refreshStorageUsage === 'function') {
      void refreshStorageUsage();
    }
  }
  if (targetTab === 'chat' && typeof initChatTab === 'function') {
    initChatTab().catch((error) => console.error('Failed to initialize chat tab:', error));
  }
}

function getPreferredScrollBehavior() {
  const prefersReducedMotion = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return prefersReducedMotion ? 'auto' : 'smooth';
}

function openSettingsAtAiAddons() {
  activateTab('settings');
  const section = document.getElementById('ai-addons-settings');
  if (section) {
    section.scrollIntoView({ block: 'start', behavior: getPreferredScrollBehavior() });
  }
}

function openSettingsAtDiarizationAddon() {
  openSettingsAtAiAddons();
  const card = document.getElementById('diarization-addon-card');
  if (!card) {
    return;
  }
  if (typeof card.scrollIntoView === 'function') {
    card.scrollIntoView({ block: 'nearest', behavior: getPreferredScrollBehavior() });
  }
  const setupBtn = document.getElementById('setup-diarization-btn');
  if (setupBtn && !setupBtn.disabled && typeof setupBtn.focus === 'function') {
    setupBtn.focus();
  } else if (typeof card.focus === 'function') {
    card.focus();
  }
}

function openSettingsAtTranscription({ focusRepair = false } = {}) {
  activateTab('settings');
  const section = document.getElementById('transcription-settings');
  if (section && typeof section.scrollIntoView === 'function') {
    section.scrollIntoView({ block: 'start', behavior: getPreferredScrollBehavior() });
  }
  const focusTarget = () => {
    const repairBtn = document.getElementById('parakeet-repair-btn');
    const setupBtn = document.getElementById('parakeet-setup-btn');
    const target = (focusRepair && repairBtn && !repairBtn.hidden && !repairBtn.disabled)
      ? repairBtn
      : (setupBtn && !setupBtn.hidden && !setupBtn.disabled ? setupBtn : section);
    if (target && typeof target.focus === 'function') {
      target.focus({ preventScroll: true });
    }
  };
  focusTarget();
  if (typeof initSettingsTab === 'function' && initSettingsTab.promise && typeof initSettingsTab.promise.then === 'function') {
    initSettingsTab.promise.then(focusTarget, () => {});
  }
}

// Electron wraps errors from main in its own prefix, which callers may have put mid-sentence.
function stripIpcErrorPrefix(message) {
  return String(message || '')
    .replace(/Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)*/g, '')
    .trim();
}

function showAppToast(message, variant = 'info', durationMs = 4000) {
  const text = stripIpcErrorPrefix(message);
  if (!text) {
    return;
  }
  const toastEl = document.getElementById('app-toast');
  if (!toastEl) {
    return;
  }
  toastEl.textContent = text;
  toastEl.classList.remove('is-warning', 'is-error', 'is-success');
  if (variant === 'warning' || variant === 'error' || variant === 'success') {
    toastEl.classList.add(`is-${variant}`);
  }
  toastEl.hidden = false;
  toastEl.classList.add('is-visible');
  clearTimeout(showAppToast._timer);
  showAppToast._timer = setTimeout(() => {
    toastEl.classList.remove('is-visible');
    toastEl.hidden = true;
  }, durationMs);
}

function highlightTranscriptSegmentAtTime(startSec) {
  const transcriptEl = document.getElementById('meeting-transcript');
  if (!transcriptEl) {
    return;
  }
  transcriptEl.querySelectorAll('.history-transcript-segment.is-citation-highlight').forEach((el) => {
    el.classList.remove('is-citation-highlight');
  });
  if (activeCitationHighlightTimer) {
    clearTimeout(activeCitationHighlightTimer);
    activeCitationHighlightTimer = null;
  }

  const segmentNodes = [...transcriptEl.querySelectorAll('.history-transcript-segment')];
  if (!segmentNodes.length) {
    return;
  }

  const descriptors = segmentNodes.map((node) => ({
    startSec: node.dataset.startSec !== undefined && node.dataset.startSec !== ''
      ? Number(node.dataset.startSec)
      : null,
    endSec: node.dataset.endSec !== undefined && node.dataset.endSec !== ''
      ? Number(node.dataset.endSec)
      : null,
    node,
  }));

  const matchIdx = findClosestTranscriptSegmentIndex(descriptors, startSec);
  if (matchIdx === -1 || !descriptors[matchIdx]) {
    return;
  }

  const matchedNode = descriptors[matchIdx].node;
  matchedNode.classList.add('is-citation-highlight');
  matchedNode.scrollIntoView({ behavior: getPreferredScrollBehavior(), block: 'center' });
  activeCitationHighlightTimer = setTimeout(() => {
    matchedNode.classList.remove('is-citation-highlight');
    activeCitationHighlightTimer = null;
  }, 3600);
}

async function openMeetingAtTimestamp(meetingId, startSec = null, detailTab = 'transcript') {
  const targetId = String(meetingId || '').trim();
  if (!targetId) {
    return false;
  }

  let meeting = meetings.find((item) => String(item.id) === targetId);
  if (!meeting) {
    await loadMeetingHistory();
    meeting = meetings.find((item) => String(item.id) === targetId);
  }
  if (!meeting) {
    showAppToast('This recording is no longer in History.', 'warning');
    return false;
  }

  activateTab('history');
  activateHistoryDetailTab(detailTab);

  if (String(currentMeetingId || '') !== targetId) {
    await selectMeeting(targetId);
  } else {
    const transcriptEl = document.getElementById('meeting-transcript');
    if (transcriptEl && !transcriptEl.querySelector('.history-transcript-segment')) {
      await refreshMeetingDetails(targetId);
    }
  }

  if (String(currentMeetingId || '') !== targetId) {
    return false;
  }

  meetingList.querySelector(`.meeting-item[data-id="${CSS.escape(targetId)}"]`)
    ?.scrollIntoView({ block: 'nearest', behavior: getPreferredScrollBehavior() });

  const numericStart = startSec !== null && startSec !== undefined && startSec !== ''
    ? Number(startSec)
    : null;
  if (numericStart !== null && Number.isFinite(numericStart) && numericStart >= 0) {
    highlightTranscriptSegmentAtTime(numericStart);
    seekMeetingAudio(numericStart);
  }
  return true;
}

function focusTabHeading(targetTab) {
  const pane = document.getElementById(`${targetTab}-tab`);
  if (!pane) {
    return;
  }
  const heading = pane.querySelector('h2, h3');
  if (!heading) {
    return;
  }
  if (!heading.hasAttribute('tabindex')) {
    heading.setAttribute('tabindex', '-1');
  }
  heading.focus({ preventScroll: true });
}

function activateTabAndFocusHeading(targetTab) {
  activateTab(targetTab);
  focusTabHeading(targetTab);
}

function canRunKeyboardRecordingCommand(action) {
  if (action === 'start-recording') {
    return isRecordingCommandAdmitted('start');
  }
  if (action === 'stop-recording') {
    return isRecordingCommandAdmitted('stop');
  }
  return false;
}

function isRecordingCommandAdmitted(action) {
  if (!recordingHydrated || rendererQuitCommitted || isInitializing) {
    return false;
  }
  if (recoveryPromptOpen) {
    return false;
  }
  if (!recordBtn || recordBtn.disabled) {
    return false;
  }
  if (action === 'start') {
    return getRecordButtonAction(recordingState) === 'start';
  }
  if (action === 'stop') {
    return getRecordButtonAction(recordingState) === 'stop';
  }
  return false;
}

function isKeyboardShortcutDialogOpen() {
  if (recoveryPromptOpen || isHistoryTitleEditorOpen()) {
    return true;
  }
  if (recordModeMenu && !recordModeMenu.hidden) {
    return true;
  }
  if (typeof document === 'undefined' || !document.querySelectorAll) {
    return false;
  }
  const openModal = Array.from(document.querySelectorAll('.modal-overlay')).some(
    (modal) => !modal.classList.contains('hidden'),
  );
  return openModal;
}

function handleKeyboardShortcut(event) {
  const action = resolveKeyboardShortcutAction(event, { platform: getRendererPlatform() });
  if (!action) {
    return;
  }
  if (shouldSuppressKeyboardShortcut(event, {
    isMenuOpen: Boolean(recordModeMenu && !recordModeMenu.hidden),
    isDialogOpen: isKeyboardShortcutDialogOpen(),
  })) {
    return;
  }
  if (action === 'goto-record' || action === 'goto-history' || action === 'goto-chat' || action === 'goto-settings') {
    event.preventDefault();
    const targetTab = action === 'goto-record'
      ? 'record'
      : action === 'goto-history'
        ? 'history'
        : action === 'goto-chat'
          ? 'chat'
          : 'settings';
    activateTabAndFocusHeading(targetTab);
    return;
  }
  if (action === 'focus-history-search') {
    event.preventDefault();
    if (typeof activateTab === 'function') {
      activateTab('history');
    }
    const searchInput = typeof document !== 'undefined' && typeof document.getElementById === 'function'
      ? document.getElementById('meeting-search')
      : null;
    if (searchInput) {
      if (typeof searchInput.focus === 'function') searchInput.focus();
      if (typeof searchInput.select === 'function') searchInput.select();
    }
    return;
  }
  if (action === 'start-recording' || action === 'stop-recording') {
    if (!canRunKeyboardRecordingCommand(action)) {
      return;
    }
    event.preventDefault();
    if (action === 'start-recording') {
      const mode = typeof getDefaultCaptureMode === 'function' ? getDefaultCaptureMode() : 'mic-and-desktop';
      void startRecording(mode);
    } else {
      void stopRecording();
    }
  }
}

function applyKeyboardShortcutDiscovery() {
  const platform = getRendererPlatform();
  const displays = {
    'goto-record': getKeyboardShortcutDisplay('goto-record', { platform }),
    'goto-history': getKeyboardShortcutDisplay('goto-history', { platform }),
    'goto-chat': getKeyboardShortcutDisplay('goto-chat', { platform }),
    'goto-settings': getKeyboardShortcutDisplay('goto-settings', { platform }),
    'start-recording': getKeyboardShortcutDisplay('start-recording', { platform }),
    'stop-recording': getKeyboardShortcutDisplay('stop-recording', { platform }),
    'focus-history-search': getKeyboardShortcutDisplay('focus-history-search', { platform }),
  };
  const railRecord = document.querySelector('.rail-btn[data-tab="record"]');
  if (railRecord) {
    railRecord.setAttribute('aria-keyshortcuts', getKeyboardShortcutAria('goto-record', { platform }));
    railRecord.title = `Record page (${displays['goto-record']})`;
  }
  const railHistory = document.querySelector('.rail-btn[data-tab="history"]');
  if (railHistory) {
    railHistory.setAttribute('aria-keyshortcuts', getKeyboardShortcutAria('goto-history', { platform }));
    railHistory.title = `History (${displays['goto-history']})`;
  }
  const railChat = document.querySelector('.rail-btn[data-tab="chat"]');
  if (railChat) {
    railChat.setAttribute('aria-keyshortcuts', getKeyboardShortcutAria('goto-chat', { platform }));
    railChat.title = `Chat (${displays['goto-chat']})`;
  }
  const railSettings = document.querySelector('.rail-btn[data-tab="settings"]');
  if (railSettings) {
    railSettings.setAttribute('aria-keyshortcuts', getKeyboardShortcutAria('goto-settings', { platform }));
    railSettings.title = `Settings (${displays['goto-settings']})`;
  }
  if (recordBtn) {
    const startDisplay = displays['start-recording'];
    const stopDisplay = displays['stop-recording'];
    recordBtn.setAttribute('aria-keyshortcuts', `${getKeyboardShortcutAria('start-recording', { platform })} ${getKeyboardShortcutAria('stop-recording', { platform })}`);
    recordBtn.title = `Start Recording (${startDisplay}) / Stop (${stopDisplay})`;
  }
  const searchInput = document.getElementById('meeting-search');
  if (searchInput) {
    searchInput.setAttribute('aria-keyshortcuts', getKeyboardShortcutAria('focus-history-search', { platform }));
  }
  const searchShortcutHint = document.getElementById('meeting-search-shortcut-hint');
  if (searchShortcutHint) {
    searchShortcutHint.textContent = platform === 'darwin' ? '⌘F' : 'Ctrl+F';
  }
  const shortcutsTable = document.getElementById('keyboard-shortcuts-table');
  if (shortcutsTable && typeof getKeyboardShortcutBindings === 'function') {
    const bindings = getKeyboardShortcutBindings({ platform });
    if (Array.isArray(bindings) && bindings.length > 0) {
      shortcutsTable.replaceChildren();
      for (const binding of bindings) {
        const row = document.createElement('div');
        row.className = 'info-row';
        row.setAttribute('role', 'row');
        const label = document.createElement('span');
        label.className = 'info-label';
        label.setAttribute('role', 'cell');
        label.textContent = binding.label;
        const value = document.createElement('span');
        value.className = 'info-value';
        value.setAttribute('role', 'cell');
        value.setAttribute('data-shortcut-display', binding.action);
        value.textContent = binding.display;
        row.append(label, value);
        shortcutsTable.appendChild(row);
      }
    }
  }
  document.querySelectorAll('[data-shortcut-display]').forEach((el) => {
    const action = el.getAttribute('data-shortcut-display');
    if (action && displays[action]) {
      el.textContent = displays[action];
    }
  });
  const note = document.getElementById('keyboard-shortcuts-note');
  if (note) {
    note.textContent = 'Works while AvaNevis is focused. Start Recording captures mic and desktop audio; use its dropdown menu for single-source modes.';
  }
}

function setupKeyboardShortcuts() {
  if (setupKeyboardShortcuts._bound) {
    return;
  }
  setupKeyboardShortcuts._bound = true;
  document.addEventListener('keydown', handleKeyboardShortcut);
  applyKeyboardShortcutDiscovery();
  document.querySelectorAll('.settings-subnav a[href^="#"]').forEach((link) => {
    link.addEventListener('click', (event) => {
      const targetId = link.getAttribute('href').slice(1);
      const section = document.getElementById(targetId);
      if (!section) {
        return;
      }
      event.preventDefault();
      activateTab('settings');
      section.scrollIntoView({ block: 'start', behavior: getPreferredScrollBehavior() });
      const heading = section.querySelector('h3');
      if (heading) {
        if (!heading.hasAttribute('tabindex')) {
          heading.setAttribute('tabindex', '-1');
        }
        heading.focus({ preventScroll: true });
      }
    });
  });
}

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
let currentMeetingTranscriptGate = { available: true, state: 'available', reason: '', summaryMessage: '' };

function updateTranscriptActions(meeting, { loaded = true } = {}) {
  const audioOnly = isAudioOnlyMeeting(meeting) || audioOnlyTranscriptionsInFlight.has(String(meeting?.id || ''));
  currentMeetingTranscriptGate = getTranscriptActionGate(meeting, {
    loaded,
    retryAvailable: !isMeetingTranscriptionRetryable(meeting) || resolveTranscriptionRetryAvailability(meeting).available,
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
      transcriptMessage: typeof currentMeetingTranscriptGate !== 'undefined' ? currentMeetingTranscriptGate.summaryMessage : '',
    })
    : 'No summary yet. Set up Summaries & Chat to generate a summary.';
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

/** The one active-engine state behind the Record banner and the Start prompt. */
function getParakeetRecordStatus() {
  const activeEngine = typeof transcriptionEnginePreferences !== 'undefined'
    && transcriptionEnginePreferences
    && transcriptionEnginePreferences.activeEngine === 'qwen3-asr'
    ? 'qwen3-asr'
    : 'parakeet';
  if (activeEngine === 'qwen3-asr') {
    const modelId = transcriptionEnginePreferences?.qwen3Asr?.modelId || 'qwen3-asr-0.6b';
    const models = Array.isArray(qwenEngineStatus?.models) ? qwenEngineStatus.models : [];
    const activeModel = models.find((entry) => entry && entry.id === modelId) || null;
    if (activeModel && activeModel.ready) {
      return { status: 'ready', installed: true, engine: 'qwen3-asr', modelId };
    }
    if (qwenEngineOperation === 'install' || qwenEngineOperation === 'repair') {
      return { status: 'downloading', installed: Boolean(activeModel?.installed), engine: 'qwen3-asr', modelId };
    }
  }
  return resolveParakeetRecordStatus(parakeetEngineStatus, getParakeetOperation());
}

function updateHomeAiAddonCTA(aiStatus) {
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
  const prompt = bannerSelector
    ? bannerSelector({
      parakeetStatus: getParakeetRecordStatus(),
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
      actionBtn.textContent = prompt.buttonLabel || 'Set up Parakeet';
    }
    parakeetBanner.dataset.focusRepair = prompt.focusRepair ? 'true' : 'false';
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
    if (message) {
      if (diarization && diarization.status === 'error') {
        message.textContent = prompt.message;
      } else if (progressError && aiAddonDownloadState.diarization.message) {
        message.textContent = aiAddonDownloadState.diarization.message;
      } else {
        message.textContent = prompt.message;
      }
    }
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
      if (typeof openSettingsAtTranscription === 'function') {
        openSettingsAtTranscription({ focusRepair: banner?.dataset?.focusRepair === 'true' });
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
    cta.addEventListener('click', openSettingsAtAiAddons);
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

function closeInlineTitleEditor({ headingId, editBtnId, formId, editBtnDisplay = '' }) {
  const heading = document.getElementById(headingId);
  const editBtn = document.getElementById(editBtnId);
  const form = document.getElementById(formId);

  if (form) form.style.display = 'none';
  if (heading) heading.style.display = '';
  if (editBtn) editBtn.style.display = editBtnDisplay;
}

function isHistoryTitleEditorOpen() {
  const form = document.getElementById('meeting-title-edit-form');
  return Boolean(form && form.style.display === 'flex');
}

function focusActivityRenameInput({ select = false } = {}) {
  if (!activityRenameMeetingId || !activityListEl) {
    return;
  }
  const selector = `.activity-row[data-meeting-id="${CSS.escape(activityRenameMeetingId)}"] .activity-rename-input`;
  const input = activityListEl.querySelector(selector);
  if (!input) {
    return;
  }
  input.focus({ preventScroll: true });
  if (select) {
    input.select();
  }
}

function restoreInlineTitleEditorFocus() {
  const historyInput = document.getElementById('meeting-title-input');
  if (
    historyInput
    && shouldRestoreInlineEditorFocus({
      editorOpen: isHistoryTitleEditorOpen(),
      activeElement: document.activeElement,
      isEditorControl: document.activeElement === historyInput,
      doc: document,
    })
  ) {
    historyInput.focus({ preventScroll: true });
  }
}

// Settings persistence
const SETTINGS_KEY = 'avanevis-settings';

// Load settings from localStorage
function loadSettings() {
  try {
    const saved = localStorage.getItem(SETTINGS_KEY);
    return saved ? JSON.parse(saved) : {};
  } catch (error) {
    console.error('Failed to load settings:', error);
    return {};
  }
}

// Save settings to localStorage
function saveSettings(settings) {
  try {
    const current = loadSettings();
    const updated = { ...current, ...settings };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(updated));
  } catch (error) {
    console.error('Failed to save settings:', error);
  }
}

function saveTranscriptionEnginePreferences(preferences) {
  // Remove the retired flat fields as part of the one-time settings migration.
  saveSettings({ ...preferences, language: undefined, modelSize: undefined });
}

function snapshotTranscriptionSelection() {
  return snapshotEngineSelection(transcriptionEnginePreferences);
}

function reportUnsupportedTranscriptionSelection(validation) {
  const message = (validation && validation.message)
    || 'Choose Auto-detect or one of the 25 languages Parakeet v3 supports.';
  addLog(`Error: ${message}`, 'error');
  setTranscriptMessage(message, true);
}

function persistTranscriptionEnginePreferences(updates = {}) {
  transcriptionEnginePreferences = updateTranscriptionEnginePreferences(
    transcriptionEnginePreferences,
    updates,
  );
  saveTranscriptionEnginePreferences(transcriptionEnginePreferences);
  syncTranscriptionLanguageControls();
  renderTranscriptionEngineSettings();
  return transcriptionEnginePreferences;
}

// Fill a <select> with Auto-detect + the active engine's supported languages
// (one list for Record, import, onboarding, and Settings) and select the value.
function populateTranscriptionLanguageSelect(select, value, engine = null) {
  if (!select) return;
  const activeEngine = engine
    || (typeof transcriptionEnginePreferences !== 'undefined' && transcriptionEnginePreferences?.activeEngine)
    || 'parakeet';
  if (select.dataset?.languageOptions !== activeEngine) {
    const options = buildTranscriptionLanguageOptions(activeEngine).map((entry) => {
      const option = document.createElement('option');
      option.value = entry.value;
      option.textContent = entry.label;
      return option;
    });
    select.replaceChildren(...options);
    if (select.dataset) select.dataset.languageOptions = activeEngine;
  }
  select.value = isSupportedTranscriptionLanguage(value, activeEngine) && value ? value : 'auto';
}

function syncTranscriptionLanguageControls() {
  const activeEngine = transcriptionEnginePreferences?.activeEngine || 'parakeet';
  const language = transcriptionEnginePreferences.transcriptionLanguage || 'auto';
  populateTranscriptionLanguageSelect(languageSelect, language, activeEngine);
  if (languageSelect) {
    languageSelect.title = activeEngine === 'qwen3-asr'
      ? 'Choose the main spoken language or use Auto-detect for mixed-language audio.'
      : 'The spoken language is detected automatically. Your selection only labels the recording.';
  }
  const hasDoc = typeof document !== 'undefined' && typeof document.getElementById === 'function';
  const settingsLangSelect = hasDoc ? document.getElementById('settings-default-language') : null;
  populateTranscriptionLanguageSelect(settingsLangSelect, language, activeEngine);
  const settingsLangHint = hasDoc ? document.getElementById('settings-default-language-hint') : null;
  if (settingsLangHint) {
    settingsLangHint.textContent = activeEngine === 'qwen3-asr'
      ? 'Choose the main spoken language or use Auto-detect for mixed-language audio.'
      : 'Parakeet detects the language automatically. Saved as a label on new recordings and imports. Synced with Record.';
  }
  const importLangSelect = hasDoc ? document.getElementById('import-audio-language') : null;
  if (importLangSelect) {
    populateTranscriptionLanguageSelect(importLangSelect, importLangSelect.value || language, activeEngine);
  }
  const onboardingLangSelect = hasDoc ? document.getElementById('onboarding-language-select') : null;
  if (onboardingLangSelect && !(typeof onboardingWizardOpen !== 'undefined' && onboardingWizardOpen)) {
    populateTranscriptionLanguageSelect(onboardingLangSelect, language, activeEngine);
  }
  const vocabField = hasDoc ? document.getElementById('qwen-vocabulary-field') : null;
  if (vocabField) {
    vocabField.hidden = activeEngine !== 'qwen3-asr';
  }
  const vocabInput = hasDoc ? document.getElementById('qwen-custom-vocabulary') : null;
  const vocabCount = hasDoc ? document.getElementById('qwen-vocabulary-count') : null;
  const vocabValue = typeof transcriptionEnginePreferences?.qwen3Asr?.contextTerms === 'string'
    ? transcriptionEnginePreferences.qwen3Asr.contextTerms
    : '';
  const maxChars = typeof QWEN3_ASR_MAX_CONTEXT_CHARS === 'number' ? QWEN3_ASR_MAX_CONTEXT_CHARS : 1000;
  if (vocabInput && document.activeElement !== vocabInput) {
    vocabInput.value = vocabValue;
  }
  if (vocabCount) {
    vocabCount.textContent = `${Array.from(vocabInput ? vocabInput.value : vocabValue).length} / ${maxChars}`;
  }
}

// Load the saved transcription preferences once at startup, migrating them
// when needed, and show them in the Record and Settings language pickers.
function loadTranscriptionPreferences() {
  const enginePreferences = normalizeTranscriptionEnginePreferences(loadSettings());
  transcriptionEnginePreferences = enginePreferences.preferences;
  if (enginePreferences.shouldPersist) {
    saveTranscriptionEnginePreferences(transcriptionEnginePreferences);
  }
  if (enginePreferences.languageMigrated) {
    // Decision T2: a saved language Parakeet v3 cannot transcribe becomes
    // Auto-detect once; the legacy Whisper fields are left as they are.
    addLog(
      `${getTranscriptionLanguageLabel(enginePreferences.previousLanguage)} is not supported by Parakeet v3. The default transcription language is now Auto-detect.`,
      'warning',
    );
  }
  syncTranscriptionLanguageControls();
  renderTranscriptionEngineSettings();
  return transcriptionEnginePreferences;
}

function syncDeviceSelectTitle(selectEl) {
  if (!selectEl || !selectEl.options) {
    return;
  }
  const selected = selectEl.selectedIndex >= 0 ? selectEl.options[selectEl.selectedIndex] : null;
  selectEl.title = selected ? String(selected.textContent || '').trim() : '';
}

// Apply saved settings to UI controls
function applySavedSettings(devices = {}, hostFamily = 'unknown') {
  const settings = loadSettings();

  micSelect.value = resolveInitialDeviceSelection({
    savedId: settings.micId,
    defaultId: devices.defaults?.default_input,
    devices: devices.inputs,
  });
  syncDeviceSelectTitle(micSelect);
  desktopSelect.value = resolveInitialDesktopSelection({
    savedId: settings.desktopId,
    defaultId: devices.defaults?.default_output,
    devices: decorateDesktopDevices(devices.loopbacks, hostFamily),
    hostFamily,
  });
  syncDeviceSelectTitle(desktopSelect);

  syncTranscriptionLanguageControls();
  renderTranscriptionEngineSettings();

  const summaryProfileSelect = document.getElementById('summary-profile-select');
  if (summaryProfileSelect && settings.summaryProfile) {
    summaryProfileSelect.value = settings.summaryProfile;
  }
}

// Initialize app with first-time setup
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
  statusText.textContent = 'Initializing…';

  try {
    if (typeof getCachedDistributionMode === 'function') {
      void getCachedDistributionMode().then((mode) => {
        applySponsorsLinkVisibility(mode);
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
      updateLoading('Ready!');
      loadingScreen.classList.add('hidden');
      setTimeout(() => loadingScreen.remove(), 300);
    }

    // Step 2: Wait for audio system warm-up (while UI is visible)
    addLog('Initializing audio system…');
    statusText.textContent = 'Initializing audio…';
    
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

    // Step 4: Load meeting history + Activity queue snapshot
    await loadMeetingHistory({ scan: true });
    if (typeof window.electronAPI.getTranscriptionQueueState === 'function') {
      try {
        const queueState = await window.electronAPI.getTranscriptionQueueState();
        applyTranscriptionQueueState(queueState);
      } catch (queueError) {
        console.warn('Could not load transcription queue state:', queueError);
        renderActivityList();
      }
    } else {
      renderActivityList();
    }

    if (startupCudaCheckPromise) {
      await startupCudaCheckPromise;
      startupCudaCheckPromise = null;
    } else {
      await refreshHomePrompts();
    }
    await refreshHomeAiAddonPrompt();
    if (typeof openOnboardingWizardAfterDeviceCheck === 'function') {
      void openOnboardingWizardAfterDeviceCheck();
    }

    if (recordingState === 'idle' && recordingHydrated) {
      addLog('Ready to record!');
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
  try {
    addLog('Loading audio devices…');
    const devices = await window.electronAPI.getAudioDevices(refresh ? { refresh: true } : undefined);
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

    // Cache the current default input ID (string-normalized, preserving "0" and opaque Linux IDs).
    lastDefaultInputId = normalizeDefaultInputId(devices.defaults?.default_input);

    // Populate microphone dropdown with raw device name & default identity on each option
    populateSelect(micSelect, 'Select microphone…', devices.inputs, { defaultId: lastDefaultInputId });
    populateSelect(
      desktopSelect,
      'Select desktop audio…',
      decorateDesktopDevices(devices.loopbacks, hostFamily),
    );

    addLog(`Found ${devices.inputs.length} microphones and ${devices.loopbacks.length} loopback devices`);

    // Restore a persisted choice when present; otherwise initialize from the
    // host default only if that exact device is available in this refresh.
    applySavedSettings(devices, hostFamily);
    if (typeof updateMicPreflightControlsVisibility === 'function') {
      updateMicPreflightControlsVisibility();
    }
    if (typeof syncOnboardingAudioDevices === 'function') {
      syncOnboardingAudioDevices();
    }
  } catch (error) {
    console.error('Failed to load devices:', error);
    addLog(`Error: ${error.message}`, 'error');
  }
}

// Load meeting history
async function loadMeetingHistory({ scan = false, fromQueueEvent = false } = {}) {
  const canTrackQueueRefresh = typeof inFlightQueueHistoryRefreshPromise !== 'undefined';
  if (!scan && !fromQueueEvent && canTrackQueueRefresh && inFlightQueueHistoryRefreshPromise) {
    return inFlightQueueHistoryRefreshPromise;
  }
  if (canTrackQueueRefresh && (scan || fromQueueEvent)) {
    inFlightQueueHistoryRefreshPromise = null;
  }

  const run = (async () => {
    if (scan) {
      try {
        const scanResult = await window.electronAPI.scanRecordings();
        if (scanResult.added > 0) {
          addLog(`Found ${scanResult.added} recording(s) not in database`);
        }
      } catch (scanError) {
        console.warn('Scan failed:', scanError);
      }
    }

    const requestEpoch = ++meetingHistoryRequestEpoch;
    try {
      const loadedMeetings = await window.electronAPI.listMeetings();
      if (requestEpoch !== meetingHistoryRequestEpoch) return;
      meetings = loadedMeetings;
      if (meetingSearchQueryNormalized) {
        void runHistorySearch(meetingSearchQuery);
      } else {
        renderMeetingList();
      }
      renderActivityList();
      const emptyDetail = document.getElementById('meeting-details-empty');
      if (!currentMeetingId && emptyDetail) emptyDetail.style.display = meetings.length ? 'flex' : 'none';
    } catch (error) {
      if (requestEpoch !== meetingHistoryRequestEpoch) return;
      console.error('Failed to load meeting history:', error);
      setPlaceholder(meetingList, 'Could not load recordings. Refresh to try again.');
      renderActivityList();
      return;
    }
  })();

  if (fromQueueEvent && canTrackQueueRefresh) {
    inFlightQueueHistoryRefreshPromise = run;
    run.finally(() => {
      if (inFlightQueueHistoryRefreshPromise === run) {
        inFlightQueueHistoryRefreshPromise = null;
      }
    });
  }

  return run;
}

function applyTagPillView(btn, labelEl, rawTag, { untaggedLabel = 'Add tag' } = {}) {
  if (!btn || !labelEl) return;
  const meta = getTagMeta(rawTag);
  if (meta) {
    btn.classList.remove('is-untagged');
    btn.dataset.tag = meta.slug;
    labelEl.textContent = meta.label;
    btn.title = `Tag: ${meta.label}`;
  } else {
    btn.classList.add('is-untagged');
    delete btn.dataset.tag;
    labelEl.textContent = untaggedLabel;
    btn.title = 'Add a recording tag';
  }
}

function closeActiveTagPopover({ restoreFocus = false } = {}) {
  if (!activeOpenTagPopover) return;
  const { triggerBtn, popoverEl } = activeOpenTagPopover;
  activeOpenTagPopover = null;
  if (popoverEl) popoverEl.hidden = true;
  if (triggerBtn) {
    triggerBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus && triggerBtn.isConnected) {
      triggerBtn.focus({ preventScroll: true });
    }
  }
}

function toggleTagPickerPopover({ triggerBtn, popoverEl, currentTag = null, rightAlign = false, activityMeetingId = null, onSelect }) {
  if (!triggerBtn || !popoverEl) return;
  if (activeOpenTagPopover && activeOpenTagPopover.popoverEl === popoverEl && !popoverEl.hidden) {
    closeActiveTagPopover({ restoreFocus: false });
    return;
  }
  closeActiveTagPopover({ restoreFocus: false });

  clearElement(popoverEl);
  popoverEl.classList.toggle('is-right-aligned', Boolean(rightAlign));

  const optionButtons = [];
  for (const tag of RECORDING_TAGS) {
    const opt = document.createElement('button');
    opt.type = 'button';
    opt.className = 'recording-tag-option';
    opt.dataset.tag = tag.slug;
    opt.setAttribute('role', 'option');
    const selected = currentTag === tag.slug;
    opt.classList.toggle('is-selected', selected);
    opt.setAttribute('aria-selected', String(selected));
    const dot = document.createElement('span');
    dot.className = 'recording-tag-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'recording-tag-option-label';
    text.textContent = tag.label;
    opt.append(dot, text);
    opt.addEventListener('click', (event) => {
      event.stopPropagation();
      closeActiveTagPopover({ restoreFocus: true });
      void Promise.resolve(onSelect(tag.slug));
    });
    popoverEl.appendChild(opt);
    optionButtons.push(opt);
  }

  if (currentTag) {
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'recording-tag-clear-btn';
    clearBtn.setAttribute('role', 'option');
    clearBtn.setAttribute('aria-selected', 'false');
    clearBtn.textContent = 'Clear tag';
    clearBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      closeActiveTagPopover({ restoreFocus: true });
      void Promise.resolve(onSelect(null));
    });
    popoverEl.appendChild(clearBtn);
    optionButtons.push(clearBtn);
  }

  popoverEl.onkeydown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeActiveTagPopover({ restoreFocus: true });
      return;
    }
    const idx = optionButtons.indexOf(document.activeElement);
    if (!optionButtons.length) return;
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % optionButtons.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + optionButtons.length) % optionButtons.length;
    else if (event.key === 'ArrowDown') nextIdx = Math.min(optionButtons.length - 1, idx < 0 ? 0 : idx + 2);
    else if (event.key === 'ArrowUp') nextIdx = Math.max(0, idx < 0 ? 0 : idx - 2);
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = optionButtons.length - 1;
    if (nextIdx >= 0) {
      event.preventDefault();
      optionButtons[nextIdx]?.focus({ preventScroll: true });
    }
  };

  popoverEl.hidden = false;
  triggerBtn.setAttribute('aria-expanded', 'true');
  activeOpenTagPopover = { triggerBtn, popoverEl, activityMeetingId };
  const positionPopover = () => {
    if (activeOpenTagPopover?.popoverEl !== popoverEl) return;
    const trigger = triggerBtn.getBoundingClientRect();
    const popup = popoverEl.getBoundingClientRect();
    const left = rightAlign ? trigger.right - popup.width : trigger.left;
    const below = trigger.bottom + 6;
    const top = below + popup.height <= window.innerHeight - 12 ? below : trigger.top - popup.height - 6;
    popoverEl.style.left = `${Math.max(12, Math.min(left, window.innerWidth - popup.width - 12))}px`;
    popoverEl.style.top = `${Math.max(12, Math.min(top, window.innerHeight - popup.height - 12))}px`;
  };
  positionPopover();
  requestAnimationFrame(positionPopover);
  const initialFocus = optionButtons.find((btn) => btn.classList.contains('is-selected')) || optionButtons[0];
  requestAnimationFrame(() => {
    if (activeOpenTagPopover?.popoverEl === popoverEl && initialFocus?.isConnected) {
      initialFocus.focus({ preventScroll: true });
    }
  });
}

function renderRecordingTagControl() {
  const btn = document.getElementById('recording-tag-btn');
  const label = document.getElementById('recording-tag-btn-label');
  applyTagPillView(btn, label, selectedRecordingTag, { untaggedLabel: 'Add tag' });
}

function renderHistoryTagFilterBar(focusedTag) {
  const bar = document.getElementById('history-tag-filter-bar');
  if (!bar) return;

  const used = getUsedRecordingTags(meetings);
  if (activeHistoryTagFilter && !used.some((entry) => entry.slug === activeHistoryTagFilter)) {
    activeHistoryTagFilter = null;
  }

  if (used.length === 0) {
    bar.hidden = true;
    clearElement(bar);
    return;
  }

  if (focusedTag === undefined && bar.contains(document.activeElement)) {
    focusedTag = document.activeElement.dataset.tag;
  }
  bar.hidden = false;
  clearElement(bar);

  const applyFilter = (tag, triggerTag) => {
    activeHistoryTagFilter = tag;
    renderHistoryTagFilterBar(triggerTag);
    if (normalizeHistorySearchQuery(meetingSearchQuery)) {
      clearTimeout(meetingSearchDebounceTimer);
      meetingSearchDebounceTimer = null;
      void runHistorySearch(meetingSearchQuery);
    } else {
      renderMeetingList();
    }
  };

  const allChip = document.createElement('button');
  allChip.type = 'button';
  allChip.className = 'history-tag-filter-chip';
  allChip.dataset.tag = '';
  allChip.classList.toggle('is-active', !activeHistoryTagFilter);
  allChip.setAttribute('aria-pressed', String(!activeHistoryTagFilter));
  allChip.textContent = 'All';
  allChip.addEventListener('click', () => applyFilter(null, ''));
  bar.appendChild(allChip);

  let focusTarget = allChip;
  for (const tag of used) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'history-tag-filter-chip';
    chip.dataset.tag = tag.slug;
    const isActive = activeHistoryTagFilter === tag.slug;
    chip.classList.toggle('is-active', isActive);
    chip.setAttribute('aria-pressed', String(isActive));
    const dot = document.createElement('span');
    dot.className = 'recording-tag-dot';
    dot.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.textContent = tag.shortLabel;
    chip.append(dot, text);
    chip.addEventListener('click', () => applyFilter(isActive ? null : tag.slug, tag.slug));
    bar.appendChild(chip);
    if (focusedTag === tag.slug) focusTarget = chip;
  }
  if (focusedTag !== undefined) focusTarget.focus();
}

function updateSummaryTagMismatchBanner(meeting) {
  const banner = document.getElementById('summary-tag-mismatch-banner');
  const textEl = document.getElementById('summary-tag-mismatch-text');
  const regenBtn = document.getElementById('summary-tag-mismatch-regenerate');
  if (!banner || !textEl || !regenBtn) return;

  const displayedSummary = document.getElementById('meeting-summary')?.dataset.markdown || '';
  const mismatch = getSummaryTagMismatch(
    meeting && typeof meeting.summary !== 'string'
      ? { ...meeting, summary: displayedSummary }
      : meeting,
  );
  const namesChanged = Boolean((meeting?.summary || displayedSummary)
    && haveSummarySpeakerNamesChanged(meeting, meeting?.speakerNamesHash));
  if (!mismatch && !namesChanged) {
    banner.hidden = true;
    return;
  }

  textEl.textContent = [
    mismatch && `Tag changed to ${mismatch.currentLabel}.`,
    namesChanged && 'Speaker names changed since this summary was generated.',
  ].filter(Boolean).join(' ');
  regenBtn.textContent = mismatch ? `Regenerate with ${mismatch.currentLabel} format` : 'Regenerate with current names';
  banner.hidden = false;
}

async function commitMeetingTagChange(meetingId, nextTag) {
  const targetId = String(meetingId || '');
  if (!targetId) return;
  const version = (meetingTagMutationVersions.get(targetId) || 0) + 1;
  meetingTagMutationVersions.set(targetId, version);
  try {
    const updated = await window.electronAPI.updateMeeting(targetId, { tag: nextTag });
    if (meetingTagMutationVersions.get(targetId) !== version) return;
    if (typeof invalidateMeetingDetailCache === 'function') {
      invalidateMeetingDetailCache(targetId);
    }
    if (typeof clearInFlightQueueHistoryRefresh === 'function') {
      clearInFlightQueueHistoryRefresh();
    }
    const resolvedTag = updated ? normalizeTag(updated.tag) : normalizeTag(nextTag);
    const idx = findMeetingIndexById(targetId);
    const merged = { ...(idx !== -1 ? meetings[idx] : {}), ...updated, tag: resolvedTag };
    if (idx !== -1) meetings[idx] = merged;
    if (currentRecordingMeeting && meetingIdsEqual(currentRecordingMeeting.id, targetId)) {
      currentRecordingMeeting = { ...currentRecordingMeeting, ...updated, tag: resolvedTag };
    }
    if (meetingIdsEqual(currentMeetingId, targetId)) {
      applyTagPillView(document.getElementById('meeting-tag-btn'), document.getElementById('meeting-tag-btn-label'), resolvedTag);
      updateSummaryTagMismatchBanner(merged);
    }
    renderHistoryTagFilterBar();
    renderMeetingList();
    renderActivityList();
    if (meetingSearchQueryNormalized || meetingSearchDebounceTimer) {
      clearTimeout(meetingSearchDebounceTimer);
      meetingSearchDebounceTimer = null;
      void runHistorySearch(meetingSearchQuery);
    }
    if (chatState.popoverOpen) renderScopePopover();
  } catch (error) {
    if (meetingTagMutationVersions.get(targetId) !== version) return;
    console.error('Failed to update recording tag:', error);
    showAppToast(`Could not update tag: ${error.message}`, 'error');
  }
}

async function runHistorySearch(rawQuery) {
  const normalized = normalizeHistorySearchQuery(rawQuery);
  meetingSearchQuery = rawQuery || '';
  meetingSearchQueryNormalized = normalized.toLowerCase();
  const epoch = ++meetingSearchEpoch;

  if (!normalized) {
    meetingSearchResults = null;
    renderMeetingList();
    return;
  }

  try {
    if (window.electronAPI && typeof window.electronAPI.searchHistory === 'function') {
      const response = await window.electronAPI.searchHistory({
        query: normalized,
        limit: 50,
        maxMatches: 3,
        ...(activeHistoryTagFilter ? { tags: [activeHistoryTagFilter] } : {}),
      });
      if (epoch !== meetingSearchEpoch) {
        return;
      }
      meetingSearchResults = Array.isArray(response && response.meetings)
        ? response.meetings
        : [];
      renderMeetingList();
      return;
    }
  } catch (error) {
    console.warn('History search failed, falling back to title filter:', error);
  }

  if (epoch !== meetingSearchEpoch) {
    return;
  }
  meetingSearchResults = null;
  renderMeetingList();
}

// Render meeting list
function renderMeetingList() {
  renderHistoryTagFilterBar();
  const query = meetingSearchQueryNormalized;
  const filtered = !query
    ? filterMeetingsByTag(meetings, activeHistoryTagFilter)
    : (Array.isArray(meetingSearchResults)
      ? mergeSearchResultsWithMeetings(meetings, { meetings: meetingSearchResults }, { tag: activeHistoryTagFilter })
      : fallbackFilterMeetingsByTitle(meetings, query, { tag: activeHistoryTagFilter }));

  if (filtered.length === 0) {
    if (meetings.length === 0) {
      clearElement(meetingList);
      const wrap = document.createElement('div');
      wrap.className = 'history-empty-state';
      const msg = document.createElement('p');
      msg.className = 'placeholder';
      msg.textContent = 'No recordings yet. Record audio or import a file.';
      const importBtn = document.createElement('button');
      importBtn.type = 'button';
      importBtn.className = 'btn btn-small btn-secondary';
      importBtn.textContent = 'Import audio';
      importBtn.title = 'Import audio… (MP3, WAV, Opus)';
      importBtn.addEventListener('click', () => {
        if (typeof triggerAudioImportFromUi === 'function') {
          triggerAudioImportFromUi(importBtn);
        } else {
          document.getElementById('import-audio-button')?.click();
        }
      });
      const hint = document.createElement('p');
      hint.className = 'history-empty-formats';
      hint.textContent = 'MP3, WAV, Opus';
      wrap.append(msg, importBtn, hint);
      meetingList.appendChild(wrap);
    } else {
      setPlaceholder(meetingList, 'No matching recordings');
    }
    updateSelectionToolbar();
    restoreInlineTitleEditorFocus();
    return;
  }

  clearElement(meetingList);

  // Defense-in-depth: Track rendered IDs to skip duplicates from backend
  const renderedIds = new Set();
  const fragment = document.createDocumentFragment();

  filtered.forEach((meeting) => {
    if (renderedIds.has(meeting.id)) {
      console.warn(`Skipping duplicate meeting ID in render: ${meeting.id}`);
      return;
    }
    renderedIds.add(meeting.id);

    const item = createMeetingListItem(meeting);
    if (checkedMeetingIds.has(String(meeting.id))) {
      item.classList.add('checked');
      const cb = item.querySelector('.meeting-checkbox');
      if (cb) {
        cb.classList.add('checked');
        cb.setAttribute('aria-checked', 'true');
      }
    }
    if (currentMeetingId !== null && String(currentMeetingId) === String(meeting.id)) {
      item.classList.add('selected');
    }
    fragment.appendChild(item);
  });

  meetingList.appendChild(fragment);

  updateSelectionToolbar();
  restoreInlineTitleEditorFocus();
}

// ---- Multi-select state for meetings ----
function toggleMeetingChecked(meetingId) {
  const id = String(meetingId);
  if (checkedMeetingIds.has(id)) {
    checkedMeetingIds.delete(id);
  } else {
    checkedMeetingIds.add(id);
  }

  const item = meetingList.querySelector(`.meeting-item[data-id="${CSS.escape(id)}"]`);
  if (item) {
    const isChecked = checkedMeetingIds.has(id);
    item.classList.toggle('checked', isChecked);
    const cb = item.querySelector('.meeting-checkbox');
    if (cb) {
      cb.classList.toggle('checked', isChecked);
      cb.setAttribute('aria-checked', String(isChecked));
    }
  }

  updateSelectionToolbar();
}

function clearMeetingSelection() {
  checkedMeetingIds.clear();
  meetingList.querySelectorAll('.meeting-item.checked').forEach((el) => {
    el.classList.remove('checked');
    const cb = el.querySelector('.meeting-checkbox');
    if (cb) {
      cb.classList.remove('checked');
      cb.setAttribute('aria-checked', 'false');
    }
  });
  updateSelectionToolbar();
}

function updateSelectionToolbar() {
  const toolbar = document.getElementById('selection-toolbar');
  const countEl = document.getElementById('selection-count-text');
  if (!toolbar || !countEl) return;

  const count = checkedMeetingIds.size;
  toolbar.classList.toggle('visible', count > 0);
  meetingList.classList.toggle('selection-mode', count > 0);
  countEl.textContent = `${count} selected`;
}

async function deleteCheckedMeetings() {
  if (checkedMeetingIds.size === 0) return;

  const ids = [...checkedMeetingIds];
  const confirmMsg = ids.length === 1
    ? 'Delete the selected recording? This cannot be undone.'
    : `Delete ${ids.length} selected recordings? This cannot be undone.`;
  if (!confirm(confirmMsg)) return;

  // Release audio player file lock if a checked meeting is currently playing
  const audioPlayer = document.getElementById('audio-player');
  if (audioPlayer && audioPlayer.src) {
    audioPlayer.pause();
    audioPlayer.removeAttribute('src');
    audioPlayer.load();
    if (typeof window.__resetCustomAudioPlayer === 'function') {
      window.__resetCustomAudioPlayer();
    }
  }

  await new Promise((resolve) => setTimeout(resolve, 300));

  const failures = [];
  for (const id of ids) {
    try {
      await window.electronAPI.deleteMeeting(id);
    } catch (error) {
      console.error(`Failed to delete meeting ${id}:`, error);
      failures.push({ id, message: error.message });
    }
  }

  if (currentMeetingId && ids.includes(String(currentMeetingId))) {
    meetingDetails.style.display = 'none';
    document.getElementById('meeting-details-empty').style.display = 'flex';
    currentMeetingId = null;
    clearHistorySpeakers();
  }

  meetings = meetings.filter((m) => !ids.includes(String(m.id)));
  if (typeof invalidateMeetingDetailCache === 'function') {
    ids.forEach((id) => invalidateMeetingDetailCache(id));
  }
  if (typeof clearInFlightQueueHistoryRefresh === 'function') {
    clearInFlightQueueHistoryRefresh();
  }
  checkedMeetingIds.clear();
  renderMeetingList();

  await loadMeetingHistory();

  if (failures.length === 0) {
    addLog(`Deleted ${ids.length} recording${ids.length === 1 ? '' : 's'}.`);
  } else {
    addLog(
      `Deleted ${ids.length - failures.length} of ${ids.length} recordings (${failures.length} failed).`,
      'error',
    );
    alert(`Some recordings could not be deleted:\n\n${failures.map((f) => `- ${f.id}: ${f.message}`).join('\n')}`);
  }
}

// In the narrow layout the detail pane sits below the list, so opening a recording scrolls to it.
function revealMeetingDetails() {
  const listRect = meetingList.getBoundingClientRect();
  if (meetingDetails.getBoundingClientRect().top >= listRect.bottom) {
    meetingDetails.scrollIntoView({ block: 'start', behavior: getPreferredScrollBehavior() });
  }
}

// Select meeting from history. `reveal` is only for a recording the user just opened; refreshes
// must not move the page.
async function selectMeeting(meetingId, { reveal = false } = {}) {
  const selectionEpoch = ++meetingSelectionRequestEpoch;
  const targetId = String(meetingId);
  const meeting = meetings.find((m) => String(m.id) === targetId);
  if (!meeting) {
    console.error(`Meeting not found: ${targetId}`);
    return;
  }

  if (shouldSkipMeetingReselect({
    currentMeetingId,
    nextMeetingId: targetId,
    titleEditorOpen: isHistoryTitleEditorOpen(),
  })) {
    if (reveal) revealMeetingDetails();
    return;
  }

  if (historySpeakers) {
    await historySpeakers.flushPendingSaves();
    if (selectionEpoch !== meetingSelectionRequestEpoch) return;
  }

  if (currentMeetingId !== null && String(currentMeetingId) !== targetId) {
    document.dispatchEvent(new Event('history-selection-changed'));
  }

  document.querySelectorAll('.meeting-item').forEach((item) => {
    item.classList.toggle('selected', item.dataset.id === targetId);
  });

  currentMeetingId = targetId;
  updateSummaryLanguageCaptions(meeting);

  // Show meeting details
  closeActiveTagPopover({ restoreFocus: false });
  document.getElementById('meeting-title').textContent = meeting.title;
  document.getElementById('meeting-date').textContent = formatDate(meeting.date);
  document.getElementById('meeting-duration').textContent = meeting.duration;
  applyTagPillView(
    document.getElementById('meeting-tag-btn'),
    document.getElementById('meeting-tag-btn-label'),
    meeting.tag,
  );
  closeInlineTitleEditor({
    headingId: 'meeting-title',
    editBtnId: 'meeting-title-edit',
    formId: 'meeting-title-edit-form',
  });

  setMeetingAudioSource(meeting.audioPath);

  // Show details panel immediately while transcript loads in the background
  document.getElementById('meeting-details-empty').style.display = 'none';
  meetingDetails.style.display = 'flex';
  if (reveal) revealMeetingDetails();

  const transcriptEl = document.getElementById('meeting-transcript');
  const retryBtn = document.getElementById('retry-transcription-btn');
  transcriptEl.classList.remove('markdown-body');
  clearHistorySpeakers();
  delete transcriptEl.dataset.markdown;
  clearElement(transcriptEl);
  renderSummaryMarkdown('');
  updateSummaryTagMismatchBanner(null);
  updateTranscriptActions(meeting, { loaded: false });
  applyHistoryRetryButtonState(retryBtn, meeting);
  activateHistoryDetailTab(activeHistoryDetailTab);
  const hasReadyPrefetch = typeof getFreshPrefetchedMeeting === 'function'
    && Boolean(getFreshPrefetchedMeeting(targetId, { consume: false }));
  if (!hasReadyPrefetch) {
    const loading = document.createElement('p');
    loading.className = 'placeholder';
    loading.textContent = 'Loading transcript…';
    transcriptEl.appendChild(loading);
  }
  await refreshMeetingDetails(targetId);
}

async function refreshMeetingDetails(targetId) {
  const requestEpoch = ++meetingDetailRequestEpoch;
  const transcriptEl = document.getElementById('meeting-transcript');
  const retryBtn = document.getElementById('retry-transcription-btn');
  try {
    const fullMeeting = typeof fetchMeetingDetailsCoalesced === 'function'
      ? await fetchMeetingDetailsCoalesced(targetId, { consumePrefetch: true })
      : await window.electronAPI.getMeeting(targetId);

    if (!fullMeeting || currentMeetingId !== targetId || requestEpoch !== meetingDetailRequestEpoch) {
      return fullMeeting || null;
    }
    applyTagPillView(
      document.getElementById('meeting-tag-btn'),
      document.getElementById('meeting-tag-btn-label'),
      fullMeeting.tag,
    );
    updateSummaryLanguageCaptions(fullMeeting);
    updateTranscriptActions(fullMeeting);
    applyHistoryRetryButtonState(retryBtn, fullMeeting);
    clearElement(transcriptEl);

    const retryAvailability = resolveTranscriptionRetryAvailability(fullMeeting);
    // A pending recording whose language Parakeet v3 cannot transcribe is
    // skipped by startup resume, so it is never really "awaiting" anything.
    const pendingStatus = fullMeeting.transcriptionStatus === 'pending';
    const audioOnly = typeof isAudioOnlyMeeting === 'function' && isAudioOnlyMeeting(fullMeeting);
    const pending = pendingStatus && retryAvailability.available;
    const transcript = String(fullMeeting.transcript || '');
    if (hasMeetingTranscript(fullMeeting)) {
      transcriptEl.dataset.markdown = transcript;
      const segments = parseTranscriptMarkdownSegments(transcript);
      renderHistorySpeakers(fullMeeting, segments);
      renderHistoryTranscriptMarkdown(transcriptEl, transcript, segments);
    } else {
      clearHistorySpeakers();
      delete transcriptEl.dataset.markdown;
      clearElement(transcriptEl);
      if (!pendingStatus && !audioOnly) {
        const empty = document.createElement('p');
        empty.className = 'placeholder';
        empty.textContent = 'No transcript available';
        transcriptEl.appendChild(empty);
      }
    }
    if (pending) {
      const waiting = document.createElement('p');
      waiting.className = 'placeholder'; waiting.textContent = 'Awaiting transcription';
      transcriptEl.appendChild(waiting);
      const activity = document.createElement('button');
      activity.type = 'button'; activity.className = 'btn btn-small'; activity.textContent = 'View in Activity';
      activity.addEventListener('click', () => {
        activateTab('record');
        const row = activityListEl.querySelector(`.activity-row[data-meeting-id="${CSS.escape(targetId)}"]`);
        const title = row?.querySelector('.activity-row-title');
        if (title) { title.scrollIntoView({ block: 'nearest', behavior: getPreferredScrollBehavior() }); title.focus(); }
      });
      transcriptEl.appendChild(activity);
    }
    renderMeetingDiarizationStatus(fullMeeting, transcriptEl);
    const transcriptionStatusMessage = isMeetingTranscriptionRetryable(fullMeeting) && !retryAvailability.available
      ? `Transcription unavailable. ${retryAvailability.reason}`
      : getMeetingTranscriptionStatusMessage(
        fullMeeting,
        audioOnly ? { audioOnlyState: getAudioOnlyTranscriptionState(fullMeeting) } : undefined,
      );
    if (transcriptionStatusMessage && !pending) {
      const statusMessage = document.createElement('p');
      statusMessage.className = (!audioOnly && fullMeeting.transcriptionStatus === 'failed')
        ? 'placeholder error'
        : 'placeholder';
      if (audioOnly) {
        statusMessage.dataset.audioOnlyNotice = 'true';
      }
      statusMessage.textContent = transcriptionStatusMessage;
      transcriptEl.appendChild(statusMessage);
    }
    if (
      audioOnly
      && (parakeetEngineStatus === null || parakeetEngineStatus.status === 'unknown')
      && typeof window.electronAPI?.getTranscriptionEngineStatus === 'function'
      && !parakeetEngineSettingsBusy
    ) {
      void window.electronAPI.getTranscriptionEngineStatus(buildParakeetIpcOptions({ includeStorage: false }))
        .catch(() => null)
        .then((status) => {
          // A Settings check or setup that settled first has the newer answer.
          if (parakeetEngineSettingsBusy
              || (parakeetEngineStatus !== null && parakeetEngineStatus.status !== 'unknown')) {
            return;
          }
          // A failed check must not leave the button waiting for an answer.
          parakeetEngineStatus = status && typeof status.status === 'string' ? status : { status: 'unknown' };
          updateHomeAiAddonCTA(aiAddonStatusSnapshot);
          refreshCurrentMeetingAudioOnlyUI();
        });
    }

    if (fullMeeting.summary) {
      renderSummaryMarkdown(fullMeeting.summary, { stale: fullMeeting.summaryStale });
    } else {
      showSummaryMessage(resolveEmptySummaryPlaceholderText(aiAddonStatusSnapshot));
    }
    updateSummaryTagMismatchBanner(fullMeeting);
    return fullMeeting;
  } catch (error) {
    console.error(`Failed to load meeting transcript: ${error.message}`);
    if (currentMeetingId === targetId && requestEpoch === meetingDetailRequestEpoch) {
      clearHistorySpeakers();
      clearElement(transcriptEl);
      delete transcriptEl.dataset.markdown;
      const err = document.createElement('p');
      err.className = 'placeholder error';
      err.textContent = 'Failed to load transcript. The saved recording is still available above.';
      transcriptEl.appendChild(err);
      showSummaryMessage('Summary unavailable because this recording could not be loaded.', true);
    }
  } finally {
    restoreInlineTitleEditorFocus();
  }

}

// Read at render time and again at click time, so a click never acts on an old label.
function getAudioOnlyTranscriptionState(meeting) {
  const id = String(meeting?.id || '');
  return resolveAudioOnlyTranscriptionState({
    parakeetStatus: parakeetEngineStatus,
    parakeetOperation: getParakeetOperation(),
    inFlight: audioOnlyTranscriptionsInFlight.has(id)
      || transcriptionQueueState.jobs.some((job) => (
        String(job.meetingId) === id && (job.status === 'queued' || job.status === 'active')
      )),
  });
}

// Updates only the audio-only button and its notice; the rest of the detail pane stays as is.
function refreshCurrentMeetingAudioOnlyUI() {
  const meeting = findMeetingById(currentMeetingId);
  if (!isAudioOnlyMeeting(meeting)) {
    return;
  }
  if (!currentMeetingTranscriptGate.available) {
    updateTranscriptActions(meeting);
    refreshCurrentMeetingEmptySummaryPlaceholder();
  }
  applyHistoryRetryButtonState(document.getElementById('retry-transcription-btn'), meeting);

  const noticeEl = document.getElementById('meeting-transcript')?.querySelector('[data-audio-only-notice="true"]');
  if (noticeEl && resolveTranscriptionRetryAvailability(meeting).available) {
    const message = getMeetingTranscriptionStatusMessage(meeting, {
      audioOnlyState: getAudioOnlyTranscriptionState(meeting),
    });
    if (noticeEl.textContent !== message) {
      noticeEl.textContent = message;
    }
  }
}

// ============================================================================
// Inline rename: meeting title (history detail + post-recording transcript)
// ============================================================================

// Reflects currentRecordingMeeting (kept for summary/history sync after enqueue).
function applyCurrentRecordingTitle() {
  // Home Activity replaced the post-recording transcript title card.
}

// Wires an inline-rename UI for a heading + pencil button + form trio.
// `getMeeting()` returns the meeting being renamed (history detail uses
// `currentMeetingId`, post-recording uses `currentRecordingMeeting`).
// `onSaved(updated)` fires after a successful update so callers can refresh
// any local caches and the meeting list.
function wireInlineTitleEditor({
  rowId, headingId, editBtnId, formId, inputId, cancelBtnId,
  getMeeting, onSaved,
}) {
  const row = document.getElementById(rowId);
  const heading = document.getElementById(headingId);
  const editBtn = document.getElementById(editBtnId);
  const form = document.getElementById(formId);
  const input = document.getElementById(inputId);
  const cancelBtn = document.getElementById(cancelBtnId);

  if (!row || !heading || !editBtn || !form || !input || !cancelBtn) return;

  let suppressClickAwaySave = false;
  let commitInFlight = false;

  const enterEditMode = () => {
    const meeting = getMeeting();
    if (!meeting) return;
    suppressClickAwaySave = false;
    input.value = meeting.title || '';
    heading.style.display = 'none';
    editBtn.style.display = 'none';
    form.style.display = 'flex';
    // Two frames: a just-shown input is not reliably focusable on Windows Electron.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        input.focus({ preventScroll: true });
        input.select();
      });
    });
  };

  const exitEditMode = () => {
    form.style.display = 'none';
    heading.style.display = '';
    // editBtn visibility is governed by the caller (e.g. post-recording hides
    // it until a meeting exists). We only restore it if the caller wanted it
    // visible — defer to applyCurrentRecordingTitle / selectMeeting to set it.
    editBtn.style.display = '';
    if (formId === 'meeting-title-edit-form') document.dispatchEvent(new Event('history-title-edit-finished'));
  };

  editBtn.addEventListener('click', (e) => {
    e.preventDefault();
    enterEditMode();
  });

  cancelBtn.addEventListener('click', (e) => {
    e.preventDefault();
    suppressClickAwaySave = true;
    exitEditMode();
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      suppressClickAwaySave = true;
      exitEditMode();
    }
  });

  const commitTitleEdit = async () => {
    if (commitInFlight) {
      return;
    }
    const meeting = getMeeting();
    if (!meeting) {
      exitEditMode();
      return;
    }
    const editedMeetingId = String(meeting.id);
    const newTitle = (input.value || '').trim();
    if (!newTitle || newTitle === meeting.title) {
      exitEditMode();
      return;
    }
    commitInFlight = true;
    try {
      const updated = await window.electronAPI.updateMeeting(meeting.id, { title: newTitle });
      if (!updated || !updated.title) {
        throw new Error('Recording was not found.');
      }
      if (typeof invalidateMeetingDetailCache === 'function') {
        invalidateMeetingDetailCache(meeting.id);
      }
      if (typeof clearInFlightQueueHistoryRefresh === 'function') {
        clearInFlightQueueHistoryRefresh();
      }

      const activeMeeting = getMeeting();
      if (activeMeeting && String(activeMeeting.id) === editedMeetingId) {
        heading.textContent = updated.title;
      }
      if (typeof onSaved === 'function') onSaved(updated);
      addLog(`Renamed recording to "${updated.title}"`);
    } catch (err) {
      console.error('Rename failed:', err);
      addLog(`Could not rename recording: ${err.message}`, 'error');
      alert(`Could not rename recording: ${err.message}`);
    } finally {
      commitInFlight = false;
      const activeMeeting = getMeeting();
      if (activeMeeting && String(activeMeeting.id) === editedMeetingId) {
        exitEditMode();
      }
    }
  };

  form.addEventListener('focusout', (e) => {
    if (suppressClickAwaySave) {
      return;
    }
    if (form.style.display !== 'flex') {
      return;
    }
    if (e.relatedTarget && (form.contains(e.relatedTarget) || e.relatedTarget.id === 'import-audio-button'
      || (formId === 'meeting-title-edit-form' && e.relatedTarget.id === 'import-audio-rail-button'))) {
      return;
    }
    void commitTitleEdit();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    await commitTitleEdit();
  });
}

function setupTitleEditors() {
  // History detail panel
  wireInlineTitleEditor({
    rowId: 'meeting-title-row',
    headingId: 'meeting-title',
    editBtnId: 'meeting-title-edit',
    formId: 'meeting-title-edit-form',
    inputId: 'meeting-title-input',
    cancelBtnId: 'meeting-title-cancel',
    getMeeting: () => findMeetingById(currentMeetingId),
    onSaved: (updated) => {
      applyMeetingTitleLocally(updated);
      const titleEl = document.getElementById('meeting-title');
      if (titleEl && meetingIdsEqual(currentMeetingId, updated.id)) {
        titleEl.textContent = updated.title;
      }
    },
  });
}

// Setup event listeners
function setupEventListeners() {
  if (setupEventListeners._bound) {
    return;
  }
  setupEventListeners._bound = true;

  refreshBtn.addEventListener('click', () => {
    if (typeof stopMicPreflight === 'function') {
      void stopMicPreflight();
    }
    refreshBtn.classList.add('spinning');
    setTimeout(() => refreshBtn.classList.remove('spinning'), 600);
    loadAudioDevices({ refresh: true });
  });
  refreshHistory.addEventListener('click', () => {
    refreshHistory.classList.add('spinning');
    setTimeout(() => refreshHistory.classList.remove('spinning'), 600);
    loadMeetingHistory({ scan: true });
  });
  recordBtn.addEventListener('click', handleRecordButtonClick);
  if (recordModeToggle && recordModeMenu) {
    recordModeToggle.addEventListener('click', () => {
      if (recordingState !== 'idle') return;
      if (recordModeMenu.hidden) {
        openRecordModeMenu();
      } else {
        closeRecordModeMenu({ restoreFocus: true });
      }
    });

    // Escape must work with focus on the toggle too, not only inside the menu.
    recordModeToggle.addEventListener('keydown', (event) => {
      if (recordModeMenu.hidden) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRecordModeMenu({ restoreFocus: true });
      }
    });

    recordModeMenu.addEventListener('click', (event) => {
      const mode = event.target?.closest?.('[data-capture-mode]')?.dataset?.captureMode;
      if (!mode) return;
      // Lifecycle guard: a menu left open by a state change must never start a
      // recording. The toggle is also disabled and the menu force-closed by
      // updateControlsState() for every non-idle state.
      if (recordingState !== 'idle') {
        closeRecordModeMenu({ restoreFocus: true });
        return;
      }
      closeRecordModeMenu({ restoreFocus: true });
      void startRecording(mode);
    });

    recordModeMenu.addEventListener('keydown', (event) => {
      const items = getRecordModeMenuItems();
      const decision = resolveRecordModeMenuKeyAction({
        key: event.key,
        itemCount: items.length,
        activeIndex: items.indexOf(document.activeElement),
        isOpen: !recordModeMenu.hidden,
      });

      if (decision.preventDefault) {
        event.preventDefault();
      }
      if (decision.action === 'close') {
        closeRecordModeMenu({ restoreFocus: decision.restoreFocus });
      } else if (decision.action === 'focus') {
        items[decision.focusIndex]?.focus();
      }
    });

    // Dismiss on any outside interaction, and whenever focus leaves the split
    // control entirely (click-away, window blur, programmatic focus moves).
    document.addEventListener('pointerdown', (event) => {
      if (recordModeMenu.hidden) return;
      if (recordModeMenu.contains(event.target) || recordModeToggle.contains(event.target)) {
        return;
      }
      closeRecordModeMenu({ restoreFocus: false });
    });
    document.addEventListener('focusin', (event) => {
      if (recordModeMenu.hidden) return;
      if (recordModeMenu.contains(event.target) || recordModeToggle.contains(event.target)) {
        return;
      }
      closeRecordModeMenu({ restoreFocus: false });
    });
    window.addEventListener('blur', () => closeRecordModeMenu({ restoreFocus: false }));
  }
  if (discardRecordingBtn) {
    discardRecordingBtn.addEventListener('click', () => {
      void discardRecording();
    });
  }
  if (resumePendingBtn) {
    resumePendingBtn.addEventListener('click', () => {
      void resumePendingTranscriptionsFromBanner();
    });
  }
  if (deleteMeeting) {
    deleteMeeting.addEventListener('click', () => deleteMeetingHandler(currentMeetingId));
  }

  // Copy transcript from meeting details
  const copyTranscriptBtn = document.getElementById('copy-transcript-btn');
  if (copyTranscriptBtn) {
    copyTranscriptBtn.addEventListener('click', copyMeetingTranscript);
  }

  // Save transcript from meeting details (history)
  const saveMeetingTranscriptBtn = document.getElementById('save-meeting-transcript-btn');
  if (saveMeetingTranscriptBtn) {
    saveMeetingTranscriptBtn.addEventListener('click', saveMeetingTranscriptToFile);
  }

  const retryTranscriptionBtn = document.getElementById('retry-transcription-btn');
  if (retryTranscriptionBtn) {
    retryTranscriptionBtn.addEventListener('click', retryMeetingTranscription);
  }
  setupTranscriptExportDialog();

  const generateSummaryBtn = document.getElementById('generate-summary-btn');
  if (generateSummaryBtn) {
    generateSummaryBtn.addEventListener('click', () => handleSummaryGenerationButtonClick(currentMeetingId, generateSummaryBtn));
  }

  const regenerateSummaryBtn = document.getElementById('regenerate-summary-btn');
  if (regenerateSummaryBtn) {
    regenerateSummaryBtn.addEventListener('click', () => handleSummaryGenerationButtonClick(currentMeetingId, regenerateSummaryBtn));
  }

  const copySummaryBtn = document.getElementById('copy-summary-btn');
  if (copySummaryBtn) {
    copySummaryBtn.addEventListener('click', copyMeetingSummary);
  }

  const saveSummaryBtn = document.getElementById('save-summary-btn');
  if (saveSummaryBtn) {
    saveSummaryBtn.addEventListener('click', saveMeetingSummaryToFile);
  }

  setupHistoryDetailTabs();

  const meetingTagBtn = document.getElementById('meeting-tag-btn');
  const meetingTagPopover = document.getElementById('meeting-tag-popover');
  if (meetingTagBtn && meetingTagPopover) {
    meetingTagBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      const active = findMeetingById(currentMeetingId);
      toggleTagPickerPopover({
        triggerBtn: meetingTagBtn,
        popoverEl: meetingTagPopover,
        currentTag: normalizeTag(active && active.tag),
        onSelect: async (nextTag) => {
          if (currentMeetingId) {
            await commitMeetingTagChange(currentMeetingId, nextTag);
          }
        },
      });
    });
  }

  const recordingTagBtn = document.getElementById('recording-tag-btn');
  const recordingTagPopover = document.getElementById('recording-tag-popover');
  if (recordingTagBtn && recordingTagPopover) {
    renderRecordingTagControl();
    recordingTagBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleTagPickerPopover({
        triggerBtn: recordingTagBtn,
        popoverEl: recordingTagPopover,
        currentTag: selectedRecordingTag,
        rightAlign: true,
        onSelect: (nextTag) => {
          selectedRecordingTag = nextTag;
          if (recordingState !== 'idle') {
            activeRecordingTag = nextTag;
          }
          renderRecordingTagControl();
        },
      });
    });
  }

  const summaryMismatchRegenBtn = document.getElementById('summary-tag-mismatch-regenerate');
  if (summaryMismatchRegenBtn) {
    summaryMismatchRegenBtn.addEventListener('click', () => {
      if (summaryGenerationMeetingId || summaryMismatchRegenBtn.disabled) return;
      const targetBtn = document.getElementById('regenerate-summary-btn') || summaryMismatchRegenBtn;
      void handleSummaryGenerationButtonClick(currentMeetingId, targetBtn);
    });
  }

  document.addEventListener('pointerdown', (event) => {
    if (!activeOpenTagPopover) return;
    const { triggerBtn, popoverEl } = activeOpenTagPopover;
    if (popoverEl?.contains(event.target) || triggerBtn?.contains(event.target)) {
      return;
    }
    closeActiveTagPopover({ restoreFocus: false });
  });

  window.addEventListener('resize', () => closeActiveTagPopover());
  window.addEventListener('scroll', (event) => {
    if (activeOpenTagPopover && !activeOpenTagPopover.popoverEl.contains(event.target)) closeActiveTagPopover();
  }, true);
  document.addEventListener('focusout', (event) => {
    if (!activeOpenTagPopover || !event.relatedTarget) return;
    const { triggerBtn, popoverEl } = activeOpenTagPopover;
    if (!triggerBtn.contains(event.relatedTarget) && !popoverEl.contains(event.relatedTarget)) closeActiveTagPopover();
  });

  // Meeting search filter
  const searchInput = document.getElementById('meeting-search');
  if (searchInput) {
    searchInput.addEventListener('input', () => {
      const rawValue = searchInput.value || '';
      const normalized = normalizeHistorySearchQuery(rawValue);
      meetingSearchQuery = rawValue;
      if (meetingSearchDebounceTimer) {
        clearTimeout(meetingSearchDebounceTimer);
        meetingSearchDebounceTimer = null;
      }
      if (!normalized) {
        meetingSearchEpoch += 1;
        meetingSearchQueryNormalized = '';
        meetingSearchResults = null;
        renderMeetingList();
        return;
      }
      meetingSearchDebounceTimer = setTimeout(() => {
        meetingSearchDebounceTimer = null;
        void runHistorySearch(rawValue);
      }, MEETING_SEARCH_DEBOUNCE_MS);
    });
  }

  // Selection toolbar
  const selClear = document.getElementById('selection-clear');
  if (selClear) selClear.addEventListener('click', clearMeetingSelection);
  const selDelete = document.getElementById('selection-delete');
  if (selDelete) selDelete.addEventListener('click', deleteCheckedMeetings);

  // Save settings when selections change
  micSelect.addEventListener('change', () => {
    syncDeviceSelectTitle(micSelect);
    saveSettings({ micId: micSelect.value });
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
    saveSettings({ desktopId: desktopSelect.value });
  });

  languageSelect.addEventListener('change', () => {
    persistTranscriptionEnginePreferences({ transcriptionLanguage: languageSelect.value });
  });

  if (micMuteBtn) {
    micMuteBtn.addEventListener('click', () => {
      void toggleRecordingSourceMute('mic');
    });
  }

  if (desktopMuteBtn) {
    desktopMuteBtn.addEventListener('click', () => {
      void toggleRecordingSourceMute('desktop');
    });
  }

  // Listen for progress updates
  registerCleanup(window.electronAPI.onRecordingProgress((data) => {
    const message = typeof data === 'string' ? data : data && data.message;
    if (!message) {
      return;
    }

    addLog(message);

    // Update status + button honesty during post-processing (stopping state)
    if (recordingState === 'stopping') {
      lastStopProgressMessage = message;
      statusText.textContent = message;
      const textEl = recordBtn && recordBtn.querySelector('.button-text');
      if (textEl) {
        textEl.textContent = getRecordButtonLabel('stopping', message);
      }
    }
  }));

  if (typeof window.electronAPI.onAppQuitProgress === 'function') {
  registerCleanup(window.electronAPI.onAppQuitProgress((payload) => {
    // Quit cancellation reopens recording admission; the cancelled payload
    // carries no log message by design.
    if (payload && payload.code === 'QUIT_CANCELLED') {
      rendererQuitCommitted = false;
      updateButtonUI();
      updateControlsState();
      if (typeof syncSourceMuteControlsUI === 'function') {
        syncSourceMuteControlsUI();
      }
      return;
    }
    rendererQuitCommitted = true;
    if (closeSummaryLanguageConfirmation) closeSummaryLanguageConfirmation(null);
      updateButtonUI();
      updateControlsState();
      if (typeof syncSourceMuteControlsUI === 'function') {
        syncSourceMuteControlsUI();
      }
      const message = typeof payload === 'string' ? payload : payload && payload.message;
      if (!message) {
        return;
      }
      addLog(message);
      if (recordingState === 'idle' || recordingState === 'stopping') {
        statusText.textContent = message;
      }
    }));
  }

  if (typeof window.electronAPI.onRecordingSavedDuringQuit === 'function') {
    registerCleanup(window.electronAPI.onRecordingSavedDuringQuit((payload) => {
      const message = payload && payload.message
        ? payload.message
        : 'Recording saved during quit attempt. Open History to continue.';
      addLog(message, 'warning');
      stopTimer();
      if (audioVisualizer) {
        audioVisualizer.stop();
      }
      setTranscriptMessage(message, false);
      setRecordingState('idle');
      loadMeetingHistory({ scan: true }).catch((error) => {
        console.warn('Could not refresh history after quit-saved recording:', error);
      });
    }));
  }

  registerCleanup(window.electronAPI.onRecordingInitProgress((progress) => {
    if (progress.stage === 'started') {
      return;
    }

    // Show detailed progress during recording initialization
    addLog(progress.message);
    statusText.textContent = progress.message;
  }));

  registerCleanup(window.electronAPI.onTranscriptionProgress((data) => {
    // Payload remains a raw string (IPC contract). Attribute via activeMeetingId.
    const activeId = transcriptionQueueState.activeMeetingId;
    if (activeId) {
      addLog(`[${activeId}] ${data}`);
    } else {
      addLog(data);
    }
  }));

  if (typeof window.electronAPI.onTranscriptionQueueState === 'function') {
    registerCleanup(window.electronAPI.onTranscriptionQueueState((payload) => {
      if (!applyTranscriptionQueueState(payload)) {
        return;
      }
      // Reload History only when a job newly reaches a terminal status — main
      // keeps terminal rows in the session payload, so a naive "any terminal"
      // check reloads on every publish after the first completion.
      const jobs = payload && Array.isArray(payload.jobs) ? payload.jobs : [];
      const seenIds = new Set();
      let hasNewTerminalTransition = false;
      for (const job of jobs) {
        const meetingId = String(job && job.meetingId || '').trim();
        const status = String(job && job.status || '');
        if (!meetingId) {
          continue;
        }
        seenIds.add(meetingId);
        const isTerminal = status === 'ready' || status === 'failed' || status === 'cancelled';
        if (!isTerminal) {
          lastSeenTerminalTranscriptionStatuses.delete(meetingId);
          invalidateMeetingDetailCache(meetingId);
          continue;
        }
        if (lastSeenTerminalTranscriptionStatuses.get(meetingId) !== status) {
          hasNewTerminalTransition = true;
          lastSeenTerminalTranscriptionStatuses.set(meetingId, status);
          invalidateMeetingDetailCache(meetingId);
          if (status === 'ready') showCompletionToast(job);
          if (String(currentMeetingId) === meetingId) {
            void refreshMeetingDetails(meetingId);
          } else if (status === 'ready') {
            prefetchReadyMeetingDetails(meetingId);
          }
        }
      }
      for (const meetingId of [...lastSeenTerminalTranscriptionStatuses.keys()]) {
        if (!seenIds.has(meetingId)) {
          lastSeenTerminalTranscriptionStatuses.delete(meetingId);
        }
      }
      if (hasNewTerminalTransition) {
        loadMeetingHistory({ fromQueueEvent: true }).catch((error) => {
          console.warn('Could not refresh history after queue-state update:', error);
        });
      }
    }));
  }

  if (window.electronAPI.onDiarizationProgress) {
    registerCleanup(window.electronAPI.onDiarizationProgress((progress) => {
      if (progress && progress.message) {
        addLog(progress.message);
      }
    }));
  }

  if (window.electronAPI.onSummaryProgress) {
    registerCleanup(window.electronAPI.onSummaryProgress((progress) => {
      if (progress && progress.phase === 'error' && progress.errorCode) {
        // Keep it only for the attempt that is running, so a late event cannot
        // describe a later attempt or another recording.
        if (summaryGenerationMeetingId
          && (!progress.meetingId || meetingIdsEqual(progress.meetingId, summaryGenerationMeetingId))) {
          lastSummaryErrorEvent = {
            meetingId: progress.meetingId || null,
            errorCode: progress.errorCode,
            errorDetails: progress.errorDetails || null,
          };
        }
        return;
      }
      if (progress && progress.message) {
        addLog(progress.message);
      }
    }));
  }

  registerCleanup(window.electronAPI.onAudioLevels((levels) => {
    if (levels?.sessionId != null && activeRecordingSessionId != null && levels.sessionId !== activeRecordingSessionId) {
      return;
    }
    if (audioVisualizer && recordingState === 'recording') {
      audioVisualizer.updateLevels(levels);
    }
  }));

  if (typeof window.electronAPI.onRecordingMuteStateChanged === 'function') {
    registerCleanup(window.electronAPI.onRecordingMuteStateChanged((payload) => {
      if (payload?.sessionId != null && activeRecordingSessionId != null && payload.sessionId !== activeRecordingSessionId) {
        return;
      }
      if (recordingState !== 'recording' && recordingState !== 'countdown') {
        return;
      }
      applyAuthoritativeMuteState(payload?.mutedSources, {
        ...(typeof payload?.desktopDegraded === 'boolean' ? { desktopDegraded: payload.desktopDegraded } : {}),
      });
    }));
  }

  // FIX 3 & 4: Listen for recording warnings (heartbeat lost)
  registerCleanup(window.electronAPI.onRecordingWarning((warning) => {
    if (warning?.sessionId != null && activeRecordingSessionId != null && warning.sessionId !== activeRecordingSessionId) {
      console.warn('Ignoring stale recording warning:', warning);
      return;
    }
    console.error('Recording warning:', warning);
    addLog(`⚠️ ${warning.message}`, warning.level === 'error' ? 'error' : 'warning');

    if (warning.help) {
      addLog(warning.help, 'warning');
    }

    if (
      warning?.code
      && LATE_DESKTOP_FAILURE_WARNING_CODES.has(warning.code)
      && (recordingState === 'recording' || recordingState === 'countdown')
    ) {
      activeDesktopDegraded = true;
      activeRecordingMutedSources = { ...activeRecordingMutedSources, desktop: false };
      syncSourceMuteControlsUI();
    }

    if (warning.type === 'heartbeat_lost') {
      statusText.textContent = 'Warning: Recording may be paused';
      statusIndicator.style.backgroundColor = '#f59e0b';
    } else if (recordingState === 'initializing' || recordingState === 'countdown') {
      statusText.textContent = warning.message;
    }
  }));

  registerCleanup(window.electronAPI.onRecordingFailed((failure) => {
    if (failure?.sessionId != null && activeRecordingSessionId != null && failure.sessionId !== activeRecordingSessionId) {
      console.warn('Ignoring stale recording failure:', failure);
      return;
    }

    if (recordingState === 'stopping' || recordingState === 'cancelling') {
      console.warn('Ignoring recording failure during stop/cancel flow:', failure);
      return;
    }

    console.error('Recording failed:', failure);
    addLog(`Recording failed: ${failure.message}`, 'error');
    if (failure.help) {
      addLog(failure.help, 'warning');
    }

    stopTimer();
    if (audioVisualizer) {
      audioVisualizer.stop();
    }
    setTranscriptMessage(`Recording failed: ${failure.message}`, true);
    setRecordingState('idle');
  }));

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
  if (typeof setupOnboardingWizardControls === 'function') {
    setupOnboardingWizardControls();
  }

  // Check if user has recorded before (for timeout settings)
  const settings = loadSettings();
  if (settings.hasRecordedBefore) {
    isFirstRecording = false;
  }
}

// Handle record button click
function handleRecordButtonClick() {
  switch (getRecordButtonAction(recordingState)) {
    case 'start':
      if (!isRecordingCommandAdmitted('start')) {
        return;
      }
      startRecording(typeof getDefaultCaptureMode === 'function' ? getDefaultCaptureMode() : 'mic-and-desktop');
      break;
    case 'stop':
      if (!isRecordingCommandAdmitted('stop')) {
        return;
      }
      stopRecording();
      break;
    default:
      break;
  }
}

// Set recording state and update UI
function cancelActiveCountdown() {
  if (typeof activeCountdownCancel === 'function') {
    activeCountdownCancel();
    activeCountdownCancel = null;
  }
}

function resetActiveRecordingMuteState() {
  activeRecordingMutedSources = { mic: false, desktop: false };
  activeDesktopDegraded = false;
  muteToggleInFlight.mic = false;
  muteToggleInFlight.desktop = false;
}

function applySourceMuteButtonView(button, trackEl, canvasEl, view) {
  if (button) {
    button.disabled = view.disabled;
    button.setAttribute('aria-pressed', String(view.pressed));
    button.setAttribute('aria-label', view.ariaLabel);
    button.title = view.title;
    if (button.classList && typeof button.classList.toggle === 'function') {
      button.classList.toggle('is-muted', view.pressed);
      button.classList.toggle('is-pending', Boolean(view.pending));
      button.classList.toggle('is-unavailable', view.tone === 'unavailable');
    }
    const actionLabel = typeof button.querySelector === 'function'
      ? button.querySelector('.track-mute-action')
      : null;
    if (actionLabel && typeof view.label === 'string') {
      actionLabel.textContent = view.label;
    }
    const unmutedIcon = typeof button.querySelector === 'function'
      ? button.querySelector('.icon-unmuted')
      : null;
    const mutedIcon = typeof button.querySelector === 'function'
      ? button.querySelector('.icon-muted')
      : null;
    const setIconHidden = (iconEl, hidden) => {
      if (!iconEl) return;
      if (typeof iconEl.toggleAttribute === 'function') {
        iconEl.toggleAttribute('hidden', Boolean(hidden));
      } else if (typeof iconEl.setAttribute === 'function' && typeof iconEl.removeAttribute === 'function') {
        if (hidden) iconEl.setAttribute('hidden', '');
        else iconEl.removeAttribute('hidden');
      } else {
        iconEl.hidden = Boolean(hidden);
      }
    };
    setIconHidden(unmutedIcon, view.pressed);
    setIconHidden(mutedIcon, !view.pressed);
  }
  if (trackEl && trackEl.classList && typeof trackEl.classList.toggle === 'function') {
    trackEl.classList.toggle('is-muted', view.pressed);
  }
  if (canvasEl && typeof canvasEl.setAttribute === 'function') {
    canvasEl.setAttribute('aria-label', view.canvasAriaLabel);
  }
}

function syncSourceMuteControlsUI() {
  const { includeMic, includeDesktop } = getCaptureModeSources(activeCaptureMode);
  const canToggle = recordingState === 'recording'
    && Number.isInteger(activeRecordingSessionId)
    && !rendererQuitCommitted;

  const micAvailable = includeMic;
  const desktopAvailable = includeDesktop && !activeDesktopDegraded;

  const micView = getSourceMuteButtonView({
    source: 'mic',
    muted: activeRecordingMutedSources.mic,
    available: micAvailable,
    disabled: !canToggle || muteToggleInFlight.mic,
    pending: Boolean(canToggle && muteToggleInFlight.mic),
  });
  const desktopView = getSourceMuteButtonView({
    source: 'desktop',
    muted: activeRecordingMutedSources.desktop,
    available: desktopAvailable,
    disabled: !canToggle || muteToggleInFlight.desktop,
    pending: Boolean(canToggle && muteToggleInFlight.desktop),
  });

  applySourceMuteButtonView(micMuteBtn, micVisualizerTrackEl, micWaveformCanvas, micView);
  applySourceMuteButtonView(desktopMuteBtn, desktopVisualizerTrackEl, desktopWaveformCanvas, desktopView);

  if (audioVisualizer && typeof audioVisualizer.setSourceMuted === 'function' && recordingState === 'recording') {
    audioVisualizer.setSourceMuted('mic', micView.pressed);
    audioVisualizer.setSourceMuted('desktop', desktopView.pressed);
  }

  if (recordingState === 'recording') {
    if (statusText) {
      statusText.textContent = getRecordingSourceStatusText(
        activeCaptureMode,
        activeRecordingMutedSources,
        { desktopDegraded: activeDesktopDegraded },
      );
    }
    if (statusIndicator && statusIndicator.classList) {
      const allMuted = isAllActiveRecordingSourcesMuted(
        activeCaptureMode,
        activeRecordingMutedSources,
        { desktopDegraded: activeDesktopDegraded },
      );
      if (allMuted) {
        statusIndicator.classList.add('muted');
      } else {
        statusIndicator.classList.remove('muted');
      }
    }
  }

  updateRecordingPresenceUI();
}

function applyAuthoritativeMuteState(mutedSources, { desktopDegraded } = {}) {
  const normalized = normalizeMutedSources(mutedSources);
  if (typeof desktopDegraded === 'boolean') {
    activeDesktopDegraded = desktopDegraded;
  }
  activeRecordingMutedSources = {
    mic: normalized.mic,
    desktop: activeDesktopDegraded ? false : normalized.desktop,
  };
  syncSourceMuteControlsUI();
}

async function toggleRecordingSourceMute(source) {
  if (source !== 'mic' && source !== 'desktop') {
    return;
  }
  if (
    recordingState !== 'recording'
    || !Number.isInteger(activeRecordingSessionId)
    || rendererQuitCommitted
    || muteToggleInFlight[source]
    || typeof window.electronAPI?.setRecordingSourceMute !== 'function'
  ) {
    return;
  }

  const { includeMic, includeDesktop } = getCaptureModeSources(activeCaptureMode);
  const available = source === 'mic' ? includeMic : (includeDesktop && !activeDesktopDegraded);
  if (!available) {
    return;
  }

  const sessionId = activeRecordingSessionId;
  const nextMuted = !activeRecordingMutedSources[source];
  muteToggleInFlight[source] = true;
  syncSourceMuteControlsUI();

  try {
    const result = await window.electronAPI.setRecordingSourceMute({
      sessionId,
      source,
      muted: nextMuted,
    });
    if (activeRecordingSessionId !== sessionId || recordingState !== 'recording') {
      return;
    }
    if (result && result.success) {
      muteToggleInFlight[source] = false;
      applyAuthoritativeMuteState(
        result.mutedSources || { ...activeRecordingMutedSources, [source]: nextMuted },
      );
      return;
    }

    if (result?.code === 'RECORDING_SOURCE_UNAVAILABLE' && source === 'desktop') {
      activeDesktopDegraded = true;
      activeRecordingMutedSources = { ...activeRecordingMutedSources, desktop: false };
    }
    const label = source === 'mic' ? 'microphone' : 'desktop audio';
    addLog(
      `Could not update ${label} mute: ${result?.message || 'request rejected'}`,
      'warning',
    );
  } catch (error) {
    if (activeRecordingSessionId !== sessionId || recordingState !== 'recording') {
      return;
    }
    const label = source === 'mic' ? 'microphone' : 'desktop audio';
    addLog(
      `Could not update ${label} mute: ${error?.message || error}`,
      'warning',
    );
  } finally {
    if (activeRecordingSessionId === sessionId && muteToggleInFlight[source]) {
      muteToggleInFlight[source] = false;
      syncSourceMuteControlsUI();
    }
  }
}

function setRecordingState(state) {
  const previousState = recordingState;
  if (state === 'idle') {
    cancelActiveCountdown();
    activeRecordingSessionId = null;
    recordingStartTime = null;
    frozenPresenceElapsedText = null;
    resetActiveRecordingMuteState();
    stopTimer();
    if (timer) {
      timer.textContent = '00:00';
    }
  }

  recordingState = state;
  updateButtonUI();
  updateControlsState();
  syncSourceMuteControlsUI();
  if (typeof renderUpdateUi === 'function') {
    renderUpdateUi();
  }
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }

  // Capture returned to idle: re-query so a deferred once-per-launch prompt can claim.
  if (shouldRequeryRecoveryAfterCaptureIdle(previousState, state)) {
    void queryRecordingRecoveryState();
  }
}

function updateRecordingPresenceUI(elapsedTextOverride = null) {
  if (!recordingPresenceEl) {
    return;
  }

  let elapsedText = elapsedTextOverride;
  if (elapsedText == null) {
    if (recordingState === 'stopping' || recordingState === 'cancelling') {
      // Prefer a frozen clock; omit the time entirely when startedAt is unknown
      // so hydration does not invent a cosmetic 00:00.
      elapsedText = frozenPresenceElapsedText || null;
    } else if (recordingState === 'recording' && Number.isFinite(recordingStartTime)) {
      elapsedText = formatElapsedDuration((Date.now() - recordingStartTime) / 1000);
    } else if (recordingState === 'recording') {
      elapsedText = '00:00';
    } else {
      elapsedText = null;
    }
  }

  const view = getRecordingPresenceView(
    recordingState,
    elapsedText,
    activeRecordingMutedSources,
    activeCaptureMode,
    { desktopDegraded: activeDesktopDegraded },
  );
  recordingPresenceEl.hidden = !view.visible;
  recordingPresenceEl.classList.remove('recording', 'recording-muted', 'is-all-muted', 'stopping', 'cancelling');
  if (view.modifier) {
    recordingPresenceEl.classList.add(view.modifier);
  }
  if (view.modifier === 'recording-muted') {
    recordingPresenceEl.classList.add('is-all-muted');
  }
  if (recordingPresenceLabel) {
    recordingPresenceLabel.textContent = view.label;
  }
  if (recordingPresenceTime) {
    if (view.timeText) {
      recordingPresenceTime.hidden = false;
      recordingPresenceTime.textContent = view.timeText;
    } else {
      recordingPresenceTime.hidden = true;
    }
  }

  updateRecordingRecoveryBanner();
  applyRecoveryPromptView();
}

function updateRecordingRecoveryBanner() {
  if (!recoveryBannerEl) {
    return;
  }
  const view = getRecoveryBannerView(recoveryState, recordingState, formatBytes);
  recoveryBannerEl.hidden = !view.visible;
  recoveryBannerEl.classList.remove('available', 'recovering', 'error');
  if (view.modifier) {
    recoveryBannerEl.classList.add(view.modifier);
  }
  if (recoveryBannerText) {
    recoveryBannerText.textContent = view.text || '';
  }
  if (recoveryBannerSpinner) {
    recoveryBannerSpinner.hidden = !view.showSpinner;
  }
  if (recoveryBannerPrimary) {
    if (view.primaryAction) {
      recoveryBannerPrimary.hidden = false;
      recoveryBannerPrimary.textContent = view.primaryAction;
      recoveryBannerPrimary.disabled = recoveryActionBusy || recordingState !== 'idle';
    } else {
      recoveryBannerPrimary.hidden = true;
    }
  }
  if (recoveryBannerSecondary) {
    if (view.secondaryAction) {
      recoveryBannerSecondary.hidden = false;
      recoveryBannerSecondary.textContent = view.secondaryAction;
      recoveryBannerSecondary.disabled = recoveryActionBusy;
    } else {
      recoveryBannerSecondary.hidden = true;
    }
  }
}

function applyRecoveryPromptView() {
  if (!recoveryModalEl) {
    return;
  }
  const view = getRecoveryPromptView(recoveryState, formatBytes);
  if (!view.visible) {
    if (recoveryPromptOpen) {
      closeRecoveryPrompt({ deferred: false });
    }
    return;
  }
  // Queue behind live capture — do not burn/show a blocking modal mid-recording.
  if (recordingState !== 'idle') {
    recoveryPromptQueued = true;
    if (recoveryPromptOpen) {
      closeRecoveryPrompt({ deferred: true });
    }
    return;
  }
  openRecoveryPrompt(view);
}

function openRecoveryPrompt(view) {
  if (!recoveryModalEl || recoveryPromptOpen) {
    return;
  }
  recoveryPromptQueued = false;
  recoveryPromptOpen = true;
  recoveryFocusRestoreEl = document.activeElement;
  if (recoveryModalTitle) recoveryModalTitle.textContent = view.title || '';
  if (recoveryModalBody) recoveryModalBody.textContent = view.body || '';
  if (recoveryModalDetail) recoveryModalDetail.textContent = view.detail || '';
  if (recoveryModalFooter) recoveryModalFooter.textContent = view.footer || '';
  if (recoveryModalCandidateList) {
    recoveryModalCandidateList.replaceChildren();
    (view.candidateLines || []).forEach((line) => {
      const item = document.createElement('li');
      item.textContent = line;
      recoveryModalCandidateList.appendChild(item);
    });
  }
  if (recoveryModalNowBtn) {
    recoveryModalNowBtn.textContent = view.primaryLabel || 'Recover Now';
    recoveryModalNowBtn.disabled = recoveryActionBusy || recordingState !== 'idle';
  }
  if (recoveryModalLaterBtn) {
    recoveryModalLaterBtn.textContent = view.secondaryLabel || 'Later';
    recoveryModalLaterBtn.disabled = recoveryActionBusy;
  }
  recoveryModalEl.classList.remove('hidden');
  const focusables = getRecoveryModalFocusables();
  (focusables[0] || recoveryModalLaterBtn || recoveryModalNowBtn)?.focus();
}

function getRecoveryModalFocusables() {
  if (!recoveryModalEl) {
    return [];
  }
  return [
    recoveryModalLaterBtn,
    recoveryModalNowBtn,
  ].filter((el) => el && !el.disabled && el.offsetParent !== null);
}

function trapRecoveryModalFocus(event) {
  if (!recoveryPromptOpen || event.key !== 'Tab') {
    return;
  }
  const focusables = getRecoveryModalFocusables();
  const activeIndex = focusables.indexOf(document.activeElement);
  const action = resolveRecoveryFocusTrapAction(focusables.length, activeIndex, event.shiftKey);
  if (!action.preventDefault) {
    return;
  }
  event.preventDefault();
  if (Number.isInteger(action.focusIndex) && focusables[action.focusIndex]) {
    focusables[action.focusIndex].focus();
  }
}

function closeRecoveryPrompt({ deferred = false } = {}) {
  if (!recoveryModalEl) {
    return;
  }
  recoveryModalEl.classList.add('hidden');
  recoveryPromptOpen = false;
  if (!deferred) {
    recoveryPromptQueued = false;
  }
  const restore = recoveryFocusRestoreEl;
  recoveryFocusRestoreEl = null;
  if (restore && typeof restore.focus === 'function') {
    try {
      restore.focus();
    } catch (_) {
      // Element may be gone after navigation.
    }
  }
}

function applyRecoveryState(nextState) {
  recoveryState = nextState && typeof nextState === 'object'
    ? nextState
    : {
      status: 'idle',
      candidates: [],
      totals: { count: 0, approxBytes: 0 },
      activeCandidateIndex: null,
      failed: [],
      promptEligible: false,
    };
  updateRecordingRecoveryBanner();
  applyRecoveryPromptView();
}

async function queryRecordingRecoveryState() {
  if (!window.electronAPI?.getRecordingRecoveryState) {
    return recoveryState;
  }
  // Single-flight coalesce: concurrent callers share one in-flight query.
  // Only apply the final response, preserving a claimed prompt across refreshes
  // while status remains available.
  if (recoveryQueryPromise) {
    recoveryQueryNeedsRefresh = true;
    return recoveryQueryPromise;
  }

  recoveryQueryPromise = (async () => {
    try {
      let latest = null;
      do {
        recoveryQueryNeedsRefresh = false;
        // eslint-disable-next-line no-await-in-loop
        latest = await window.electronAPI.getRecordingRecoveryState();
        if (latest && latest.promptEligible) {
          recoveryPromptClaimHeld = true;
        }
      } while (recoveryQueryNeedsRefresh);

      applyRecoveryState(mergeClaimedPromptIntoState(latest, recoveryPromptClaimHeld));
      return recoveryState;
    } finally {
      recoveryQueryPromise = null;
    }
  })();
  return recoveryQueryPromise;
}

function invalidateRecordingRecoveryState() {
  // Push payloads are ignored; treat as invalidation only.
  void queryRecordingRecoveryState();
}

async function handleRecoverRecordingAction() {
  if (recoveryActionBusy || recordingState !== 'idle') {
    return;
  }
  recoveryActionBusy = true;
  recoveryPromptClaimHeld = false;
  updateRecordingRecoveryBanner();
  if (recoveryModalNowBtn) recoveryModalNowBtn.disabled = true;
  if (recoveryPromptOpen) {
    closeRecoveryPrompt();
  }
  try {
    const result = await window.electronAPI.recoverRecording();
    if (result && result.success === false) {
      const message = result.message || result.code || 'Recovery could not start.';
      console.warn('Recover recording refused:', message);
      if (typeof addLog === 'function') {
        addLog(message, 'warning');
      }
    }
  } catch (error) {
    console.warn('Recover recording failed:', error);
    if (typeof addLog === 'function') {
      addLog(error?.message || 'Recovery failed', 'warning');
    }
  } finally {
    recoveryActionBusy = false;
    await queryRecordingRecoveryState();
    try {
      await loadMeetingHistory();
    } catch (_) {
      // History refresh is best-effort after recovery.
    }
  }
}

async function handleDeferRecordingRecoveryAction() {
  if (recoveryActionBusy) {
    return;
  }
  recoveryActionBusy = true;
  recoveryPromptClaimHeld = false;
  if (recoveryPromptOpen) {
    closeRecoveryPrompt();
  }
  try {
    const state = await window.electronAPI.deferRecordingRecovery();
    applyRecoveryState(state);
  } catch (error) {
    console.warn('Defer recording recovery failed:', error);
    await queryRecordingRecoveryState();
  } finally {
    recoveryActionBusy = false;
    updateRecordingRecoveryBanner();
  }
}

function setupRecordingRecoveryUi() {
  if (setupRecordingRecoveryUi._bound) {
    return;
  }
  setupRecordingRecoveryUi._bound = true;

  recoveryBannerPrimary?.addEventListener('click', () => {
    void handleRecoverRecordingAction();
  });
  recoveryBannerSecondary?.addEventListener('click', () => {
    void handleDeferRecordingRecoveryAction();
  });
  recoveryModalNowBtn?.addEventListener('click', () => {
    void handleRecoverRecordingAction();
  });
  recoveryModalLaterBtn?.addEventListener('click', () => {
    void handleDeferRecordingRecoveryAction();
  });
  // Backdrop clicks do not consume the once-per-launch prompt (require Later).
  recoveryModalEl?.addEventListener('click', (event) => {
    if (event.target === recoveryModalEl) {
      event.stopPropagation();
    }
  });
  document.addEventListener('keydown', (event) => {
    if (!recoveryPromptOpen) {
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      void handleDeferRecordingRecoveryAction();
      return;
    }
    trapRecoveryModalFocus(event);
  });
  if (window.electronAPI?.onRecordingRecoveryStateChanged) {
    window.electronAPI.onRecordingRecoveryStateChanged(() => {
      invalidateRecordingRecoveryState();
    });
  }
}

// Update button appearance based on state
function updateDiscardRecordingButtonVisibility() {
  if (!discardRecordingBtn) {
    return;
  }
  const show = shouldShowDiscardRecordingControl(recordingState);
  discardRecordingBtn.hidden = !show;
  discardRecordingBtn.disabled = !show;
}

function updateButtonUI() {
  const button = recordBtn;
  const icon = button.querySelector('.button-icon');
  const text = button.querySelector('.button-text');

  // Remove all state classes
  button.className = 'record-button';

  switch (recordingState) {
    case 'initializing':
      button.classList.add('processing');
      button.disabled = true;
      icon.textContent = '⏳';
      text.textContent = getRecordButtonLabel('initializing') || 'Initializing…';
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = 'Initializing…';
      break;

    case 'starting':
      button.classList.add('processing');
      button.disabled = true;
      icon.textContent = '⏳';
      text.textContent = getRecordButtonLabel('starting') || 'Starting…';
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = 'Running checks…';
      break;

    case 'idle':
      button.classList.add('idle');
      button.disabled = false;
      icon.textContent = '▶';
      text.textContent = getRecordButtonLabel('idle');
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = getIdleStatusPillText(transcriptionQueueState);
      break;

    case 'recording': {
      button.classList.add('recording');
      button.disabled = false;
      icon.textContent = '■';
      text.textContent = getRecordButtonLabel('recording');
      statusIndicator.classList.add('recording');
      const mutedSources = typeof activeRecordingMutedSources === 'object' && activeRecordingMutedSources
        ? activeRecordingMutedSources
        : { mic: false, desktop: false };
      const desktopDegraded = typeof activeDesktopDegraded === 'boolean' ? activeDesktopDegraded : false;
      const allMuted = typeof isAllActiveRecordingSourcesMuted === 'function'
        ? isAllActiveRecordingSourcesMuted(activeCaptureMode, mutedSources, { desktopDegraded })
        : false;
      if (allMuted) {
        statusIndicator.classList.add('muted');
      } else {
        statusIndicator.classList.remove('muted');
      }
      statusText.textContent = getRecordingSourceStatusText(
        activeCaptureMode,
        mutedSources,
        { desktopDegraded },
      );
      lastStopProgressMessage = '';
      break;
    }

    case 'stopping':
      button.classList.add('processing');
      button.disabled = true;
      icon.textContent = '⏳';
      text.textContent = getRecordButtonLabel('stopping', lastStopProgressMessage);
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = lastStopProgressMessage || 'Saving recording…';
      break;

    case 'cancelling':
      button.classList.add('processing');
      button.disabled = true;
      icon.textContent = '⏳';
      text.textContent = 'Cancelling…';
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = 'Cancelling recording…';
      break;

    case 'countdown':
      button.classList.add('processing'); // Use processing style (grey)
      button.disabled = true;
      icon.textContent = '⏳';
      text.textContent = `Starting in ${countdownValue}...`;
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = 'Preparing…';
      break;

    default:
      // Legacy `transcribing` must not block Start (PR2 unlock).
      button.classList.add('idle');
      button.disabled = false;
      icon.textContent = '▶';
      text.textContent = getRecordButtonLabel('idle');
      statusIndicator.classList.remove('recording');
      statusIndicator.classList.remove('muted');
      statusText.textContent = getIdleStatusPillText(transcriptionQueueState);
      break;
  }

  updateDiscardRecordingButtonVisibility();
  if (!recordingHydrated || rendererQuitCommitted) {
    button.disabled = true;
  }
}

function getRecordModeMenuItems() {
  if (!recordModeMenu) {
    return [];
  }
  return [...recordModeMenu.querySelectorAll('[role="menuitem"]')];
}

function openRecordModeMenu() {
  if (!recordModeToggle || !recordModeMenu || recordModeToggle.disabled) {
    return;
  }
  recordModeMenu.hidden = false;
  recordModeToggle.setAttribute('aria-expanded', 'true');
  getRecordModeMenuItems()[0]?.focus();
}

/**
 * Close the record-source menu. `restoreFocus` returns focus to the disclosure
 * button for keyboard/activation dismissals; it is skipped for click-away and
 * blur so we never steal focus from wherever the user actually went.
 */
function closeRecordModeMenu({ restoreFocus = false } = {}) {
  if (!recordModeToggle || !recordModeMenu || recordModeMenu.hidden) {
    return;
  }
  recordModeMenu.hidden = true;
  recordModeToggle.setAttribute('aria-expanded', 'false');
  if (restoreFocus && !recordModeToggle.disabled) {
    recordModeToggle.focus();
  }
}

// Update other controls based on state
function updateControlsState() {
  const isBusy = recordingState !== 'idle' && recordingState !== 'initializing';
  const lifecycleBlocked = !recordingHydrated || rendererQuitCommitted;

  micSelect.disabled = isBusy || isInitializing || lifecycleBlocked;
  desktopSelect.disabled = isBusy || isInitializing || lifecycleBlocked;
  languageSelect.disabled = isBusy || isInitializing || lifecycleBlocked;
  refreshBtn.disabled = isBusy || isInitializing || lifecycleBlocked;
  if (recordModeToggle) {
    recordModeToggle.disabled = isBusy || isInitializing || lifecycleBlocked;
    if (recordModeToggle.disabled) {
      // Never leave an actionable menu open once the lifecycle leaves idle.
      closeRecordModeMenu({ restoreFocus: false });
    }
  }
  if (typeof updateMicPreflightControlsVisibility === 'function') {
    updateMicPreflightControlsVisibility();
  }
}

async function runRecordingPreflightChecks({ micId, desktopId, captureMode }) {
  const report = await window.electronAPI.runRecordingPreflight({
    micId: toOpaqueDeviceId(micId),
    loopbackId: toOpaqueDeviceId(desktopId),
    captureMode,
  });

  report.errors.forEach((message) => addLog(`Preflight error: ${message}`, 'error'));
  report.warnings.forEach((message) => addLog(`Preflight warning: ${message}`, 'warning'));

  if (!report.canStart) {
    if (handleMacOSPermissionFailure(report.permissionStatus)) {
      return false;
    }

    alert(report.errorMessage || 'Recording checks failed.');
    return false;
  }

  if (report.warningMessage) {
    return confirm(report.warningMessage);
  }

  return true;
}

function promptParakeetBeforeRecording(status) {
  const modal = document.getElementById('parakeet-pre-record-modal');
  const titleEl = document.getElementById('parakeet-pre-record-title');
  const descEl = document.getElementById('parakeet-pre-record-description');
  const setupBtn = document.getElementById('parakeet-pre-record-setup-btn');
  const audioOnlyBtn = document.getElementById('parakeet-pre-record-audio-only-btn');
  const cancelBtn = document.getElementById('parakeet-pre-record-cancel-btn');
  if (!modal || !audioOnlyBtn || !cancelBtn) {
    return Promise.resolve({ decision: 'record-audio-only', focusRepair: false });
  }

  const isStoreBuild = Boolean(
    typeof cachedDistributionMode !== 'undefined'
    && cachedDistributionMode
    && cachedDistributionMode.isStoreBuild,
  );
  const promptView = typeof buildPreRecordParakeetPrompt === 'function'
    ? buildPreRecordParakeetPrompt(status, { isStoreBuild })
    : {
      title: 'Parakeet v3 isn’t set up',
      description: 'Record audio now and transcribe it later from History after setting up Parakeet v3. Nothing downloads automatically.',
      setupLabel: 'Set up Parakeet',
      recordAudioOnlyLabel: 'Record audio only',
      showSetupAction: true,
      focusRepair: Boolean(status && status.status === 'repair-required'),
    };

  if (titleEl) titleEl.textContent = promptView.title;
  if (descEl) descEl.textContent = promptView.description;
  audioOnlyBtn.textContent = promptView.recordAudioOnlyLabel || 'Record audio only';
  if (setupBtn) {
    setupBtn.textContent = promptView.setupLabel || 'Set up Parakeet';
    setupBtn.hidden = promptView.showSetupAction === false;
  }

  const triggerEl = document.activeElement;
  const background = [...document.body.children].filter((el) => el !== modal && !el.inert);
  background.forEach((el) => { el.inert = true; });
  parakeetPreRecordModalOpen = true;
  modal.classList.remove('hidden');

  const getFocusableButtons = () => [cancelBtn, audioOnlyBtn, setupBtn]
    .filter((btn) => btn && !btn.hidden && !btn.disabled);

  const initialFocus = (setupBtn && !setupBtn.hidden && !setupBtn.disabled)
    ? setupBtn
    : audioOnlyBtn;
  initialFocus?.focus();

  return new Promise((resolve) => {
    let settled = false;
    const finish = (decision, { restoreFocus = true } = {}) => {
      if (settled) return;
      settled = true;
      parakeetPreRecordModalOpen = false;
      modal.classList.add('hidden');
      background.forEach((el) => { el.inert = false; });
      modal.removeEventListener('keydown', onKeydown);
      modal.removeEventListener('click', onBackdropClick);
      cancelBtn.removeEventListener('click', onCancel);
      audioOnlyBtn.removeEventListener('click', onAudioOnly);
      if (setupBtn) setupBtn.removeEventListener('click', onSetup);
      if (restoreFocus && triggerEl && triggerEl.isConnected && typeof triggerEl.focus === 'function' && !triggerEl.disabled) {
        triggerEl.focus();
      }
      resolve({ decision, focusRepair: Boolean(promptView.focusRepair) });
    };

    const onCancel = () => finish('cancel', { restoreFocus: true });
    const onAudioOnly = () => finish('record-audio-only', { restoreFocus: false });
    const onSetup = () => finish('setup', { restoreFocus: false });
    const onBackdropClick = (event) => {
      if (event.target === modal) {
        finish('cancel', { restoreFocus: true });
      }
    };
    const onKeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish('cancel', { restoreFocus: true });
        return;
      }
      if (event.key === 'Tab') {
        const focusables = getFocusableButtons();
        if (!focusables.length) return;
        const idx = focusables.indexOf(document.activeElement);
        if (event.shiftKey) {
          if (idx <= 0) {
            event.preventDefault();
            focusables[focusables.length - 1].focus();
          }
        } else if (idx === -1 || idx >= focusables.length - 1) {
          event.preventDefault();
          focusables[0].focus();
        }
      }
    };

    modal.addEventListener('keydown', onKeydown);
    modal.addEventListener('click', onBackdropClick);
    cancelBtn.addEventListener('click', onCancel);
    audioOnlyBtn.addEventListener('click', onAudioOnly);
    if (setupBtn) setupBtn.addEventListener('click', onSetup);
  });
}

// Start recording with retry logic
async function startRecording(requestedCaptureMode = 'mic-and-desktop') {
  if (parakeetPreRecordModalOpen || parakeetPreRecordCheckInFlight) {
    return;
  }
  // Normalize once at the renderer boundary so every downstream consumer
  // (device validation, preflight, start IPC, status copy, visualizer) sees the
  // same explicit closed value. Main normalizes and validates again.
  const captureMode = normalizeCaptureMode(requestedCaptureMode);
  const { includeMic, includeDesktop } = getCaptureModeSources(captureMode);
  const micId = micSelect.value;
  const desktopId = desktopSelect.value;

  if (includeMic && !micId) {
    alert('Please select a microphone');
    return;
  }

  if (includeDesktop && !desktopId) {
    alert('Please select a desktop audio source');
    return;
  }

  if (includeDesktop && !includeMic && isDesktopCaptureDisabledSelection(desktopId)) {
    alert('Please select a desktop audio source for a desktop-only recording.');
    return;
  }

  // Check Parakeet readiness before leaving idle. If Parakeet is not ready,
  // offer Settings setup or recording audio only without auto-downloading.
  let currentParakeetStatus = getParakeetRecordStatus();
  if (
    (!currentParakeetStatus || !currentParakeetStatus.status || currentParakeetStatus.status === 'unknown')
    && typeof window.electronAPI?.getTranscriptionEngineStatus === 'function'
  ) {
    parakeetPreRecordCheckInFlight = true;
    try {
      // A failed or slow check leaves the status unknown and never blocks recording.
      const fetched = await readPreRecordParakeetStatus(() => (
        window.electronAPI.getTranscriptionEngineStatus(buildParakeetIpcOptions({ includeStorage: false }))
      ));
      if (fetched) {
        parakeetEngineStatus = fetched;
        if (typeof updateHomeAiAddonCTA === 'function') {
          updateHomeAiAddonCTA(aiAddonStatusSnapshot);
        }
        if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
          refreshCurrentMeetingAudioOnlyUI();
        }
      }
    } finally {
      parakeetPreRecordCheckInFlight = false;
    }
    if (recordingState !== 'idle') {
      return;
    }
    currentParakeetStatus = getParakeetRecordStatus();
  }

  let recordAudioOnly = false;
  if (
    typeof shouldShowPreRecordParakeetPrompt === 'function'
    && shouldShowPreRecordParakeetPrompt(currentParakeetStatus)
  ) {
    const { decision, focusRepair } = await promptParakeetBeforeRecording(currentParakeetStatus);
    if (decision === 'setup') {
      openSettingsAtTranscription({ focusRepair });
      return;
    }
    if (decision !== 'record-audio-only' || recordingState !== 'idle') {
      return;
    }
    recordAudioOnly = true;
  }

  activeCaptureMode = captureMode;
  activeRecordingTag = selectedRecordingTag;
  activeRecordingAudioOnly = recordAudioOnly;

  // Transition synchronously out of 'idle' before any await (including stopping
  // Test mic) so double-clicks or concurrent Test mic starts cannot re-enter.
  setRecordingState('starting');

  const epoch = ++startRecordingEpoch;
  discardRequestedForStart = false;
  const isCurrentStartAttempt = () => epoch === startRecordingEpoch;
  const startWasDiscarded = () => (
    discardRequestedForStart || !isCurrentStartAttempt()
  );
  // Stale start continuations must not touch shared UI (countdown / session
  // owned by a newer Start B). Main scopes cancel by generation; mirror that.
  const setIdleIfCurrentStart = () => {
    if (isCurrentStartAttempt()) {
      activeRecordingTag = null;
      activeRecordingAudioOnly = false;
      setRecordingState('idle');
    }
  };

  try {
    if (typeof stopMicPreflight === 'function') {
      await stopMicPreflight();
    }
    if (startWasDiscarded()) {
      addLog('Recording discarded during startup checks.', 'warning');
      setIdleIfCurrentStart();
      return;
    }
    const preflightPassed = await runRecordingPreflightChecks({ micId, desktopId, captureMode });
    if (startWasDiscarded()) {
      addLog('Recording discarded during startup checks.', 'warning');
      setIdleIfCurrentStart();
      return;
    }
    if (!preflightPassed) {
      addLog('Recording cancelled by preflight checks.', 'warning');
      setIdleIfCurrentStart();
      return;
    }
  } catch (error) {
    if (startWasDiscarded()) {
      setIdleIfCurrentStart();
      return;
    }
    console.error('Preflight checks failed:', error);
    addLog(`Preflight checks failed: ${error.message}`, 'error');
    setIdleIfCurrentStart();
    return;
  }

  activeRecordingTranscriptionSelection = snapshotTranscriptionSelection();
  const selectionCheck = isSupportedTranscriptionLanguage(
    activeRecordingTranscriptionSelection.language,
    activeRecordingTranscriptionSelection.engine,
  )
    ? { ok: true }
    : { ok: false };
  if (!selectionCheck.ok) {
    reportUnsupportedTranscriptionSelection(selectionCheck);
    setIdleIfCurrentStart();
    return;
  }

  // Try up to 2 times with exponential backoff
  const maxAttempts = 2;
  let attempt = 0;

  while (attempt < maxAttempts) {
    attempt++;

    try {
      if (startWasDiscarded()) {
        addLog('Recording discarded before start.', 'warning');
        setIdleIfCurrentStart();
        return;
      }

      if (attempt > 1) {
        addLog(`Retrying recording (attempt ${attempt}/${maxAttempts})…`);
        // Wait a moment before retrying
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (startWasDiscarded()) {
          setIdleIfCurrentStart();
          return;
        }
      } else {
        addLog('Starting recording…');
      }

      // Start countdown in parallel with backend initialization
      resetActiveRecordingMuteState();
      setRecordingState('countdown');

      const { promise: countdownPromise, cancel: cancelCountdown } = startCountdown();
      const recordingPromise = window.electronAPI.startRecording({
        micId: toOpaqueDeviceId(micId),
        loopbackId: toOpaqueDeviceId(desktopId),
        captureMode,
        isFirstRecording: isFirstRecording && attempt === 1, // Only use first-recording timeout on first attempt
        transcriptionSelection: activeRecordingTranscriptionSelection,
        audioOnly: recordAudioOnly,
      });

      const recordingResult = await recordingPromise;

      if (isStartRecordingResultDiscarded({
        discardRequested: discardRequestedForStart,
        startEpoch: epoch,
        currentEpoch: startRecordingEpoch,
        result: recordingResult,
      })) {
        cancelCountdown();
        // Compensating cancel: Cancel may have won while main was still idle
        // (gate wait), then start later returned success — including when a newer
        // Start B reset discardRequestedForStart (use stale epoch).
        if (shouldIssueCompensatingCancelAfterStart({
          discardRequested: discardRequestedForStart,
          startEpoch: epoch,
          currentEpoch: startRecordingEpoch,
          result: recordingResult,
        })) {
          try {
            const cancelResult = await window.electronAPI.cancelRecording({
              sessionId: recordingResult.sessionId,
            });
            const cancelOutcome = resolveCompensatingCancelOutcome(cancelResult);
            if (!cancelOutcome.ok) {
              if (!isCurrentStartAttempt()) {
                return;
              }
              addLog(
                `Could not confirm cancel after a discarded start: ${cancelOutcome.message}`,
                'error',
              );
              setTranscriptMessage(cancelOutcome.message, true);
              currentAudioFile = null;
              currentRecordingDurationSeconds = 0;
              setRecordingState('cancelling');
              startRecordingPresencePoll();
              return;
            }
          } catch (error) {
            if (!isCurrentStartAttempt()) {
              return;
            }
            addLog(
              `Could not confirm cancel after a discarded start: ${error.message}`,
              'error',
            );
            setTranscriptMessage(
              error.message || 'Could not confirm that the recording was cancelled.',
              true,
            );
            currentAudioFile = null;
            currentRecordingDurationSeconds = 0;
            if (isRecordingStopInProgressError(error)) {
              setRecordingState('stopping');
              startRecordingPresencePoll();
              return;
            }
            setRecordingState('cancelling');
            startRecordingPresencePoll();
            return;
          }
        }
        if (!isCurrentStartAttempt()) {
          return;
        }
        addLog('Recording cancelled during startup.', 'warning');
        currentAudioFile = null;
        currentRecordingDurationSeconds = 0;
        setIdleIfCurrentStart();
        return;
      }

      if (recordingResult?.code === 'RECORDER_BUSY') {
        cancelCountdown();
        addLog('Recording start ignored because the recorder is already busy.', 'warning');
        setIdleIfCurrentStart();
        return;
      }

      if (recordingResult?.success === false) {
        cancelCountdown();
        if (recordingResult.sessionId != null) {
          activeRecordingSessionId = recordingResult.sessionId;
        }
        throw new Error(recordingResult.message || 'Recording failed to start.');
      }

      // Bind session ID before countdown so stale events from a prior attempt are ignored.
      if (recordingResult?.sessionId != null) {
        activeRecordingSessionId = recordingResult.sessionId;
      }

      const countdownResult = await countdownPromise;
      if (shouldAbortStartAfterCountdown({
        discardRequested: startWasDiscarded(),
        countdownResult,
      })) {
        // Only cancel/tear down UI for this attempt — never a newer Start B.
        if (isCurrentStartAttempt()) {
          addLog('Recording discarded during countdown.', 'warning');
          try {
            await window.electronAPI.cancelRecording({
              sessionId: recordingResult.sessionId,
            });
          } catch (_) {
            // Main may already be idle / cancelling.
          }
          currentAudioFile = null;
          currentRecordingDurationSeconds = 0;
          setIdleIfCurrentStart();
        }
        return;
      }

      if (!isCurrentStartAttempt()) {
        return;
      }

      // After first successful recording, set flag to false
      if (isFirstRecording) {
        isFirstRecording = false;
        saveSettings({ hasRecordedBefore: true });
      }

      recordingStartTime = Number(recordingResult.startedAt) || Date.now();
      if (recordingResult?.desktopDegraded) {
        activeDesktopDegraded = true;
        activeRecordingMutedSources = { ...activeRecordingMutedSources, desktop: false };
      }
      setRecordingState('recording');

      // Update UI
      startTimer();
      audioVisualizer.start(captureMode);
      syncSourceMuteControlsUI();

      // Clear previous session meeting pointer; Activity shows queue rows.
      currentRecordingMeeting = null;
      currentRecordingTranscriptMarkdown = '';
      currentRecordingDurationSeconds = 0;
      applyCurrentRecordingTitle();
      addLog('Recording started!');
      return; // Success! Exit the retry loop

    } catch (error) {
      console.error(`Failed to start recording (attempt ${attempt}):`, error);
      if (isCurrentStartAttempt()) {
        cancelActiveCountdown();
      }

      if (startWasDiscarded()) {
        setIdleIfCurrentStart();
        return;
      }

      if (attempt >= maxAttempts) {
        // All attempts failed
        const errorMsg = error.message || 'Unknown error';
        addLog(`Recording failed after ${maxAttempts} attempts: ${errorMsg}`, 'error');

        // Show helpful error dialog
        const shouldCheckPermissions = errorMsg.toLowerCase().includes('permission') ||
                                        errorMsg.toLowerCase().includes('access') ||
                                        errorMsg.toLowerCase().includes('device');

        if (shouldCheckPermissions) {
          const hostFamily = inferRendererHostFamily(navigator.platform);
          const guidance = getRecordingPermissionFailureGuidance(hostFamily);

          if (guidance.kind === 'macos-settings') {
            const shouldOpenSettings = confirm(guidance.confirmMessage);
            if (shouldOpenSettings) {
              window.electronAPI.openSystemSettings(guidance.openSettings);
            }
          } else {
            alert(guidance.alertMessage);
          }
        } else {
          if (errorMsg.toLowerCase().includes('desktop audio failed to start')) {
            addLog(`Desktop audio startup details: ${errorMsg}`, 'error');
          }
          alert(
            `Recording failed: ${errorMsg}\n\n` +
            'Try refreshing your audio devices or restarting the app.'
          );
        }

        setIdleIfCurrentStart();
        return; // Give up
      } else {
        // Try again
        addLog(`Attempt ${attempt} failed. Retrying…`, 'warning');
      }
    }
  }
}

// Countdown function
function startCountdown() {
  let interval = null;
  let settled = false;
  let resolveCountdown = null;

  const promise = new Promise((resolve) => {
    resolveCountdown = resolve;
    countdownValue = 3;
    updateButtonUI();

    interval = setInterval(() => {
      countdownValue -= 1;

      if (countdownValue > 0) {
        updateButtonUI();
      } else {
        settled = true;
        clearInterval(interval);
        interval = null;
        activeCountdownCancel = null;
        resolve({ cancelled: false });
      }
    }, 1000);
  });

  const cancel = () => {
    if (interval) {
      clearInterval(interval);
      interval = null;
    }
    if (!settled) {
      settled = true;
      if (typeof resolveCountdown === 'function') {
        resolveCountdown({ cancelled: true });
      }
    }
    activeCountdownCancel = null;
  };

  activeCountdownCancel = cancel;
  return { promise, cancel };
}

// Stop recording and auto-transcribe
async function stopRecording() {
  try {
    addLog('Stopping recording…');

    // Immediately update UI to show we're stopping
    if (Number.isFinite(recordingStartTime)) {
      frozenPresenceElapsedText = formatElapsedDuration((Date.now() - recordingStartTime) / 1000);
    }
    setRecordingState('stopping');
    stopTimer(); // Stop timer immediately
    audioVisualizer.stop();

    const result = await window.electronAPI.stopRecording();
    // Only a stop that returned has used up the choice. One that threw can be retried and still needs it.
    const recordAudioOnly = Boolean(activeRecordingAudioOnly || result?.audioOnly);
    activeRecordingAudioOnly = false;
    if (result?.transcriptionSelection) {
      activeRecordingTranscriptionSelection = result.transcriptionSelection;
    }

    // Quit-cancel recovery already persisted this recording into History.
    // Do not run the normal transcribe-and-save path on the same stop result.
    if (result?.alreadyPersistedForQuit) {
      addLog('Recording was already saved during quit cancel. Open History to continue.', 'warning');
      setTranscriptMessage('Recording finished and saved. Open History to continue.', false);
      setRecordingState('idle');
      loadMeetingHistory({ scan: true }).catch((error) => {
        console.warn('Could not refresh history after quit-persisted stop:', error);
      });
      return;
    }

    if (result?.success === false) {
      // Windows/macOS may still return a recoverable audioPath/outputPath after a processing failure.
      if (result.audioPath) {
        currentAudioFile = result.audioPath;
        currentRecordingDurationSeconds = Number(result.duration || 0);
        addLog(`Recording saved with errors: ${currentAudioFile}`, 'warning');
        addLog(`Recording failed: ${result.message || result.code}`, 'error');
        setTranscriptMessage(result.message || 'Recording failed.', true);
        addLog(recordAudioOnly
          ? 'Saving recovered recording (audio only)…'
          : 'Starting transcription for recovered recording…');
        await transcribeAudio({
          stopErrorNote: result.message || result.code || 'Recording saved with processing errors.',
          transcriptionSelection: activeRecordingTranscriptionSelection,
          skipTranscription: recordAudioOnly,
        });
        return;
      }
      addLog(`Recording failed: ${result.message || result.code}`, 'error');
      setTranscriptMessage(result.message || 'Recording failed.', true);
      setRecordingState('idle');
      return;
    }

    // Store the audio file path for transcription
    if (result.audioPath) {
      currentAudioFile = result.audioPath;
      currentRecordingDurationSeconds = Number(result.duration || 0);
      addLog(`Recording saved: ${currentAudioFile}`);
      if (result.desktopDiagnostics) {
        const diag = result.desktopDiagnostics;
        addLog(
          `Desktop capture diagnostics: type=${diag.captureType || 'unknown'}, ` +
          `backend=${diag.helperCaptureBackend || 'unknown'}, ` +
          `chunks=${diag.bufferChunks || 0}, samples=${diag.bufferSamples || 0}, ` +
          `peak=${Number(diag.peakLevel || 0).toFixed(6)}, ` +
          `helperBytes=${diag.helperBytes || 0}, helperScreenFrames=${diag.helperScreenFrames || 0}`,
          (diag.bufferSamples || 0) > 0 ? 'info' : 'warning'
        );
      }

      // Auto-transcribe unless the user chose Record audio only.
      addLog(recordAudioOnly ? 'Saving recording (audio only)…' : 'Starting transcription…');
      await transcribeAudio({
        transcriptionSelection: activeRecordingTranscriptionSelection,
        skipTranscription: recordAudioOnly,
      });
    } else {
      addLog('Warning: Recording stopped but no audio file path returned', 'warning');
      setTranscriptMessage('Recording completed but file not found. The recording may have failed.', true);
      setRecordingState('idle');
    }

  } catch (error) {
    console.error('Failed to stop recording:', error);
    addLog(`Error: ${error.message}`, 'error');
    setTranscriptMessage(`Recording failed: ${error.message}`, true);
    
    stopTimer();
    audioVisualizer.stop();
    setRecordingState('idle');
  }
}

async function discardRecording() {
  if (!shouldShowDiscardRecordingControl(recordingState)) {
    return;
  }

  const confirmed = window.confirm(
    'Cancel this recording? The audio will not be saved.',
  );
  if (!confirmed) {
    return;
  }

  try {
    addLog('Cancelling recording…');
    discardRequestedForStart = true;
    startRecordingEpoch += 1;
    cancelActiveCountdown();
    if (Number.isFinite(recordingStartTime)) {
      frozenPresenceElapsedText = formatElapsedDuration((Date.now() - recordingStartTime) / 1000);
    }
    setRecordingState('cancelling');
    stopTimer();
    if (audioVisualizer) {
      audioVisualizer.stop();
    }

    const result = await window.electronAPI.cancelRecording({
      sessionId: activeRecordingSessionId,
    });
    if (result?.cancelled === true && result?.success !== false) {
      addLog('Recording cancelled. Nothing was saved.', 'warning');
      setTranscriptMessage('Recording cancelled. Nothing was saved.', false);
      currentAudioFile = null;
      currentRecordingDurationSeconds = 0;
      activeRecordingTranscriptionSelection = null;
      activeRecordingTag = null;
      activeRecordingAudioOnly = false;
      setRecordingState('idle');
      return;
    }

    addLog('Cancel finished without a confirmation from the recorder.', 'warning');
    activeRecordingAudioOnly = false;
    setRecordingState('idle');
  } catch (error) {
    console.error('Failed to discard recording:', error);
    addLog(`Cancel failed: ${error.message}`, 'error');
    if (isRecordingStopInProgressError(error)) {
      setTranscriptMessage('Recording is already stopping and cannot be cancelled.', true);
      // First-wins: stop owns the UI — move to stopping and poll until idle.
      if (Number.isFinite(recordingStartTime)) {
        frozenPresenceElapsedText = formatElapsedDuration((Date.now() - recordingStartTime) / 1000);
      }
      setRecordingState('stopping');
      startRecordingPresencePoll();
      return;
    }
    if (isRecordingCancelFinalizedError(error)) {
      // Stop-vs-cancel race saved audio instead of discarding — surface it and refresh History.
      const result = error && error.result;
      const audioPath = result && (result.audioPath || result.outputPath);
      setTranscriptMessage(
        'Cancel could not discard the recording because a file was already saved. Check History.',
        true,
      );
      if (audioPath) {
        currentAudioFile = audioPath;
        currentRecordingDurationSeconds = Number(result.duration || 0);
      }
      setRecordingState('idle');
      loadMeetingHistory({ scan: true }).catch((historyError) => {
        console.warn('Could not refresh history after cancel-finalized race:', historyError);
      });
      return;
    }
    stopTimer();
    if (audioVisualizer) {
      audioVisualizer.stop();
    }
    setRecordingState('idle');
  }
}

function renderTranscriptSegments(_segments) {
  // Home Activity replaced the inline transcript panel (PR2).
}

function writeTranscriptMarkdown({ meeting, transcriptionResult, diarizationResult }) {
  const sourceSegments = diarizationResult && Array.isArray(diarizationResult.segments)
    ? diarizationResult.segments
    : (transcriptionResult.segments || []);
  const lines = [
    '# Audio Transcript',
    '',
    `**File:** ${meeting && meeting.audioPath ? meeting.audioPath.split(/[\\/]/).pop() : 'recording'}`,
    `**Date:** ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`,
    `**Duration:** ${formatTimestamp(transcriptionResult.duration || 0)}`,
    `**Language:** ${transcriptionResult.language || languageSelect.value || 'auto'}`,
    '',
    '---',
    '',
    '## Transcript',
    '',
  ];

  sourceSegments.forEach((segment) => {
    const startTime = formatTimestamp(segment.start || 0);
    const endTime = formatTimestamp(segment.end || 0);
    const speaker = segment.speaker ? ` **${segment.speaker}:**` : '';
    lines.push(`**[${startTime} - ${endTime}]**${speaker}`);
    lines.push(segment.text || '');
    lines.push('');
  });

  if (!sourceSegments.length && transcriptionResult && transcriptionResult.text) {
    lines.push(transcriptionResult.text);
    lines.push('');
  }

  return lines.join('\n');
}

function renderMeetingDiarizationStatus(meeting, container) {
  if (!container) {
    return;
  }
  const existingBanner = typeof container.querySelector === 'function'
    ? container.querySelector('.recording-speaker-banner')
    : null;
  if (existingBanner && typeof existingBanner.remove === 'function') {
    existingBanner.remove();
  }

  if (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode === null && typeof getCachedDistributionMode === 'function') {
    void getCachedDistributionMode().then(() => {
      if (
        cachedDistributionMode !== null
        && (!meeting || typeof currentMeetingId === 'undefined' || currentMeetingId == null || meetingIdsEqual(meeting.id, currentMeetingId))
      ) {
        renderMeetingDiarizationStatus(meeting, container);
      }
    });
  }

  const diarization = aiAddonStatusSnapshot && aiAddonStatusSnapshot.features
    ? aiAddonStatusSnapshot.features.diarization
    : null;
  const guidance = buildRecordingSpeakerSetupGuidance({
    meeting,
    diarization,
    platform: getRendererPlatform(),
    hasNvidiaGpu: Boolean(typeof homePromptContext !== 'undefined' && homePromptContext && homePromptContext.hasNvidiaGpu),
    isStoreBuild: Boolean(typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild),
  });
  if (!guidance) {
    return;
  }

  const banner = document.createElement('div');
  banner.className = `recording-speaker-banner is-${guidance.kind === 'error' ? 'error' : 'hint'}`;
  banner.setAttribute('role', guidance.kind === 'error' ? 'alert' : 'status');

  const copy = document.createElement('div');
  copy.className = 'recording-speaker-banner-copy';

  const message = document.createElement('p');
  message.className = 'recording-speaker-banner-message';
  message.textContent = guidance.message;
  copy.appendChild(message);

  if (guidance.recoveryHint) {
    const hint = document.createElement('p');
    hint.className = 'recording-speaker-banner-hint';
    hint.textContent = guidance.recoveryHint;
    copy.appendChild(hint);
  }

  if (Array.isArray(guidance.links) && guidance.links.length > 0 && typeof renderOfficialGuidanceLinks === 'function') {
    const linksWrap = document.createElement('div');
    linksWrap.className = 'store-gpu-links recording-speaker-banner-links';
    renderOfficialGuidanceLinks(linksWrap, guidance.links);
    if (linksWrap.childNodes && linksWrap.childNodes.length > 0) {
      copy.appendChild(linksWrap);
    }
  }

  const actionBtn = document.createElement('button');
  actionBtn.type = 'button';
  actionBtn.className = 'btn btn-small recording-speaker-banner-cta';
  actionBtn.textContent = guidance.actionLabel;
  actionBtn.addEventListener('click', openSettingsAtDiarizationAddon);

  banner.appendChild(copy);
  banner.appendChild(actionBtn);
  if (typeof container.prepend === 'function') {
    container.prepend(banner);
  } else {
    container.appendChild(banner);
  }
}

function refreshOpenMeetingDiarizationBanner() {
  if (typeof currentMeetingId === 'undefined' || currentMeetingId == null || currentMeetingId === '' || typeof findMeetingById !== 'function') {
    return;
  }
  const openMeeting = findMeetingById(currentMeetingId);
  const transcriptEl = document.getElementById('meeting-transcript');
  if (!openMeeting || !transcriptEl) {
    return;
  }
  const meetingWithTranscript = openMeeting.transcript
    ? openMeeting
    : (transcriptEl.dataset && transcriptEl.dataset.markdown
      ? { ...openMeeting, transcript: transcriptEl.dataset.markdown }
      : openMeeting);
  renderMeetingDiarizationStatus(meetingWithTranscript, transcriptEl);
}

function syncMeetingInList(updatedMeeting) {
  if (!updatedMeeting || !updatedMeeting.id) {
    return;
  }
  if (typeof invalidateMeetingDetailCache === 'function') {
    invalidateMeetingDetailCache(updatedMeeting.id);
  }

  const index = findMeetingIndexById(updatedMeeting.id);
  if (index !== -1) {
    meetings[index] = { ...meetings[index], ...updatedMeeting };
    renderMeetingList();
  }

  if (currentRecordingMeeting && meetingIdsEqual(currentRecordingMeeting.id, updatedMeeting.id)) {
    currentRecordingMeeting = { ...currentRecordingMeeting, ...updatedMeeting };
    applyCurrentRecordingTitle();
  }
}

function handleSummaryGenerationButtonClick(meetingId, button) {
  if (summaryGenerationMeetingId && String(summaryGenerationMeetingId) === String(meetingId || '')) {
    cancelSummaryGeneration(meetingId);
    return;
  }

  generateSummaryForMeeting(meetingId);
}

async function hashSummaryTranscript(text) {
  const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode((text || '').replace(/\r\n?/g, '\n')));
  return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function updateSummaryLanguageCaptions(meeting) {
  // A summary fetch can resolve after another meeting is selected. Reject that
  // result before it rewrites the visible captions or the refresh cache.
  if (currentMeetingId != null && currentMeetingId !== ''
      && !meetingIdsEqual(meeting && meeting.id, currentMeetingId)) {
    return;
  }
  historyLanguageCaptionMeeting = meeting || null;
  const helpers = window.summaryLanguageHelpers;
  if (!helpers) return;
  const captions = [
    ['transcript-summary-language-caption', helpers.formatTranscriptLanguageCaption(meeting && meeting.language)],
    ['summary-language-caption', (() => {
      const caption = helpers.formatSummaryLanguageCaption(meeting);
      const { modelId, template } = meeting?.ai?.summary || {};
      if (caption.visible && modelId && typeof summaryModelName === 'function') caption.value += ` · ${summaryModelName(modelId)}`;
      const format = getTagMeta(template);
      if (caption.visible && format) caption.value += ` · ${format.slug === 'other' ? 'General (Other)' : format.label} format`;
      return caption;
    })()],
  ];
  for (const [id, caption] of captions) {
    const element = document.getElementById(id);
    if (!element) continue;
    const label = element.querySelector('.history-language-label');
    const value = element.querySelector('.history-language-value');
    if (!caption || !caption.visible) {
      element.hidden = true;
      if (label) label.textContent = '';
      if (value) value.textContent = '';
      continue;
    }
    element.hidden = false;
    if (label) label.textContent = `${caption.label}:`;
    if (value) value.textContent = caption.value;
  }
}

function confirmSummaryTranscriptLanguage(meeting, policy, preferredLanguage, sourceTranscriptHash, library = null) {
  const modelSelect = document.getElementById('summary-model-select');
  const modelField = document.getElementById('summary-model-field');
  const manageModels = document.getElementById('summary-manage-models');
  const staticModelLabel = document.getElementById('summary-model-static-label');
  const usableModels = library ? usableSummaryModels(library) : [];
  const defaultLanguage = preferredLanguage || meeting.language;
  const modelLanguages = (item) => item?.qualifiedLanguages || item?.languagePolicy?.languages || [];
  let chatOnlyDefaultName = null;
  let autoSelectedModelId = null;
  if (modelField) modelField.hidden = !library;
  if (!library && staticModelLabel) staticModelLabel.hidden = true;
  if (library && modelSelect) {
    modelSelect.replaceChildren();
    const defaultUsable = usableModels.some((model) => model.modelId === library.defaultModelId);
    if (!defaultUsable && usableModels.length !== 1) modelSelect.add(new Option('Choose an available model', ''));
    for (const model of usableModels) modelSelect.add(new Option(`${model.modelName}${model.modelId === library.defaultModelId ? ' · Default' : ''}`, model.modelId));
    let initialModelId = defaultUsable ? library.defaultModelId : '';
    const defaultModel = defaultUsable ? usableModels.find((item) => item.modelId === library.defaultModelId) : null;
    if (defaultModel && modelLanguages(defaultModel).length === 0) {
      const capable = usableModels.find((item) => modelLanguages(item).includes(defaultLanguage))
        || usableModels.find((item) => modelLanguages(item).length > 0);
      if (capable) {
        initialModelId = capable.modelId;
        autoSelectedModelId = capable.modelId;
        chatOnlyDefaultName = defaultModel.modelName;
      }
    }
    if (usableModels.length === 1) {
      modelSelect.value = usableModels[0].modelId;
      modelSelect.hidden = true;
      modelSelect.disabled = false;
      if (staticModelLabel) {
        staticModelLabel.hidden = false;
        staticModelLabel.textContent = `${usableModels[0].modelName}${usableModels[0].modelId === library.defaultModelId ? ' · Default' : ''}`;
      }
    } else if (usableModels.length === 0) {
      modelSelect.value = '';
      modelSelect.hidden = true;
      modelSelect.disabled = true;
      if (staticModelLabel) staticModelLabel.hidden = true;
    } else {
      modelSelect.value = initialModelId;
      modelSelect.hidden = false;
      modelSelect.disabled = false;
      if (staticModelLabel) staticModelLabel.hidden = true;
    }
  }
  if (manageModels && library) {
    manageModels.hidden = false;
    manageModels.textContent = usableModels.length
      ? 'Manage models'
      : (library.models?.some((m) => m.installed) ? 'Manage models' : 'Set up Summaries & Chat');
  }
  const modal = document.getElementById('summary-language-modal');
  const select = document.getElementById('summary-transcript-language');
  const form = document.getElementById('summary-language-form');
  const cancel = document.getElementById('summary-language-cancel');
  const submit = document.getElementById('summary-language-confirm');
  const message = document.getElementById('summary-language-message');
  const speakerFieldset = document.getElementById('summary-speaker-fieldset');
  const speakerRows = document.getElementById('summary-speaker-rows');
  const formatSelect = document.getElementById('summary-recording-tag');
  const formatPreview = document.getElementById('summary-format-preview');
  const fields = new Map();
  const names = meeting.ai?.diarization?.speakerNames || {};
  const samples = extractSpeakerSamples(parseTranscriptMarkdownSegments(meeting.transcript));
  const showSpeakers = shouldPromptSpeakerNamesBeforeSummary(meeting, samples);
  const controller = new AbortController();
  const historyPlayer = document.getElementById('audio-player');
  const useHistoryPlayer = meeting.id && meetingIdsEqual(meeting.id, currentMeetingId);
  const dedicatedPlayer = showSpeakers && !useHistoryPlayer && meeting.audioPath ? new Audio() : null;
  if (dedicatedPlayer) dedicatedPlayer.src = window.electronAPI.buildFileUrl(meeting.audioPath);
  speakerRows.replaceChildren();
  speakerFieldset.hidden = !showSpeakers;
  formatSelect.replaceChildren(...RECORDING_TAGS.map(({ label, slug }) =>
    new Option(slug === 'other' ? 'General (Other)' : label, slug)));
  const savedTemplate = !getSummaryTagMismatch(meeting) ? normalizeTag(meeting.ai?.summary?.template) : null;
  formatSelect.value = savedTemplate || normalizeTag(meeting.tag) || 'other';
  const updateFormat = () => {
    formatPreview.textContent = getTagMeta(formatSelect.value).formatPreview;
  };
  formatSelect.addEventListener('change', updateFormat, { signal: controller.signal });
  updateFormat();
  if (!speakerFieldset.hidden) {
    const player = useHistoryPlayer ? historyPlayer : dedicatedPlayer;
    for (const sample of samples) {
      const { row, field } = buildSpeakerRow('summary-speaker', sample, names, player, controller.signal);
      fields.set(sample.speaker, field);
      speakerRows.appendChild(row);
    }
  }
  const previousFocus = document.activeElement;
  select.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Choose transcript language…';
  select.appendChild(placeholder);
  for (const [id, name] of Object.entries(policy.names || {})) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = `${name}${policy.languages.includes(id) ? '' : ' — summaries unavailable'}`;
    select.appendChild(option);
  }
  select.value = Object.hasOwn(policy.names || {}, defaultLanguage) ? defaultLanguage : '';
  let saving = false;
  const selectedModel = () => usableModels.find((item) => item.modelId === modelSelect?.value);
  const selectedLanguages = (model) => model?.qualifiedLanguages || model?.languagePolicy?.languages || (model && model.modelId !== library?.defaultModelId ? [] : policy.languages);
  const update = () => {
    const model = selectedModel();
    const languages = selectedLanguages(model);
    for (const option of (select.options || [])) {
      if (option.value && policy.names?.[option.value]) option.textContent = `${policy.names[option.value]}${languages.includes(option.value) ? '' : ' — summaries unavailable'}`;
    }
    const name = policy.names?.[select.value];
    const available = languages.includes(select.value) && (!library || Boolean(model));
    submit.disabled = saving || !available;
    const summaryHelpers = typeof window !== 'undefined' ? window.summaryLanguageHelpers : null;
    const handoff = !name
      ? summaryHelpers?.resolveSummaryLanguageHandoff?.(meeting?.detectedLanguage || meeting?.language, { ...policy, languages })
      : null;
    message.textContent = library && !model ? 'The default model is unavailable. Choose an installed model.'
      : !languages.length ? 'This model is Chat-only on this device. Choose another model for summaries.'
      : !name ? (handoff?.message || 'Choose the main language spoken in this recording.')
      : available
        ? (chatOnlyDefaultName && model?.modelId === autoSelectedModelId
          ? `Summary will use ${name}. (${chatOnlyDefaultName} is Chat-only on this device.)`
          : `Summary will use ${name}.`)
        : `Summaries are not available for ${name} with this model.`;
  };
  update();
  modal.classList.remove('hidden');
  select.focus();
  return new Promise((resolve) => {
    let closed = false;
    const close = (language) => {
      if (closed) return;
      closed = true;
      stopSpeakerPreview?.();
      controller.abort();
      if (dedicatedPlayer) {
        dedicatedPlayer.removeAttribute('src');
        dedicatedPlayer.load();
      }
      modal.classList.add('hidden');
      form.removeEventListener('submit', onSubmit);
      select.removeEventListener('change', update);
      cancel.removeEventListener('click', onCancel);
      modal.removeEventListener('keydown', onKey);
      closeSummaryLanguageConfirmation = null;
      if (previousFocus?.isConnected) previousFocus.focus();
      resolve(language);
    };
    const onSubmit = async (event) => {
      event.preventDefault();
      if (saving || submit.disabled) return;
      const transcriptLanguage = select.value;
      const selectedModelId = modelSelect?.value || null;
      const template = formatSelect.value;
      const editedNames = { ...names };
      for (const [speaker, field] of fields) editedNames[speaker] = field.value;
      const speakerNames = diffSpeakerNames(names, editedNames);
      const updates = {};
      if (Object.keys(speakerNames).length) {
        updates.speakerNames = speakerNames;
        updates.expectedSourceTranscriptHash = sourceTranscriptHash;
        updates.expectedTranscriptionAttemptId = meeting.transcriptionResult?.attemptId || '';
      }
      if (Object.keys(updates).length) {
        saving = true;
        submit.disabled = true;
        message.textContent = 'Saving recording details…';
        try {
          const updated = await window.electronAPI.updateMeeting(meeting.id, updates);
          if (typeof clearInFlightQueueHistoryRefresh === 'function') {
            clearInFlightQueueHistoryRefresh();
          }
          if (closed) return;
          syncMeetingInList(updated);
          if (meetingIdsEqual(currentMeetingId, updated.id)) {
            applyTagPillView(document.getElementById('meeting-tag-btn'), document.getElementById('meeting-tag-btn-label'), updated.tag);
            if (!historySpeakers) updateSummaryTagMismatchBanner(updated);
          }
          if (historySpeakers && meetingIdsEqual(historySpeakers.meeting.id, updated.id)) {
            historySpeakers.names = updated.ai?.diarization?.speakerNames || {};
            for (const [speaker, field] of historySpeakers.fields) {
              field.value = historySpeakers.names[speaker] || '';
              historySpeakers.requestedNames.set(speaker, field.value);
            }
            updateHistorySpeakerLabels(historySpeakers, updated);
            if (!hasUnnamedSpeakers(updated, historySpeakers.samples)) setHistorySpeakersExpanded(false);
          }
          renderHistoryTagFilterBar();
          renderActivityList();
          if (chatState.popoverOpen) renderScopePopover();
          if (meetingSearchQueryNormalized || meetingSearchDebounceTimer) {
            clearTimeout(meetingSearchDebounceTimer);
            meetingSearchDebounceTimer = null;
            void runHistorySearch(meetingSearchQuery);
          }
        } catch (error) {
          if (closed) return;
          saving = false;
          update();
          message.textContent = 'Could not save recording details. Try again, or reopen Prepare summary if the transcript changed.';
          console.warn('Summary preparation update failed:', error.message);
          return;
        }
      }
      close({ transcriptLanguage, modelId: selectedModelId, template });
    };
    const onCancel = () => close(null);
    const onKey = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(null); }
      if (event.key !== 'Tab') return;
      const elements = [...modal.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled)')]
        .filter((element) => !element.closest('[hidden]'));
      const index = elements.indexOf(document.activeElement);
      const next = event.shiftKey ? index - 1 : index + 1;
      if (elements.length && (index === -1 || next < 0 || next >= elements.length)) {
        event.preventDefault();
        elements[event.shiftKey ? elements.length - 1 : 0].focus();
      }
    };
    closeSummaryLanguageConfirmation = close;
    form.addEventListener('submit', onSubmit);
    select.addEventListener('change', update);
    modelSelect?.addEventListener('change', () => {
      if (!selectedLanguages(selectedModel()).includes(select.value)) select.value = '';
      update();
    }, { signal: controller.signal });
    manageModels?.addEventListener('click', () => {
      close(null);
      openSettingsAtAiAddons();
    }, { signal: controller.signal });
    cancel.addEventListener('click', onCancel);
    modal.addEventListener('keydown', onKey);
  });
}

let lastSummaryErrorEvent = null;
let lastHistoryQaErrorEvent = null;

async function generateSummaryForMeeting(meetingId) {
  if (!meetingId) {
    addLog('Save a transcript before generating a summary.', 'warning');
    return;
  }

  const normalizedMeetingId = String(meetingId);

  if (summaryGenerationMeetingId) {
    addLog('Summary generation is already running.', 'warning');
    return;
  }

  summaryGenerationMeetingId = normalizedMeetingId;
  summaryGenerationCancelling = false;
  lastSummaryErrorEvent = null;
  updateSummaryGenerationButtons();

  addLog('Checking summary availability…');
  let aiStatus;
  try {
    await historySpeakers?.flushPendingSaves();
    aiStatus = await window.electronAPI.getAiAddonStatus();
  } catch (error) {
    addLog(`Summaries & Chat setup status unavailable: ${error.message}`, 'error');
    summaryGenerationMeetingId = null;
    summaryGenerationCancelling = false;
    updateSummaryGenerationButtons();
    return;
  }

  if (shouldAbortSummaryGenerationAfterPreflight({
    requestedMeetingId: normalizedMeetingId,
    activeMeetingId: summaryGenerationMeetingId,
    cancelling: summaryGenerationCancelling,
  })) {
    addLog('Summary generation cancelled. Transcript is unchanged.', 'warning');
    await restoreCurrentHistorySummary(normalizedMeetingId, 'Summary generation cancelled. Transcript is unchanged.');
    summaryGenerationMeetingId = null;
    summaryGenerationCancelling = false;
    updateSummaryGenerationButtons();
    return;
  }

  const summaryStatus = aiStatus && aiStatus.features && aiStatus.features.summary;
  const library = aiStatus?.summaryLibrary;
  aiAddonStatusSnapshot = aiStatus;
  if (library ? !usableSummaryModels(library).length : (!summaryStatus || !summaryStatus.setupComplete || summaryStatus.status !== 'ready')) {
    const hasOutdatedRuntime = library
      ? library.models?.some((model) => model && model.installed && summaryModelNeedsRepair(model)) === true
      : summaryStatus?.runtimeOutdated === true;
    const message = hasOutdatedRuntime
      ? 'This model needs Repair before it can run.'
      : getSummarySetupMessage(summaryStatus);
    addLog(message, summaryStatus && summaryStatus.status === 'unsupported' ? 'error' : 'warning');
    await restoreCurrentHistorySummary(normalizedMeetingId, message, { isError: hasOutdatedRuntime || summaryStatus?.status === 'error' });
    offerSummarySetupInSettings(normalizedMeetingId, message, {
      buttonLabel: hasOutdatedRuntime ? 'Open Repair in Settings' : 'Open AI Add-ons in Settings',
    });
    summaryGenerationMeetingId = null;
    summaryGenerationCancelling = false;
    updateSummaryGenerationButtons();
    return;
  }

  try {
    const policy = summaryStatus?.languagePolicy || usableSummaryModels(library)[0]?.languagePolicy;
    if (!policy || (!library && !policy.languages?.length)) throw new Error('No transcript languages have been checked for the installed model.');
    await historySpeakers?.flushPendingSaves();
    const meeting = await window.electronAPI.getMeeting(normalizedMeetingId);
    const sourceTranscriptHash = await hashSummaryTranscript(meeting?.transcript);
    if (summaryGenerationCancelling || summaryGenerationMeetingId !== normalizedMeetingId || rendererQuitCommitted) throw new Error('Summary generation cancelled.');
    const preferredLanguage = window.summaryLanguageHelpers.reusableSummaryLanguage(meeting, sourceTranscriptHash, policy);
    const selection = await confirmSummaryTranscriptLanguage(meeting, policy, preferredLanguage, sourceTranscriptHash, library);
    const transcriptLanguage = selection?.transcriptLanguage;
    if (!transcriptLanguage || summaryGenerationCancelling || summaryGenerationMeetingId !== normalizedMeetingId || rendererQuitCommitted) {
      await restoreCurrentHistorySummary(normalizedMeetingId, 'Summary generation cancelled. Transcript is unchanged.', { showTab: false });
      return;
    }
    if (meetingIdsEqual(currentMeetingId, normalizedMeetingId)) showSummaryMessage(`Generating local summary in ${policy.names[transcriptLanguage]}…`);
    addLog(`Generating local summary in ${policy.names[transcriptLanguage]}...`);
    lastSummaryErrorEvent = null;
    const summaryProfileSelect = document.getElementById('summary-profile-select');
    const result = await window.electronAPI.generateSummary({
      meetingId: normalizedMeetingId,
      transcriptLanguage,
      sourceTranscriptHash,
      modelId: selection.modelId || undefined,
      template: selection.template,
      profile: (summaryProfileSelect && summaryProfileSelect.value) || summaryStatus.profile || DEFAULT_SUMMARY_PROFILE,
    });

    if (meetingIdsEqual(currentMeetingId, normalizedMeetingId)) {
      const fullMeeting = await window.electronAPI.getMeeting(normalizedMeetingId);
      syncMeetingInList((result && result.meeting) || fullMeeting);
      if (meetingIdsEqual(currentMeetingId, normalizedMeetingId)) {
        updateSummaryLanguageCaptions(fullMeeting);
        renderSummaryMarkdown((fullMeeting && fullMeeting.summary) || '', { stale: fullMeeting && fullMeeting.summaryStale });
        updateSummaryTagMismatchBanner(fullMeeting);
        activateHistoryDetailTab('summary');
      }
    } else if (currentRecordingMeeting && meetingIdsEqual(currentRecordingMeeting.id, normalizedMeetingId)) {
      syncMeetingInList(result && result.meeting);
      activateTab('history');
      await selectMeeting(normalizedMeetingId);
      if (meetingIdsEqual(currentMeetingId, normalizedMeetingId)) activateHistoryDetailTab('summary');
    } else {
      syncMeetingInList(result && result.meeting);
    }

    addLog('Summary generated!');
  } catch (error) {
    console.error('Failed to generate summary:', error);
    const wasCancelled = error && (error.code === 'AI_ADDON_SETUP_CANCELLED' || error.name === 'AbortError' || /cancell?ed/i.test(error.message || ''));
    if (wasCancelled) {
      addLog('Summary generation cancelled. Transcript is unchanged.', 'warning');
      await restoreCurrentHistorySummary(normalizedMeetingId, 'Summary generation cancelled. Transcript is unchanged.');
      return;
    }

    const matchingErrorEvent = lastSummaryErrorEvent
      && (!lastSummaryErrorEvent.meetingId || meetingIdsEqual(lastSummaryErrorEvent.meetingId, normalizedMeetingId))
      ? lastSummaryErrorEvent
      : null;
    lastSummaryErrorEvent = null;
    const failureView = formatSummaryFailureView({
      errorCode: matchingErrorEvent?.errorCode || error?.code,
      errorDetails: matchingErrorEvent?.errorDetails || error?.details,
      fallbackMessage: stripIpcErrorPrefix(error.message),
    });
    if (failureView.coded) {
      const logMessage = failureView.detailsLine
        ? `${failureView.message} (${failureView.detailsLine})`
        : failureView.message;
      addLog(logMessage, 'error');
      await restoreCurrentHistorySummary(normalizedMeetingId, failureView.message, { isError: true });
      offerSummarySetupInSettings(normalizedMeetingId, failureView.message, {
        showButton: failureView.showRepairButton,
        buttonLabel: 'Open Repair in Settings',
        detailsLine: failureView.detailsLine,
      });
      return;
    }

    const message = `Summary generation failed. Transcript is unchanged. ${stripIpcErrorPrefix(error.message)}`;
    addLog(message, 'error');
    await restoreCurrentHistorySummary(normalizedMeetingId, message, { isError: true });
  } finally {
    summaryGenerationMeetingId = null;
    summaryGenerationCancelling = false;
    lastSummaryErrorEvent = null;
    updateSummaryGenerationButtons();
  }
}

// Enqueue transcription after stop. PR2: unlock Start as soon as pending persist
// succeeds; main owns the composite job and Activity is driven by queue-state.
async function transcribeAudio(options = {}) {
  // The selection captured when recording started (Parakeet v3, Decision T1).
  const capturedSelection = options.transcriptionSelection
    || activeRecordingTranscriptionSelection
    || snapshotTranscriptionSelection();
  const language = capturedSelection?.language || 'auto';
  const capturedEngine = capturedSelection?.engine || 'parakeet';
  const modelSize = capturedEngine === 'qwen3-asr'
    ? (capturedSelection?.modelId === 'qwen3-asr-1.7b' ? 'Qwen3-ASR 1.7B' : 'Qwen3-ASR 0.6B')
    : 'Parakeet v3';
  const stopErrorNote = typeof options.stopErrorNote === 'string' ? options.stopErrorNote : '';

  const selection = isSupportedTranscriptionLanguage(language, capturedEngine) ? { ok: true } : { ok: false };
  if (!selection.ok) {
    reportUnsupportedTranscriptionSelection(selection);
    activeRecordingTranscriptionSelection = null;
    setRecordingState('idle');
    return;
  }

  if (!currentAudioFile) {
    addLog('Error: No audio file to transcribe', 'error');
    setTranscriptMessage('No audio file available for transcription.', true);
    activeRecordingTranscriptionSelection = null;
    setRecordingState('idle');
    return;
  }

  try {
    const capturedTag = activeRecordingTag;
    const skipTranscription = options.skipTranscription === true;
    addLog(skipTranscription
      ? 'Saving recording (audio only)…'
      : `Saving recording and queuing transcription (${language}, ${modelSize})…`);
    addLog(`File: ${currentAudioFile}`);

    const result = await window.electronAPI.finalizeRecordingTranscription({
      audioPath: currentAudioFile,
      duration: currentRecordingDurationSeconds || 0,
      language,
      modelSize,
      ...(capturedTag ? { tag: capturedTag } : {}),
      transcriptionErrorNote: stopErrorNote,
      transcriptionSelection: capturedSelection || null,
      ...(skipTranscription ? { skipTranscription: true } : {}),
    });
    if (!result || result.success !== false || result.meeting || result.pendingMeeting) {
      activeRecordingTag = null;
      selectedRecordingTag = null;
      renderRecordingTagControl();
    }

    if (result && result.success === false) {
      throw Object.assign(new Error(result.error || 'Could not save recording.'), {
        code: result.code || 'TRANSCRIPTION_FAILED',
        meeting: result.meeting || result.pendingMeeting || null,
      });
    }

    const meeting = result && result.meeting;
    const savedAudioOnly = Boolean(skipTranscription || (result && result.audioOnly));
    if (meeting && meeting.audioPath) {
      currentAudioFile = meeting.audioPath;
    }
    if (meeting && meeting.id) {
      currentRecordingMeeting = meeting;
      applyCurrentRecordingTitle();
      if (savedAudioOnly) {
        addLog('Audio saved to History without a transcript.');
        setTranscriptMessage('Audio saved to History without a transcript.', false);
      } else {
        addLog(`Queued transcription for ${meeting.title || meeting.id}`);
      }
      // Merge locally so History/Activity update without blocking Start on list-meetings.
      const existingIdx = meetings.findIndex((entry) => meetingIdsEqual(entry.id, meeting.id));
      if (existingIdx >= 0) {
        meetings[existingIdx] = { ...meetings[existingIdx], ...meeting };
      } else {
        meetings = [meeting, ...meetings];
      }
      renderMeetingList();
      renderActivityList();
    } else {
      addLog(savedAudioOnly
        ? 'Audio saved to History without a transcript.'
        : 'Recording saved; transcription queued.');
    }

    // Unlock Start immediately after pending persist; refresh History in the background.
    setRecordingState('idle');
    void loadMeetingHistory().catch((historyError) => {
      console.warn('Background history refresh after enqueue failed:', historyError);
    });
  } catch (error) {
    console.error('Failed to enqueue transcription:', error);

    if (error && (
      error.code === 'UNSUPPORTED_LANGUAGE'
      || error.code === 'UNSUPPORTED_MODEL'
      || error.code === 'PARAKEET_UNSUPPORTED_LANGUAGE'
      || error.code === 'WHISPER_RETIRED'
    )) {
      // Stale/policy-skewed selection rejected by main: show the supported-
      // selection explanation instead of a generic enqueue failure.
      reportUnsupportedTranscriptionSelection({ message: error.message });
      try {
        await loadMeetingHistory();
      } catch (historyError) {
        console.warn('Could not refresh history after enqueue failure:', historyError);
      }
      setRecordingState('idle');
      return;
    }

    addLog(`Error: ${error.message}`, 'error');

    if (error && error.code === 'PENDING_MEETING_PERSIST_FAILED') {
      setTranscriptMessage(
        `Recording was saved on disk, but could not be added to History yet. Scanning for it now. ${error.message}`,
        true,
      );
      loadMeetingHistory({ scan: true }).catch((scanError) => {
        console.warn('Could not scan recordings after pending persist failure:', scanError);
      });
      setRecordingState('idle');
      return;
    }

    if (error && error.meeting) {
      currentRecordingMeeting = error.meeting;
      applyCurrentRecordingTitle();
    }
    try {
      await loadMeetingHistory();
    } catch (historyError) {
      console.warn('Could not refresh history after enqueue failure:', historyError);
    }
    setRecordingState('idle');
  } finally {
    activeRecordingTranscriptionSelection = null;
  }
}

// Retry is offered only when main would accept it: a language Parakeet v3
// cannot transcribe is explained in the transcript panel instead.
function applyHistoryRetryButtonState(retryBtn, meeting) {
  if (!retryBtn) return;
  const retryable = isMeetingTranscriptionRetryable(meeting);
  const availability = retryable ? resolveTranscriptionRetryAvailability(meeting) : { available: false };
  const audioOnly = typeof isAudioOnlyMeeting === 'function'
    && (isAudioOnlyMeeting(meeting) || audioOnlyTranscriptionsInFlight.has(String(meeting?.id || '')));
  const view = typeof getHistoryRetryButtonView === 'function'
    ? getHistoryRetryButtonView(meeting, {
      retryAvailable: availability.available,
      ...(audioOnly ? { audioOnlyState: getAudioOnlyTranscriptionState(meeting) } : {}),
    })
    : {
      visible: Boolean(retryable && availability.available),
      disabled: false,
      label: 'Retry transcription',
      title: '',
      isAudioOnly: false,
    };
  retryBtn.style.display = view.visible ? 'inline-flex' : 'none';
  retryBtn.disabled = Boolean(view.disabled);
  retryBtn.textContent = view.label;
  retryBtn.title = view.title || '';
  // Without a transcript every other action is blocked, so transcription is the primary one.
  const needsTranscript = typeof currentMeetingTranscriptGate !== 'undefined' && currentMeetingTranscriptGate.state === 'transcribe';
  retryBtn.classList?.toggle('btn-primary', Boolean((view.isAudioOnly || needsTranscript) && !view.disabled));
  if (view.busy) {
    retryBtn.setAttribute('aria-busy', 'true');
  } else {
    retryBtn.removeAttribute?.('aria-busy');
  }
}

async function retryMeetingTranscription() {
  if (!currentMeetingId) {
    addLog('Select a recording first.', 'warning');
    return;
  }

  const retryBtn = document.getElementById('retry-transcription-btn');
  const meeting = findMeetingById(currentMeetingId);
  if (!meeting || !isMeetingTranscriptionRetryable(meeting)) {
    return;
  }
  const availability = resolveTranscriptionRetryAvailability(meeting);
  if (!availability.available) {
    addLog(availability.reason, 'warning');
    return;
  }
  const audioOnly = typeof isAudioOnlyMeeting === 'function' && isAudioOnlyMeeting(meeting);
  const meetingId = String(currentMeetingId);
  if (audioOnly) {
    const audioOnlyState = getAudioOnlyTranscriptionState(meeting);
    const { action } = getHistoryRetryButtonView(meeting, { audioOnlyState });
    if (action === 'setup') {
      openSettingsAtTranscription({ focusRepair: audioOnlyState === 'repair' });
      return;
    }
    if (action !== 'transcribe') {
      refreshCurrentMeetingAudioOnlyUI();
      return;
    }
    audioOnlyTranscriptionsInFlight.add(meetingId);
    refreshCurrentMeetingAudioOnlyUI();
  } else if (retryBtn) {
    retryBtn.disabled = true;
    retryBtn.textContent = 'Retrying…';
  }
  addLog(audioOnly ? `Transcribing ${meeting.title}…` : `Retrying transcription for ${meeting.title}…`);

  try {
    const result = await window.electronAPI.retryTranscription(
      buildOrdinaryRetryOptions(currentMeetingId),
    );
    audioOnlyTranscriptionsInFlight.delete(meetingId);
    addLog(audioOnly ? 'Transcription completed.' : 'Transcription retry completed.');
    if (result && result.diarization) {
      addLog('Speaker-guided transcript saved!');
    } else if (result && result.diarizationError) {
      addLog(`Speaker Identification failed. The transcript was saved without speaker labels. ${result.diarizationError}`, 'warning');
    }
    if (result && result.meeting) {
      syncMeetingInList(result.meeting);
    }
    await loadMeetingHistory();
    await selectMeeting(currentMeetingId);
  } catch (error) {
    addLog(`${audioOnly ? 'Transcription' : 'Retry transcription'} failed: ${error.message}`, 'error');
    if (audioOnlyTranscriptionsInFlight.delete(meetingId)) {
      // The attempt may have replaced the audio-only marker; reload before enabling the button again.
      await loadMeetingHistory();
      if (String(currentMeetingId) === meetingId) {
        await refreshMeetingDetails(meetingId);
      }
    }
  } finally {
    if (retryBtn) {
      applyHistoryRetryButtonState(retryBtn, findMeetingById(currentMeetingId) || meeting);
    }
  }
}

// Copy transcript to clipboard (legacy Home panel removed)
function copyTranscript() {
  addLog('Open the recording in History to copy its transcript.', 'warning');
}

// Copy meeting transcript to clipboard
function copyMeetingTranscript() {
  const transcriptEl = document.getElementById('meeting-transcript');
  const text = transcriptEl.dataset.markdown
    ? window.subtitleExportHelpers.applySpeakerNamesToMarkdown(transcriptEl.dataset.markdown, historySpeakers?.names)
    : transcriptEl.textContent;

  navigator.clipboard.writeText(text).then(() => {
    // Visual feedback
    const btn = document.getElementById('copy-transcript-btn');
    setCopyButtonState(btn, 'Copied!', true);

    setTimeout(() => {
      // The user may have opened a recording without a transcript meanwhile.
      setCopyButtonState(btn, 'Copy', !currentMeetingTranscriptGate.available);
    }, COPY_SUCCESS_TIMEOUT_MS);
  }).catch(err => {
    console.error('Failed to copy:', err);
    alert('Failed to copy transcript to clipboard');
  });
}

function getCurrentSummaryMarkdown() {
  const summaryEl = document.getElementById('meeting-summary');
  return (summaryEl && summaryEl.dataset.markdown) || '';
}

function copyMeetingSummary() {
  const text = getCurrentSummaryMarkdown();
  if (!text.trim()) {
    addLog('No summary available to copy.', 'warning');
    return;
  }

  navigator.clipboard.writeText(text).then(() => {
    const btn = document.getElementById('copy-summary-btn');
    setCopyButtonState(btn, 'Copied!', true);

    setTimeout(() => {
      setCopyButtonState(btn, 'Copy', false);
      updateSummaryActionState();
    }, COPY_SUCCESS_TIMEOUT_MS);
  }).catch(err => {
    console.error('Failed to copy summary:', err);
    addLog(`Failed to copy summary: ${err.message}`, 'error');
    alert('Failed to copy summary to clipboard');
  });
}

async function saveMeetingSummaryToFile() {
  const meetingId = currentMeetingId;
  if (!meetingId) {
    addLog('Select a recording first.', 'warning');
    return;
  }

  let meeting;
  try {
    meeting = await window.electronAPI.getMeeting(meetingId);
  } catch (err) {
    console.error('Failed to load summary for save:', err);
    addLog(`Failed to load summary: ${err.message}`, 'error');
    return;
  }

  const content = meeting?.summary || '';
  if (!content.trim()) {
    addLog('No summary available to save.', 'warning');
    return;
  }

  try {
    const result = await window.electronAPI.saveTranscriptAs({
      suggestedName: `${meeting.title || 'Summary'} Summary`,
      content,
      title: 'Save Summary',
    });
    if (result && !result.canceled && result.filePath) {
      addLog(`Summary saved to ${result.filePath}`);
    }
  } catch (err) {
    console.error('Summary save failed:', err);
    addLog(`Failed to save summary: ${err.message}`, 'error');
    alert(`Failed to save summary: ${err.message}`);
  }
}

let activeTranscriptExportContext = null;
let transcriptExportTriggerElement = null;
let transcriptExportBusy = false;

function updateTranscriptExportSubtitleControls() {
  const form = document.getElementById('transcript-export-form');
  const prefsEl = document.getElementById('transcript-export-subtitle-prefs');
  const timestampsRow = document.getElementById('transcript-export-include-timestamps-row');
  const timestampsInput = document.getElementById('transcript-export-include-timestamps');
  const speakersRow = document.getElementById('transcript-export-include-speakers-row');
  const vttVoiceRow = document.getElementById('transcript-export-vtt-voice-row');
  if (!form || !prefsEl) return;
  const selected = form.querySelector('input[name="transcript-export-format"]:checked');
  const format = selected ? selected.value : 'md';
  const showTimestampToggle = format === 'md' || format === 'txt';
  const showSpeakerToggle = format === 'srt' || format === 'vtt' || format === 'json';
  prefsEl.hidden = !showTimestampToggle && !showSpeakerToggle;
  if (timestampsRow) {
    timestampsRow.hidden = !showTimestampToggle;
  }
  if (timestampsInput) {
    timestampsInput.disabled = !showTimestampToggle;
  }
  if (speakersRow) {
    speakersRow.hidden = !showSpeakerToggle;
  }
  if (vttVoiceRow) {
    vttVoiceRow.hidden = format !== 'vtt';
  }
}

function renderTranscriptExportFormatOptions(config, selectedFormat = 'md') {
  const optionsContainer = document.getElementById('transcript-export-options');
  const noticeEl = document.getElementById('transcript-export-notice');
  const noticeTextEl = document.getElementById('transcript-export-notice-text');
  const retranscribeBtn = document.getElementById('transcript-export-retranscribe-btn');
  if (!optionsContainer) return;

  clearElement(optionsContainer);
  const availableFormats = new Set(
    config.options.filter((opt) => opt.available).map((opt) => opt.format),
  );
  const chosenFormat = availableFormats.has(selectedFormat) ? selectedFormat : config.defaultFormat;

  for (const option of config.options) {
    const label = document.createElement('label');
    label.className = 'transcript-export-option';
    if (!option.available) label.classList.add('is-disabled');
    if (option.format === chosenFormat) label.classList.add('is-selected');

    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'transcript-export-format';
    input.value = option.format;
    input.disabled = !option.available;
    input.checked = option.format === chosenFormat;
    if (!option.available && option.disabledReason) {
      input.title = option.disabledReason;
    }

    const body = document.createElement('span');
    body.className = 'transcript-export-option-body';

    const header = document.createElement('span');
    header.className = 'transcript-export-option-header';

    const nameEl = document.createElement('span');
    nameEl.className = 'transcript-export-option-label';
    nameEl.textContent = option.label;
    header.appendChild(nameEl);

    const extEl = document.createElement('span');
    extEl.className = 'transcript-export-option-ext';
    extEl.textContent = option.extLabel;
    header.appendChild(extEl);

    if (!option.available) {
      const badgeEl = document.createElement('span');
      badgeEl.className = 'transcript-export-option-badge';
      badgeEl.textContent = 'Unavailable';
      header.appendChild(badgeEl);
    }

    const descEl = document.createElement('span');
    descEl.className = 'transcript-export-option-desc';
    descEl.textContent = option.description;

    body.appendChild(header);
    body.appendChild(descEl);
    label.appendChild(input);
    label.appendChild(body);
    optionsContainer.appendChild(label);
  }

  if (noticeEl && noticeTextEl) {
    const noticeText = config.captionsUnavailableNotice || '';
    noticeTextEl.textContent = noticeText;
    noticeEl.hidden = !noticeText;
  }
  if (retranscribeBtn) {
    retranscribeBtn.hidden = !config.canRetranscribe;
    retranscribeBtn.disabled = false;
  }
  updateTranscriptExportSubtitleControls();
}

function closeTranscriptExportDialog({ restoreFocus = true } = {}) {
  const modal = document.getElementById('transcript-export-modal');
  if (!modal) return;
  modal.classList.add('hidden');
  activeTranscriptExportContext = null;
  transcriptExportBusy = false;
  const trigger = transcriptExportTriggerElement;
  transcriptExportTriggerElement = null;
  if (restoreFocus && trigger && typeof trigger.focus === 'function' && !trigger.disabled) {
    trigger.focus();
  }
}

function openTranscriptExportDialog({ suggestedName, content, meeting = null, triggerElement = null }) {
  const modal = document.getElementById('transcript-export-modal');
  const form = document.getElementById('transcript-export-form');
  const nameEl = document.getElementById('transcript-export-meeting-name');
  const errorEl = document.getElementById('transcript-export-error');
  const includeTimestampsEl = document.getElementById('transcript-export-include-timestamps');
  const includeSpeakersEl = document.getElementById('transcript-export-include-speakers');
  const useVoiceTagsEl = document.getElementById('transcript-export-use-voice-tags');
  const confirmBtn = document.getElementById('transcript-export-confirm');
  if (!modal || !form) return false;

  const meetingId = meeting && meeting.id ? String(meeting.id).trim() : '';
  const config = buildExportFormatOptions({
    captionsAvailable: Boolean(meeting && meeting.captionsAvailable),
    captionsStatus: (meeting && meeting.captionsStatus) || 'missing',
    hasAudio: Boolean(meetingId && meeting && meeting.audioPath),
  });
  const retryAvailability = meeting && typeof resolveTranscriptionRetryAvailability === 'function'
    ? resolveTranscriptionRetryAvailability(meeting)
    : { available: true, reason: '' };
  if (config.canRetranscribe && !retryAvailability.available) {
    config.canRetranscribe = false;
    config.captionsUnavailableNotice = retryAvailability.reason
      ? `Subtitle timings can't be regenerated from audio. ${retryAvailability.reason}`
      : 'Subtitle timings can\'t be regenerated for this recording.';
  }

  activeTranscriptExportContext = {
    suggestedName,
    content,
    meetingId,
    meeting,
    config,
  };
  transcriptExportTriggerElement = triggerElement || document.activeElement;
  transcriptExportBusy = false;

  const savedPrefs = typeof normalizeSettingsPreferences === 'function' && typeof loadSettings === 'function'
    ? normalizeSettingsPreferences(loadSettings())
    : { defaultExportFormat: config.defaultFormat, exportIncludeTimestamps: true, exportIncludeSpeakers: true };
  const preferredFormatOption = Array.isArray(config.options)
    ? config.options.find((opt) => opt.format === savedPrefs.defaultExportFormat && opt.available)
    : null;
  const initialFormat = preferredFormatOption ? preferredFormatOption.format : config.defaultFormat;

  if (nameEl) nameEl.textContent = suggestedName || 'Transcript';
  if (includeTimestampsEl) includeTimestampsEl.checked = savedPrefs.exportIncludeTimestamps !== false;
  if (includeSpeakersEl) includeSpeakersEl.checked = savedPrefs.exportIncludeSpeakers !== false;
  if (useVoiceTagsEl) useVoiceTagsEl.checked = false;
  if (errorEl) {
    errorEl.textContent = '';
    errorEl.hidden = true;
  }
  if (confirmBtn) {
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'Save as…';
  }

  renderTranscriptExportFormatOptions(config, initialFormat);
  modal.classList.remove('hidden');

  const checkedRadio = form.querySelector('input[name="transcript-export-format"]:checked');
  if (checkedRadio) {
    checkedRadio.focus();
  }
  return true;
}

async function retranscribeMeetingForCaptions(meetingId) {
  const id = String(meetingId || '').trim();
  if (!id || transcriptExportBusy) return;
  const retranscribeBtn = document.getElementById('transcript-export-retranscribe-btn');
  const errorEl = document.getElementById('transcript-export-error');
  const contextMeeting = activeTranscriptExportContext && activeTranscriptExportContext.meetingId === id
    ? activeTranscriptExportContext.meeting
    : null;
  if (contextMeeting && typeof resolveTranscriptionRetryAvailability === 'function') {
    const retryAvailability = resolveTranscriptionRetryAvailability(contextMeeting);
    if (!retryAvailability.available) {
      if (errorEl) {
        errorEl.textContent = retryAvailability.reason || 'This recording can\'t be re-transcribed with Parakeet v3.';
        errorEl.hidden = false;
      }
      return;
    }
  }
  transcriptExportBusy = true;
  if (retranscribeBtn) {
    retranscribeBtn.disabled = true;
    retranscribeBtn.textContent = 'Re-transcribing…';
  }
  if (errorEl) {
    errorEl.textContent = '';
    errorEl.hidden = true;
  }
  addLog(`Re-transcribing recording ${id} to generate subtitle timings…`);
  try {
    const result = await window.electronAPI.retryTranscription(buildOrdinaryRetryOptions(id));
    if (typeof clearInFlightQueueHistoryRefresh === 'function') {
      clearInFlightQueueHistoryRefresh();
    }
    if (result && result.meeting) {
      syncMeetingInList(result.meeting);
    }
    await loadMeetingHistory();
    let refreshed = null;
    if (String(currentMeetingId || '') === id) {
      refreshed = await refreshMeetingDetails(id);
    } else {
      refreshed = await fetchMeetingDetailsCoalesced(id).catch(() => null);
    }
    if (activeTranscriptExportContext && activeTranscriptExportContext.meetingId === id && refreshed) {
      activeTranscriptExportContext.content = refreshed.transcript || activeTranscriptExportContext.content;
      activeTranscriptExportContext.suggestedName = refreshed.title || activeTranscriptExportContext.suggestedName;
      activeTranscriptExportContext.config = buildExportFormatOptions({
        captionsAvailable: Boolean(refreshed.captionsAvailable),
        captionsStatus: refreshed.captionsStatus || 'missing',
        hasAudio: Boolean(refreshed.audioPath),
      });
      renderTranscriptExportFormatOptions(
        activeTranscriptExportContext.config,
        refreshed.captionsAvailable ? 'srt' : 'md',
      );
    }
    addLog('Re-transcription completed.');
  } catch (error) {
    if (errorEl) {
      errorEl.textContent = `Re-transcription failed: ${error && error.message ? error.message : error}`;
      errorEl.hidden = false;
    }
    addLog(`Re-transcription failed: ${error && error.message ? error.message : error}`, 'error');
  } finally {
    transcriptExportBusy = false;
    if (retranscribeBtn) {
      retranscribeBtn.disabled = false;
      retranscribeBtn.textContent = 'Re-transcribe from audio';
    }
  }
}

function setupTranscriptExportDialog() {
  const modal = document.getElementById('transcript-export-modal');
  const form = document.getElementById('transcript-export-form');
  const optionsEl = document.getElementById('transcript-export-options');
  const cancelBtn = document.getElementById('transcript-export-cancel');
  const retranscribeBtn = document.getElementById('transcript-export-retranscribe-btn');
  const confirmBtn = document.getElementById('transcript-export-confirm');
  const errorEl = document.getElementById('transcript-export-error');
  if (!modal || !form || modal.dataset.bound === 'true') return;
  modal.dataset.bound = 'true';

  optionsEl?.addEventListener('change', () => {
    for (const label of optionsEl.querySelectorAll('.transcript-export-option')) {
      const radio = label.querySelector('input[type="radio"]');
      label.classList.toggle('is-selected', Boolean(radio && radio.checked));
    }
    if (errorEl) {
      errorEl.textContent = '';
      errorEl.hidden = true;
    }
    updateTranscriptExportSubtitleControls();
  });

  cancelBtn?.addEventListener('click', () => {
    closeTranscriptExportDialog();
  });

  retranscribeBtn?.addEventListener('click', () => {
    if (activeTranscriptExportContext && activeTranscriptExportContext.meetingId) {
      void retranscribeMeetingForCaptions(activeTranscriptExportContext.meetingId);
    }
  });

  modal.addEventListener('click', (event) => {
    if (event.target === modal) {
      closeTranscriptExportDialog({ restoreFocus: false });
    }
  });

  modal.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeTranscriptExportDialog();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusables = [...modal.querySelectorAll('input:not(:disabled), button:not(:disabled)')]
      .filter((element) => !element.hidden && element.offsetParent !== null);
    if (focusables.length === 0) return;
    const activeIndex = focusables.indexOf(document.activeElement);
    if (event.shiftKey && activeIndex <= 0) {
      event.preventDefault();
      focusables[focusables.length - 1].focus();
    } else if (!event.shiftKey && activeIndex === focusables.length - 1) {
      event.preventDefault();
      focusables[0].focus();
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!activeTranscriptExportContext || transcriptExportBusy) return;
    const selectedRadio = form.querySelector('input[name="transcript-export-format"]:checked');
    const format = selectedRadio ? selectedRadio.value : 'md';
    const includeTimestamps = Boolean(document.getElementById('transcript-export-include-timestamps')?.checked ?? true);
    const includeSpeakers = Boolean(document.getElementById('transcript-export-include-speakers')?.checked ?? true);
    const useVoiceTags = Boolean(document.getElementById('transcript-export-use-voice-tags')?.checked);

    transcriptExportBusy = true;
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Saving…';
    }
    if (errorEl) {
      errorEl.textContent = '';
      errorEl.hidden = true;
    }

    try {
      const result = await window.electronAPI.saveTranscriptAs({
        suggestedName: activeTranscriptExportContext.suggestedName,
        content: activeTranscriptExportContext.content,
        format,
        meetingId: activeTranscriptExportContext.meetingId || undefined,
        includeTimestamps,
        includeSpeakers,
        useVoiceTags,
      });

      if (result && result.ok === false) {
        const message = result.error || 'Subtitle timing data is unavailable for this recording.';
        if (errorEl) {
          errorEl.textContent = message;
          errorEl.hidden = false;
        }
        addLog(message, 'warning');
        if (activeTranscriptExportContext.config) {
          renderTranscriptExportFormatOptions({
            ...activeTranscriptExportContext.config,
            captionsUnavailableNotice: message,
            canRetranscribe: Boolean(activeTranscriptExportContext.meetingId),
            options: activeTranscriptExportContext.config.options.map((opt) => (
              opt.format === 'srt' || opt.format === 'vtt'
                ? { ...opt, available: false, disabledReason: message }
                : opt
            )),
          }, 'md');
        }
        return;
      }

      if (result && !result.canceled && result.filePath) {
        addLog(`Transcript saved to ${result.filePath}`);
        closeTranscriptExportDialog();
      } else if (result && result.canceled) {
        transcriptExportBusy = false;
      }
    } catch (err) {
      console.error('Save failed:', err);
      if (errorEl) {
        errorEl.textContent = `Failed to save transcript: ${err.message}`;
        errorEl.hidden = false;
      }
      addLog(`Failed to save transcript: ${err.message}`, 'error');
    } finally {
      transcriptExportBusy = false;
      if (confirmBtn) {
        confirmBtn.disabled = false;
        confirmBtn.textContent = 'Save as…';
      }
    }
  });
}

// Save the currently selected history meeting's transcript via native dialog.
// Defaults the filename to the meeting's display label so renamed meetings
// save with the user-friendly name they chose.
async function saveMeetingTranscriptToFile() {
  if (!currentMeetingId) {
    addLog('Select a recording first.', 'warning');
    return;
  }

  const meeting = findMeetingById(currentMeetingId);
  let fullMeeting = meeting || null;
  let suggestedName = (meeting && meeting.title) || 'Transcript';
  const transcriptEl = document.getElementById('meeting-transcript');
  let content = (transcriptEl && transcriptEl.dataset.markdown) || '';

  try {
    const loaded = await window.electronAPI.getMeeting(currentMeetingId);
    if (loaded) {
      fullMeeting = loaded;
      suggestedName = loaded.title || suggestedName;
      if (!content && loaded.transcript) {
        content = loaded.transcript;
      }
    }
  } catch (err) {
    if (!content) {
      console.error('Failed to load transcript for save:', err);
      addLog(`Failed to load transcript: ${err.message}`, 'error');
      return;
    }
  }

  if (!content.trim()) {
    addLog('Transcript is empty.', 'warning');
    return;
  }

  openTranscriptExportDialog({
    suggestedName,
    content,
    meeting: fullMeeting,
    triggerElement: document.getElementById('save-meeting-transcript-btn'),
  });
}

function getRenderedTranscriptFallbackText() {
  // Home Activity replaced the inline transcript panel (PR2).
  return '';
}

// Save transcript via native Save dialog. Default filename uses the
// current recording's display label (renamed or auto-generated) so users
// get a meaningful name without further typing.
async function saveTranscript() {
  // Prefer the rich markdown saved on disk by the backend transcriber when
  // available, falling back to whatever is currently in the transcript pane.
  let content = currentRecordingTranscriptMarkdown || '';
  let suggestedName = 'Transcript';
  let fullMeeting = currentRecordingMeeting || null;

  if (currentRecordingMeeting && currentRecordingMeeting.id) {
    suggestedName = currentRecordingMeeting.title || suggestedName;
    try {
      const loaded = await window.electronAPI.getMeeting(currentRecordingMeeting.id);
      if (loaded) {
        fullMeeting = loaded;
        suggestedName = loaded.title || suggestedName;
        if (!content && loaded.transcript) {
          content = loaded.transcript;
          currentRecordingTranscriptMarkdown = loaded.transcript;
        }
      }
    } catch (err) {
      if (!content) {
        console.warn('Failed to load saved transcript markdown, falling back to rendered text:', err);
      }
    }
  }

  if (!content) {
    // Last-resort fallback for unsaved/legacy states where only rendered text exists.
    content = getRenderedTranscriptFallbackText();
  }

  if (!content.trim()) {
    addLog('Nothing to save yet.', 'warning');
    return;
  }

  openTranscriptExportDialog({
    suggestedName,
    content,
    meeting: fullMeeting,
  });
}

// Delete meeting
async function deleteMeetingHandler(meetingId, fallbackTitle = '') {
  const idToDelete = meetingId != null ? String(meetingId) : currentMeetingId;
  if (!idToDelete) {
    console.error('No meeting ID to delete');
    return;
  }

  const meeting = findMeetingById(idToDelete);
  const displayTitle = (meeting && meeting.title) || String(fallbackTitle || '').trim() || idToDelete;

  if (confirm(`Delete "${displayTitle}"? This cannot be undone.`)) {
    try {
      // Release audio player file lock before deleting (Windows issue)
      const audioPlayer = document.getElementById('audio-player');
      if (audioPlayer.src) {
        audioPlayer.pause();
        audioPlayer.removeAttribute('src');
        audioPlayer.load();
      }

      addLog(`Deleting recording: ${displayTitle}...`);

      // Small delay to ensure OS releases the file handle
      await new Promise(resolve => setTimeout(resolve, 300));

      await window.electronAPI.deleteMeeting(idToDelete);

      // Clear the view immediately
      if (meetingIdsEqual(currentMeetingId, idToDelete)) {
        meetingDetails.style.display = 'none';
        document.getElementById('meeting-details-empty').style.display = 'flex';
        currentMeetingId = null;
        clearHistorySpeakers();
      }

      // Remove from local list immediately
      meetings = meetings.filter((m) => !meetingIdsEqual(m.id, idToDelete));
      if (typeof invalidateMeetingDetailCache === 'function') {
        invalidateMeetingDetailCache(idToDelete);
      }
      if (typeof clearInFlightQueueHistoryRefresh === 'function') {
        clearInFlightQueueHistoryRefresh();
      }
      renderMeetingList();
      await loadMeetingHistory();

      addLog('Recording deleted.');
    } catch (error) {
      console.error('Delete failed:', error);
      addLog(`Error: ${error.message}`, 'error');
      alert('Could not delete recording: ' + error.message);
    }
  }
}

// Timer functions
function startTimer() {
  stopTimer();
  const renderElapsed = () => {
    const elapsedMs = Math.max(0, Date.now() - (recordingStartTime || Date.now()));
    const elapsedText = formatElapsedDuration(elapsedMs / 1000);
    if (timer) {
      timer.textContent = elapsedText;
    }
    if (recordingState === 'recording') {
      updateRecordingPresenceUI(elapsedText);
    }
  };
  renderElapsed();
  timerInterval = setInterval(renderElapsed, 1000);
}

function stopTimer() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
}

function stopRecordingPresencePoll() {
  if (recordingPresencePollTimer) {
    clearInterval(recordingPresencePollTimer);
    recordingPresencePollTimer = null;
  }
}

// Runs the shipped init hydration composition: one-shot guard, capture probe,
// recovery discovery (never gating), admission flag, and control refresh.
async function ensureRecordingHydration() {
  if (hydratedCaptureState) {
    return;
  }
  hydratedCaptureState = true;
  try {
    if (!audioVisualizer) {
      audioVisualizer = new AudioVisualizer();
    }
    setupEventListeners();
    setupRecordingRecoveryUi();
    const captureHydrated = await hydrateRecordingStateFromMain();
    try {
      await queryRecordingRecoveryState();
    } catch (recoveryError) {
      // Recovery discovery must never gate capture: recording controls stay
      // driven by the authoritative capture probe alone. Recovery retries
      // through its banner/refresh path.
      console.error('Failed to query recording recovery state:', recoveryError);
      addLog(`Could not check for interrupted recordings: ${recoveryError.message}`, 'warning');
    }
    if (!captureHydrated) {
      hydratedCaptureState = false;
      recordingHydrationFailed = true;
      addLog('Could not confirm whether a recording is in progress. Recording stays unavailable until the state can be confirmed.', 'error');
      if (typeof statusText !== 'undefined' && statusText) {
        statusText.textContent = 'Could not confirm recording state. Reload to retry.';
      }
      return;
    }
    recordingHydrated = true;
    if (recordingHydrationFailed) {
      recordingHydrationFailed = false;
      addLog('Recording state confirmed. Ready to record!');
    }
    updateButtonUI();
    updateControlsState();
  } catch (hydrateError) {
    console.error('Failed to hydrate recording state:', hydrateError);
    hydratedCaptureState = false;
  }
}

async function hydrateRecordingStateFromMain() {
  if (!window.electronAPI?.getRecordingState) {
    return false;
  }

  let mainState;
  try {
    mainState = await window.electronAPI.getRecordingState();
  } catch (error) {
    console.error('Failed to hydrate recording state from main:', error);
    return false;
  }

  if (!mainState || mainState.state === 'idle') {
    return true;
  }

  if (mainState.state === 'recording' && canHydratedRendererStopRecording(mainState)) {
    activeRecordingSessionId = mainState.sessionId;
    recordingStartTime = Number(mainState.startedAt) || Date.now();
    // Main owns the authoritative capture mode; without it a hydrated renderer
    // would show a dead meter and "mic + system audio" for a single-source run.
    activeCaptureMode = normalizeCaptureMode(mainState.captureMode);
    if (typeof normalizeMutedSources === 'function') {
      activeRecordingMutedSources = normalizeMutedSources(mainState.mutedSources);
    }
    activeDesktopDegraded = Boolean(mainState.desktopDegraded);
    setRecordingState('recording');
    startTimer();
    if (audioVisualizer) {
      audioVisualizer.start(activeCaptureMode);
    }
    if (typeof syncSourceMuteControlsUI === 'function') {
      syncSourceMuteControlsUI();
    }
    addLog('Resumed an in-progress recording after window reload.');
    return true;
  }

  if (mainState.state === 'starting' || mainState.state === 'stopping' || mainState.state === 'cancelling') {
    activeRecordingSessionId = Number.isInteger(mainState.sessionId) ? mainState.sessionId : null;
    recordingStartTime = Number.isFinite(mainState.startedAt) ? mainState.startedAt : null;
    if (
      (mainState.state === 'stopping' || mainState.state === 'cancelling')
      && Number.isFinite(recordingStartTime)
    ) {
      frozenPresenceElapsedText = formatElapsedDuration((Date.now() - recordingStartTime) / 1000);
    }
    activeCaptureMode = normalizeCaptureMode(mainState.captureMode);
    setRecordingState(mainState.state);
    startRecordingPresencePoll();
    return true;
  }

  return true;
}

function startRecordingPresencePoll() {
  stopRecordingPresencePoll();
  recordingPresencePollTimer = setInterval(async () => {
    if (!window.electronAPI?.getRecordingState) {
      stopRecordingPresencePoll();
      return;
    }
    if (
      recordingState !== 'starting'
      && recordingState !== 'stopping'
      && recordingState !== 'cancelling'
    ) {
      stopRecordingPresencePoll();
      return;
    }

    let mainState;
    try {
      mainState = await window.electronAPI.getRecordingState();
    } catch (error) {
      console.warn('Recording state poll failed:', error);
      return;
    }

    if (!mainState) {
      return;
    }

    if (mainState.state === 'recording') {
      stopRecordingPresencePoll();
      activeRecordingSessionId = mainState.sessionId;
      recordingStartTime = Number(mainState.startedAt) || Date.now();
      frozenPresenceElapsedText = null;
      activeCaptureMode = normalizeCaptureMode(mainState.captureMode);
      if (typeof normalizeMutedSources === 'function') {
        activeRecordingMutedSources = normalizeMutedSources(mainState.mutedSources);
      }
      activeDesktopDegraded = Boolean(mainState.desktopDegraded);
      setRecordingState('recording');
      startTimer();
      if (audioVisualizer) {
        audioVisualizer.start(activeCaptureMode);
      }
      if (typeof syncSourceMuteControlsUI === 'function') {
        syncSourceMuteControlsUI();
      }
      addLog('Recording became active after window reload.');
      return;
    }

    if (mainState.state === 'idle' && (recordingState === 'stopping' || recordingState === 'cancelling')) {
      const wasCancelling = recordingState === 'cancelling';
      stopRecordingPresencePoll();
      setRecordingState('idle');
      if (wasCancelling) {
        addLog('Recording discard finished while this window was reloading.');
        return;
      }
      addLog('Recording finished while this window was reloading. Refreshing History…');
      try {
        await loadMeetingHistory({ scan: true });
      } catch (error) {
        console.warn('History refresh after hydrated stop failed:', error);
      }
      return;
    }

    if (mainState.state === 'idle' && recordingState === 'starting') {
      stopRecordingPresencePoll();
      setRecordingState('idle');
    }
  }, 1000);
}

// Add log message
function addLog(message, type = 'info') {
  const timestamp = new Date().toLocaleTimeString();
  const logEntry = document.createElement('div');
  logEntry.className = `log-entry ${type}`;
  logEntry.textContent = `[${timestamp}] ${message}`;
  progressLog.appendChild(logEntry);
  while (progressLog.children.length > MAX_PROGRESS_LOG_ENTRIES) {
    progressLog.removeChild(progressLog.firstChild);
  }
  progressLog.scrollTop = progressLog.scrollHeight;
}

// Tab switching
function setupTabs() {
  const tabButtons = document.querySelectorAll('.tab-btn');
  const railButtons = document.querySelectorAll('.rail-btn[data-tab]');
  const allNavButtons = [...tabButtons, ...railButtons];

  allNavButtons.forEach((button) => {
    button.addEventListener('click', () => {
      activateTab(button.dataset.tab);
    });
  });

  const activePane = document.querySelector('.tab-pane.active');
  const initialTab = activePane && typeof activePane.id === 'string' && activePane.id.endsWith('-tab')
    ? activePane.id.slice(0, -4)
    : 'record';
  const setupSection = document.querySelector('.setup-section.compact');
  if (setupSection) {
    setupSection.hidden = initialTab !== 'record';
  }
}

function setStatusBadge(badge, status) {
  if (!badge) {
    return;
  }

  badge.textContent = formatStatusLabel(status);
  badge.className = 'setting-badge';
  if (status === 'ready') {
    badge.classList.add('enabled');
  } else if (status === 'downloading' || status === 'validating') {
    badge.classList.add('installing');
  } else {
    badge.classList.add('disabled');
  }
}

function renderAiAddonProgress(feature) {
  const state = aiAddonDownloadState[feature];
  const progressEl = document.getElementById(`${feature}-progress`);
  const progressBar = document.getElementById(`${feature}-progress-bar`);
  const progressText = document.getElementById(`${feature}-progress-text`);
  const cancelButton = document.getElementById(`cancel-${feature === 'summary' ? 'summary' : 'diarization'}-btn`);
  if (feature === 'summary' && typeof summaryLibrary === 'function' && summaryLibrary()) {
    if (progressEl) {
      if (progressEl.style) progressEl.style.display = 'none';
      progressEl.hidden = true;
    }
    if (cancelButton) {
      if (cancelButton.style) cancelButton.style.display = 'none';
      cancelButton.hidden = true;
    }
    return;
  }
  const terminalMessage = /ready|failed|error|cancel|unsupported|not supported/i.test((state && state.message) || '');
  const isTerminal = Boolean(state && (state.terminal || state.error)) || terminalMessage;
  const showCancel = Boolean(state && state.active && !(state.terminal || state.error) && (!isTerminal || state.cancelling));

  const syncProgressView = ({ el, bar, textEl, cancelEl }) => {
    if (!state || !el || !bar || !textEl) {
      if (cancelEl) {
        cancelEl.style.display = showCancel ? 'inline-flex' : 'none';
        cancelEl.disabled = Boolean(state && state.cancelling);
        cancelEl.toggleAttribute?.('aria-busy', Boolean(state && state.cancelling));
      }
      return;
    }
    el.style.display = state.active ? 'block' : 'none';
    el.setAttribute?.('aria-busy', state.active && !state.cancelling ? 'true' : 'false');
    bar.style.width = `${Math.max(0, Math.min(100, state.percent || 0))}%`;
    textEl.textContent = state.cancelling ? 'Cancelling and cleaning up partial files…' : (state.message || 'Starting…');
    if (cancelEl) {
      cancelEl.style.display = showCancel ? 'inline-flex' : 'none';
      cancelEl.disabled = Boolean(state.cancelling);
      cancelEl.textContent = state.cancelling ? 'Cancelling…' : 'Cancel Download';
      cancelEl.toggleAttribute?.('aria-busy', Boolean(state.cancelling));
    }
  };

  syncProgressView({ el: progressEl, bar: progressBar, textEl: progressText, cancelEl: cancelButton });
  if (feature === 'diarization') {
    syncProgressView({
      el: document.getElementById('home-diarization-progress'),
      bar: document.getElementById('home-diarization-progress-bar'),
      textEl: document.getElementById('home-diarization-progress-text'),
      cancelEl: document.getElementById('home-cancel-diarization-btn'),
    });
  }
}

function setAiAddonProgressState(feature, updates = {}) {
  if (!aiAddonDownloadState[feature]) {
    return;
  }

  const starting = updates.active === true && updates.terminal === undefined && updates.error === undefined;
  aiAddonDownloadState[feature] = {
    ...aiAddonDownloadState[feature],
    ...(starting ? { terminal: false, error: false } : {}),
    ...updates,
  };
  renderAiAddonProgress(feature);
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  if (feature === 'diarization' && typeof updateHomeAiAddonCTA === 'function' && aiAddonStatusSnapshot) {
    updateHomeAiAddonCTA(aiAddonStatusSnapshot);
  }
  if (feature === 'summary' && aiAddonStatusSnapshot?.summaryLibrary) {
    if (typeof updateSummaryModelLibraryProgressInPlace === 'function') {
      updateSummaryModelLibraryProgressInPlace(aiAddonStatusSnapshot.summaryLibrary);
    } else if (typeof renderSummaryModelLibrary === 'function') {
      renderSummaryModelLibrary(aiAddonStatusSnapshot.summaryLibrary);
    }
  }
  if (typeof renderOnboardingWizardIfOpen === 'function') {
    renderOnboardingWizardIfOpen();
  }
}

const aiAddonProgressHideTimers = {
  diarization: null,
  summary: null,
};

function clearAiAddonProgressHideTimer(feature) {
  const timer = aiAddonProgressHideTimers[feature];
  if (timer) {
    clearTimeout(timer);
    aiAddonProgressHideTimers[feature] = null;
  }
}

function hideAiAddonProgressSoon(feature, delayMs = 2500) {
  clearAiAddonProgressHideTimer(feature);
  aiAddonProgressHideTimers[feature] = setTimeout(() => {
    aiAddonProgressHideTimers[feature] = null;
    const state = aiAddonDownloadState[feature];
    if (state && !state.cancelling) {
      setAiAddonProgressState(feature, { active: false, cancelling: false, terminal: false, error: false });
      if (aiAddonStatusSnapshot) {
        updateAiAddonSettings(aiAddonStatusSnapshot);
        updateHomeAiAddonCTA(aiAddonStatusSnapshot);
      }
    }
  }, delayMs);
}

function handleAiAddonProgress(progress) {
  if (!progress || (progress.feature !== 'summary' && progress.feature !== 'diarization')) {
    return;
  }

  if (typeof handleDownloadsIndicatorAiAddonProgress === 'function') {
    handleDownloadsIndicatorAiAddonProgress(progress);
  }

  const percent = Number.isFinite(progress.percent)
    ? progress.percent
    : aiAddonDownloadState[progress.feature].percent;
  const fallbackPercent = progress.phase === 'extracting-runtime' && !Number.isFinite(progress.percent) ? 90 : percent;
  const isActive = isAiAddonProgressPhase(progress) && progress.status !== 'ready';
  const isCancelled = progress.phase === 'cancelled';
  const isError = Boolean(progress.status === 'error' || progress.phase === 'error');
  const isTerminal = progress.status === 'ready'
    || isError
    || progress.status === 'notConfigured'
    || isCancelled
    || progress.phase === 'cancelled'
    || progress.phase === 'notConfigured'
    || progress.phase === 'unsupported';

  if (isTerminal) {
    const keepReadyProgress = progress.status === 'ready' && progress.phase !== 'cancelled';
    const holdProgress = keepReadyProgress || isError;
    let terminalPercent = aiAddonDownloadState[progress.feature].percent || 0;
    if (keepReadyProgress) {
      terminalPercent = 100;
    } else if (isError) {
      terminalPercent = Math.max(terminalPercent, 100);
    } else if (isCancelled) {
      terminalPercent = 0;
    }
    setAiAddonProgressState(progress.feature, {
      active: holdProgress || isCancelled,
      terminal: true,
      error: isError,
      cancelling: false,
      percent: terminalPercent,
      message: progress.message || '',
      modelId: progress.modelId || aiAddonDownloadState[progress.feature].modelId || null,
    });
    if (holdProgress || isCancelled) {
      hideAiAddonProgressSoon(progress.feature, progress.status === 'ready' ? 2500 : 5000);
    }
    if (progress.status !== 'ready') {
      setTimeout(() => refreshAiAddonSettings(), 0);
    }
    return;
  }

  if (isActive) {
    if (aiAddonDownloadState[progress.feature].cancelling) {
      return;
    }
    clearAiAddonProgressHideTimer(progress.feature);
    setAiAddonProgressState(progress.feature, {
      active: true,
      terminal: false,
      error: false,
      cancelling: false,
      percent: Math.max(0, Math.min(100, fallbackPercent || 0)),
      downloadedBytes: progress.downloadedBytes,
      totalBytes: progress.totalBytes,
      speedBytesPerSec: progress.speedBytesPerSec,
      etaSeconds: progress.etaSeconds,
      message: formatAiAddonProgressText(progress),
      modelId: progress.modelId || aiAddonDownloadState[progress.feature].modelId || null,
    });
  }
}

function renderFootprintRows(container, rows) {
  if (!container) {
    return;
  }

  clearElement(container);
  rows.filter((row) => row && row.value).forEach((row) => {
    const item = document.createElement('div');
    item.className = 'footprint-row';
    const labelEl = document.createElement('span');
    labelEl.className = 'footprint-label';
    labelEl.textContent = String(row.label || '');
    const valueEl = document.createElement('span');
    valueEl.className = 'footprint-value';
    valueEl.textContent = String(row.value || '');
    item.appendChild(labelEl);
    item.appendChild(valueEl);
    container.appendChild(item);
  });
}

function updateDiarizationFootprint(diarization) {
  const unsupportedRows = getUnsupportedAiAddonFootprintRows(diarization);
  if (unsupportedRows) {
    renderFootprintRows(document.getElementById('diarization-footprint'), unsupportedRows);
    return;
  }

  if (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode === null && typeof getCachedDistributionMode === 'function') {
    void getCachedDistributionMode().then(() => {
      if (cachedDistributionMode !== null) {
        updateDiarizationFootprint(aiAddonStatusSnapshot?.features?.diarization || diarization);
      }
    });
  }

  const storage = diarization && diarization.storage;
  const estimatedDownload = storage && storage.estimatedDownloadBytes;
  const installed = storage && storage.installedBytes;
  const estimatedInstalled = storage && storage.estimatedInstalledBytes;
  const platform = typeof getRendererPlatform === 'function' ? getRendererPlatform() : undefined;
  const acceleration = diarization && diarization.availability && diarization.availability.acceleration;
  const isStoreBuild = Boolean(typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild);
  const runtimeLabel = getDiarizationHardwareRequirement({ platform, acceleration, isStoreBuild });
  const downloadFallback = typeof getDiarizationDownloadSizeLabel === 'function'
    ? getDiarizationDownloadSizeLabel(
      { ...(diarization || {}), storage: { ...(storage || {}), estimatedDownloadBytes: null } },
      { platform },
    )
    : ((platform === 'darwin' || acceleration === 'mps' || acceleration === 'coreml')
      ? 'about 260 MB'
      : ((platform === 'win32' || platform === 'linux' || acceleration === 'cuda') ? 'about 31 MB' : ''));
  const downloadState = aiAddonDownloadState.diarization;
  const formattedFallbackDownload = downloadFallback
    ? `${downloadFallback[0].toUpperCase()}${downloadFallback.slice(1)}`
    : '';
  renderFootprintRows(document.getElementById('diarization-footprint'), [
    { label: 'Download', value: estimatedDownload ? `Up to ${formatBytes(estimatedDownload)}` : formattedFallbackDownload },
    { label: 'Progress', value: downloadState.active ? `${Math.round(downloadState.percent || 0)}%` : null },
    { label: 'Installed', value: installed ? formatBytes(installed) : (estimatedInstalled ? `about ${formatBytes(estimatedInstalled)}` : 'Not installed') },
    { label: 'Hardware', value: runtimeLabel },
    { label: 'Saved data', value: 'Existing recordings and speaker names remain untouched' },
  ]);
}

function updateSummaryFootprint(summary) {
  const unsupportedRows = getUnsupportedAiAddonFootprintRows(summary);
  if (unsupportedRows) {
    renderFootprintRows(document.getElementById('summary-footprint'), unsupportedRows);
    return;
  }

  const storage = summary && summary.storage;
  const estimatedModel = storage && storage.estimatedModelBytes;
  const estimatedRuntime = storage && storage.estimatedRuntimeBytes;
  const installed = storage && storage.installedBytes;
  const estimatedInstalled = storage && storage.estimatedInstalledBytes;
  const runtimeLabel = summary && summary.artifact && summary.artifact.acceleration === 'metal'
    ? 'Apple Silicon (Metal)'
    : 'NVIDIA GPU (CUDA)';
  const isStoreBuild = Boolean(
    (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild)
    || summary?.runtimeCache?.bundledRuntime
    || summary?.bundledRuntime
    || summary?.storage?.bundledRuntime,
  );
  const downloadState = aiAddonDownloadState.summary;
  renderFootprintRows(document.getElementById('summary-footprint'), [
    { label: 'Model', value: summary && summary.artifact && summary.artifact.label },
    { label: 'Model download', value: estimatedModel ? formatBytes(estimatedModel) : null },
    isStoreBuild
      ? { label: 'Runtime', value: 'Included with app' }
      : { label: 'Runtime download', value: estimatedRuntime ? formatBytes(estimatedRuntime) : null },
    { label: 'Progress', value: downloadState.active ? `${Math.round(downloadState.percent || 0)}%` : null },
    { label: 'Installed', value: installed ? formatBytes(installed) : (estimatedInstalled ? `about ${formatBytes(estimatedInstalled)}` : 'Not installed') },
    { label: 'Hardware', value: runtimeLabel },
  ]);
}

function updateAiAddonFootprintWarning(status) {
  const warningEl = document.getElementById('ai-addon-footprint-warning');
  if (!warningEl) {
    return;
  }

  const warnings = status && status.footprint && Array.isArray(status.footprint.warnings)
    ? status.footprint.warnings
    : [];
  if (!warnings.length) {
    warningEl.style.display = 'none';
    warningEl.textContent = '';
    return;
  }

  warningEl.textContent = warnings.join(' ');
  warningEl.style.display = 'block';
}

function setAiAddonControlsDisabled(disabled) {
  [
    'setup-diarization-btn',
    'home-setup-diarization-btn',
    'validate-diarization-btn',
    'remove-diarization-btn',
    'summary-profile-select',
    'setup-summary-btn',
    'validate-summary-btn',
    'remove-summary-btn',
  ].forEach((id) => {
    const element = document.getElementById(id);
    if (element) {
      element.disabled = disabled;
    }
  });
}

function applyAiAddonButtonState({ setupButton, validateButton, removeButton, controlState, setupLabel, validateLabel, removeLabel }) {
  const state = controlState || { canConfigure: false, canValidate: false, canRemove: false };
  const isBusyButton = (button) => Boolean(button && (button.classList?.contains('is-loading') || button.dataset?.loading === 'true'));
  if (setupButton) {
    const busy = isBusyButton(setupButton);
    setupButton.disabled = busy || !state.canConfigure;
    if (setupLabel && !busy) {
      setupButton.textContent = setupLabel;
    }
  }
  if (validateButton) {
    const busy = isBusyButton(validateButton);
    validateButton.disabled = busy || !state.canValidate;
    if (validateLabel && !busy) {
      validateButton.textContent = validateLabel;
    }
  }
  if (removeButton) {
    const busy = isBusyButton(removeButton);
    removeButton.disabled = busy || !state.canRemove;
    if (removeLabel && !busy) {
      removeButton.textContent = removeLabel;
    }
  }
}

function appendAiAddonLog(text) {
  const logDiv = document.getElementById('ai-addon-log');
  const logOutput = document.getElementById('ai-addon-log-output');
  if (!logDiv || !logOutput) {
    return;
  }

  const now = new Date();
  const timestamp = `${now.toLocaleDateString()} ${now.toLocaleTimeString()}`;
  const stamped = String(text ?? '').split('\n').map((line) => `[${timestamp}] ${line}`).join('\n');
  logDiv.style.display = 'block';
  logOutput.textContent += `${stamped}\n`;
  const rawLines = logOutput.textContent.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  if (rawLines.length > MAX_PROGRESS_LOG_ENTRIES) {
    logOutput.textContent = `${rawLines.slice(-MAX_PROGRESS_LOG_ENTRIES).join('\n')}\n`;
  }
  logOutput.scrollTop = logOutput.scrollHeight;
}

function shouldLogAiAddonProgress(progress) {
  if (!progress || (progress.feature !== 'summary' && progress.feature !== 'diarization') || !progress.message) {
    return false;
  }

  const state = aiAddonProgressLogState[progress.feature];
  const percent = Number.isFinite(progress.percent) ? Math.round(progress.percent) : null;
  const key = `${progress.phase || ''}:${progress.status || ''}:${progress.message}`;
  const now = Date.now();
  const terminal = progress.status === 'ready'
    || progress.status === 'error'
    || progress.status === 'notConfigured'
    || progress.phase === 'cancelled'
    || progress.phase === 'notConfigured'
    || progress.phase === 'unsupported';

  if (terminal || key !== state.lastKey) {
    state.lastKey = key;
    state.lastPercent = percent ?? state.lastPercent;
    state.lastAt = now;
    return true;
  }

  if (percent !== null && Math.abs(percent - state.lastPercent) >= 5 && now - state.lastAt >= AI_ADDON_PROGRESS_LOG_INTERVAL_MS) {
    state.lastPercent = percent;
    state.lastAt = now;
    return true;
  }

  return false;
}

function summaryLibrary() {
  return aiAddonStatusSnapshot?.summaryLibrary || null;
}

function usableSummaryModels(library = summaryLibrary()) {
  return (library?.models || []).filter((model) => model.installed && model.setupComplete && model.status === 'ready' && !summaryModelNeedsRepair(model) && (model.fit?.blocked !== true || (typeof isSummaryModelBlockedOnlyByLoadedModel === 'function' && isSummaryModelBlockedOnlyByLoadedModel(model))));
}

// An earlier runtime blocks a model only when Repair is reachable for it. A
// retired model keeps running on it (its runtime-only Repair stays optional), and
// a device that cannot take the pinned runtime has Repair disabled. Same rule as
// summaryModelNeedsRepair in history-detail-helpers.js and
// isSummaryRuntimeRepairRequired in main.
function summaryModelNeedsRepair(model) {
  return Boolean(model && model.runtimeOutdated === true && model.retired !== true && model.repairAvailable !== false);
}

function summaryModelName(id, library = summaryLibrary()) {
  return library?.models?.find((model) => model.modelId === id)?.modelName || id || 'No default';
}

function summaryModelHasFiles(model) {
  return Boolean(model.installed || model.removalPending || model.installedBytes > 0 || /removal is incomplete/i.test(model.error || ''));
}

let summaryDeviceCheckSnapshot = null;
let summaryDeviceCheckPending = false;
let summaryDeviceCheckGeneration = 0;
let summaryRuntimeCheckingTimer = null;
let summaryRuntimeCheckingAttempts = 0;

function syncSummaryRuntimeCheckingPoll(status) {
  const quitting = typeof rendererQuitCommitted !== 'undefined' && rendererQuitCommitted;
  const pending = !quitting
    && Array.isArray(status?.summaryLibrary?.models)
    && status.summaryLibrary.models.some((model) => model?.fit?.status === 'runtime_checking');
  if (!pending) {
    if (summaryRuntimeCheckingTimer !== null) {
      clearTimeout(summaryRuntimeCheckingTimer);
      summaryRuntimeCheckingTimer = null;
    }
    summaryRuntimeCheckingAttempts = 0;
    return;
  }
  if (pending && summaryRuntimeCheckingTimer === null && summaryRuntimeCheckingAttempts < 20 && typeof setTimeout === 'function') {
    summaryRuntimeCheckingAttempts += 1;
    summaryRuntimeCheckingTimer = setTimeout(() => {
      summaryRuntimeCheckingTimer = null;
      if (typeof refreshAiAddonSettings === 'function') void refreshAiAddonSettings();
    }, 600);
    summaryRuntimeCheckingTimer?.unref?.();
  }
}

function onSummaryModelUnloaded() {
  summaryDeviceCheckGeneration += 1;
  summaryDeviceCheckSnapshot = null;
  aiAddonStatusRefreshPromise = null;
}

async function unloadSummaryModelFromUi() {
  const generation = summaryDeviceCheckGeneration;
  const result = await window.electronAPI.unloadHistoryQaModel();
  if (generation !== summaryDeviceCheckGeneration) return false;
  if (result?.modelState) chatState.modelState = result.modelState;
  if (result?.unloaded !== false) {
    onSummaryModelUnloaded();
    return true;
  }
  return false;
}

function summaryFitLabel(status) {
  return ({
    fits: 'Verified fit',
    likely_fits: 'Compatible',
    tight: 'Tight fit',
    needs_more_memory: 'Needs more memory',
    runtime_needed: 'Runtime setup needed',
    runtime_checking: 'Checking CUDA runtime…',
    unavailable: 'Unavailable on this device',
    unknown: 'Couldn’t check memory',
  })[status] || 'Compatibility not checked';
}

function summaryDownloadConfirmation(model, library) {
  const size = (value) => value == null ? 'unknown' : formatBytes(value);
  const required = model.storageFit ? model.storageFit.requiredBytes : model.peakFreeBytes;
  const available = model.storageFit
    ? (model.storageFit.availableBytes ?? (required === 0 ? library.availableBytes : null))
    : library.availableBytes;
  const shortfall = available != null && required != null ? Math.max(0, required - available) : null;
  const isStoreBuild = isStoreSummaryModel(model);
  const isRuntimeOnlyRepair = isSummaryRuntimeOnlyRepair(model, isStoreBuild)
    || isRetiredSummaryRuntimeRepairOffered(model, isStoreBuild);
  const isRepairAction = Boolean(
    model.installed
    && !model.removalPending
    && (isRuntimeOnlyRepair || (!model.setupComplete && model.status === 'error') || (!isStoreBuild && model.runtimeOutdated === true)),
  );
  const modelDownloadBytes = isRuntimeOnlyRepair ? 0 : getRemainingSummaryModelDownloadBytes(model, isStoreBuild);
  return [
    isRepairAction ? `Repair ${model.modelName}?` : `Download ${model.modelName}?`,
    '',
    isRuntimeOnlyRepair ? 'Model download: 0 B (already installed)' : `Model download: ${size(modelDownloadBytes)}`,
    isStoreBuild ? 'Runtime: Included with app' : `Runtime download: ${size(model.runtimeDownloadBytes)}`,
    `Total additional download: ${size(model.additionalDownloadBytes)}`,
    `Peak free space needed: ${size(required)} (Available: ${size(available)})`,
    shortfall ? `Free another ${formatBytes(shortfall)} before setup.` : '',
    '',
    'Summaries & Chat run on this device. Your recordings stay on this device.',
    'You can cancel or retry at any time; existing recordings and any Ready models stay untouched.',
  ].filter((line, index, arr) => line !== '' || index === 1 || (index < arr.length - 1 && arr[index + 1] !== '')).join('\n');
}

function isStoreSummaryModel(model) {
  return Boolean(
    (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild)
    || model?.runtimeBundled === true
    || model?.bundledRuntime === true,
  );
}

function getRemainingSummaryModelDownloadBytes(model, isStoreBuild = isStoreSummaryModel(model)) {
  if (typeof model?.remainingModelDownloadBytes === 'number' && Number.isFinite(model.remainingModelDownloadBytes)) {
    return Math.max(0, model.remainingModelDownloadBytes);
  }
  const weightsComplete = Boolean(
    model?.installed
    && !model?.removalPending
    && (
      (model?.status === 'ready' && model?.setupComplete === true)
      || model?.modelWeightsValid === true
    ),
  );
  if (weightsComplete) {
    if (typeof model?.additionalDownloadBytes === 'number' && Number.isFinite(model.additionalDownloadBytes)) {
      const expectedRuntimeBytes = !isStoreBuild && model?.runtimeOutdated === true
        ? (Number(model?.runtimeDownloadBytes) || 0)
        : 0;
      return Math.max(0, model.additionalDownloadBytes - expectedRuntimeBytes);
    }
    return 0;
  }
  return model?.downloadBytes ?? null;
}

function isSummaryRuntimeOnlyRepair(model, isStoreBuild = isStoreSummaryModel(model)) {
  if (isStoreBuild || !model || model.runtimeOutdated !== true) {
    return false;
  }
  if (!model.installed || model.removalPending) {
    return false;
  }
  if (model.status === 'error' && /checksum|replacement model weights/i.test(String(model.error || ''))) {
    return false;
  }
  const weightsComplete = (model.status === 'ready' && model.setupComplete === true)
    || model.modelWeightsValid === true;
  if (!weightsComplete) {
    return false;
  }
  return getRemainingSummaryModelDownloadBytes(model, isStoreBuild) === 0;
}

function formatSummaryModelCapabilities(model) {
  if (!model || model.fit?.status === 'unavailable') return null;
  const languages = Array.isArray(model.qualifiedLanguages)
    ? model.qualifiedLanguages
    : Array.isArray(model.languagePolicy?.languages)
      ? model.languagePolicy.languages
      : null;
  if (!languages) return null;
  if (languages.length === 0) return 'Chat only on this device';
  if (languages.length === 1) {
    const code = languages[0];
    const name = model.languagePolicy?.names?.[code] || code;
    return `${name} summaries & Chat`;
  }
  return `Summaries (${languages.length} languages) & Chat`;
}

function formatSummaryModelStateBadge(model, { activeModel, progress, removalIncomplete, installed }) {
  if (activeModel) {
    if (progress.cancelling) return { text: 'Cancelling…', tone: 'working' };
    if (progress.terminal && progress.error) return { text: 'Setup failed', tone: 'error' };
    if (progress.terminal && /ready/i.test(progress.message || '')) return { text: 'Ready', tone: 'ready' };
    if (/validat|check/i.test(progress.message || '')) return { text: 'Checking setup…', tone: 'working' };
    if (/extract/i.test(progress.message || '')) return { text: 'Installing…', tone: 'working' };
    if (/download/i.test(progress.message || '')) return { text: 'Downloading…', tone: 'working' };
    return { text: 'Setting up…', tone: 'working' };
  }
  if (removalIncomplete) return { text: 'Removal incomplete', tone: 'error' };
  if (installed) {
    if (model.status === 'ready') return { text: 'Ready', tone: 'ready' };
    if (model.status === 'error') return { text: 'Needs attention', tone: 'error' };
    if (model.status === 'validating') return { text: 'Checking setup', tone: 'working' };
    if (model.status === 'downloading') return { text: 'Downloading', tone: 'working' };
    if (model.status === 'unsupported') return { text: 'Unavailable', tone: 'muted' };
    return { text: 'Installed', tone: '' };
  }
  if (model.status === 'error') return { text: 'Download failed', tone: 'error' };
  const fitStatus = model.fit?.status;
  const fitTone = {
    fits: 'ready',
    likely_fits: 'ready',
    tight: 'warning',
    needs_more_memory: 'error',
    runtime_needed: 'error',
    runtime_checking: 'working',
    unknown: '',
  }[fitStatus];
  if (fitStatus === 'unavailable') return { text: 'Unavailable', tone: 'muted' };
  if (fitTone !== undefined) return { text: summaryFitLabel(fitStatus), tone: fitTone };
  return { text: 'Available', tone: '' };
}

function createSummaryCardCancelButton() {
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn btn-small btn-secondary summary-library-cancel-btn';
  cancel.textContent = 'Cancel setup';
  cancel.addEventListener('click', async () => {
    setAiAddonProgressState('summary', { cancelling: true, message: 'Cancelling and cleaning up partial files…' });
    try {
      await window.electronAPI.cancelSummaryModelSetup();
    } catch (error) {
      setAiAddonProgressState('summary', { cancelling: false, message: error.message || 'Could not cancel setup.' });
      showAppToast(error.message || 'Could not cancel setup.', 'error');
    }
  });
  return cancel;
}

function formatSummaryCardProgressText(progress) {
  if (progress?.cancelling) {
    return 'Cancelling and cleaning up partial files…';
  }
  const base = progress?.message || 'Preparing setup…';
  if (!progress?.terminal && Number.isFinite(progress?.percent) && !/\b\d+%/.test(base)) {
    return `${base} · ${Math.round(progress.percent)}%`;
  }
  return base;
}

function createSummaryCardProgressBox(progress, modelName = '') {
  const box = document.createElement('div');
  box.className = 'summary-library-card-progress';
  const barWrap = document.createElement('div');
  barWrap.className = 'progress-bar-container';
  const clampedPercent = Math.max(0, Math.min(100, Math.round(progress?.percent || 0)));
  if (typeof barWrap.setAttribute === 'function') {
    barWrap.setAttribute('role', 'progressbar');
    barWrap.setAttribute('aria-label', modelName ? `${modelName} setup progress` : 'Model setup progress');
    barWrap.setAttribute('aria-valuemin', '0');
    barWrap.setAttribute('aria-valuemax', '100');
    barWrap.setAttribute('aria-valuenow', String(clampedPercent));
  }
  const bar = document.createElement('div');
  bar.className = 'progress-bar';
  if (bar.style) bar.style.width = `${Math.max(0, Math.min(100, progress?.percent || 0))}%`;
  barWrap.appendChild(bar);
  const progressText = document.createElement('p');
  progressText.className = 'progress-text';
  progressText.setAttribute('role', 'status');
  progressText.textContent = formatSummaryCardProgressText(progress);
  box.appendChild(barWrap);
  box.appendChild(progressText);
  return box;
}

function updateSummaryModelLibraryProgressInPlace(library) {
  const container = document.getElementById('summary-model-library');
  if (!container || !library) return;
  if (typeof container.querySelectorAll !== 'function') {
    renderSummaryModelLibrary(library);
    return;
  }
  const cards = [...container.querySelectorAll('.summary-library-model')];
  if (!cards.length) {
    renderSummaryModelLibrary(library);
    return;
  }
  const progress = aiAddonDownloadState.summary;
  if (progress?.active && progress.modelId) {
    const targetCard = cards.find((c) => c.dataset?.modelId === progress.modelId);
    const sec = targetCard?.dataset?.librarySection;
    if (!targetCard || (sec && sec !== 'installed' && sec !== 'in-progress')) {
      renderSummaryModelLibrary(library);
      return;
    }
  }
  for (const card of cards) {
    const modelId = card.dataset?.modelId;
    const model = (library.models || []).find((item) => item.modelId === modelId);
    if (!model) continue;
    const installed = summaryModelHasFiles(model);
    const removalIncomplete = Boolean(model.removalPending || /removal is incomplete/i.test(model.error || ''));
    const activeModel = Boolean(progress.active && progress.modelId === model.modelId);
    const isDefault = model.modelId === library.defaultModelId;
    const isLoadedInMemory = chatState.modelState.modelId === model.modelId && chatState.modelState.status === 'loaded';
    const stateBadgeInfo = typeof formatSummaryModelStateBadge === 'function'
      ? formatSummaryModelStateBadge(model, { activeModel, progress, removalIncomplete, installed })
      : { text: activeModel ? (progress.cancelling ? 'Cancelling…' : (progress.message || 'Preparing setup…')) : removalIncomplete ? 'Removal incomplete' : model.status === 'ready' ? 'Ready' : model.status === 'error' ? 'Needs attention' : 'Available', tone: '' };
    const stateBadge = card.querySelector('.summary-library-state-badge');
    if (stateBadge) {
      const suppressReady = !activeModel && installed && !removalIncomplete && stateBadgeInfo.text === 'Ready' && (isDefault || isLoadedInMemory);
      stateBadge.hidden = suppressReady;
      stateBadge.textContent = stateBadgeInfo.text;
      stateBadge.className = `summary-library-badge summary-library-state-badge${stateBadgeInfo.tone ? ` is-${stateBadgeInfo.tone}` : ''}`;
    }
    const actions = card.querySelector('.ai-addon-actions');
    let progressBox = card.querySelector('.summary-library-card-progress');
    if (activeModel) {
      if (!progressBox) {
        progressBox = createSummaryCardProgressBox(progress, model.modelName);
        if (actions && typeof card.insertBefore === 'function') card.insertBefore(progressBox, actions);
        else card.appendChild(progressBox);
      }
      progressBox.hidden = false;
      const barWrap = progressBox.querySelector('.progress-bar-container');
      const clampedPercent = Math.max(0, Math.min(100, Math.round(progress.percent || 0)));
      if (typeof barWrap?.setAttribute === 'function') {
        barWrap.setAttribute('role', 'progressbar');
        barWrap.setAttribute('aria-label', model.modelName ? `${model.modelName} setup progress` : 'Model setup progress');
        barWrap.setAttribute('aria-valuemin', '0');
        barWrap.setAttribute('aria-valuemax', '100');
        barWrap.setAttribute('aria-valuenow', String(clampedPercent));
      }
      const bar = progressBox.querySelector('.progress-bar');
      if (bar?.style) bar.style.width = `${Math.max(0, Math.min(100, progress.percent || 0))}%`;
      const progressText = progressBox.querySelector('.progress-text');
      if (progressText) {
        progressText.textContent = formatSummaryCardProgressText(progress);
      }
    } else if (progressBox) {
      progressBox.hidden = true;
    }
    if (actions) {
      let cancelBtn = actions.querySelector('.summary-library-cancel-btn');
      if (activeModel && !progress.terminal) {
        if (!cancelBtn) {
          cancelBtn = createSummaryCardCancelButton();
          if (typeof actions.insertBefore === 'function') actions.insertBefore(cancelBtn, actions.firstChild || null);
          else actions.appendChild(cancelBtn);
        }
        cancelBtn.hidden = false;
        cancelBtn.disabled = Boolean(progress.cancelling);
        cancelBtn.textContent = progress.cancelling ? 'Cancelling…' : 'Cancel setup';
      } else if (cancelBtn) {
        if (typeof cancelBtn.remove === 'function') cancelBtn.remove();
        else cancelBtn.hidden = true;
      }
      for (const button of actions.querySelectorAll('button')) {
        if (button === cancelBtn || button.className?.includes('summary-library-cancel-btn')) continue;
        const baseDisabled = button.dataset?.baseDisabled === 'true';
        button.disabled = baseDisabled || Boolean(progress.active);
      }
    }
  }
}

function parseSummaryModelLoadedInMemoryError(error) {
  if (!error) return null;
  if (error.code === 'SUMMARY_MODEL_LOADED_IN_MEMORY') {
    return {
      loadedModelId: error.loadedModelId || null,
      loadedModelName: error.loadedModelName || null,
    };
  }
  const message = typeof error.message === 'string' ? error.message : '';
  const match = message.match(/\[SUMMARY_MODEL_LOADED_IN_MEMORY(?::([^\]]+))?\]/);
  if (!match) return null;
  return {
    loadedModelId: match[1] || null,
    loadedModelName: null,
  };
}

function isSummaryModelBlockedOnlyByLoadedModel(model) {
  const modelState = typeof chatState !== 'undefined' ? chatState?.modelState : null;
  const fit = model?.fit;
  return Boolean(
    modelState?.status === 'loaded'
    && fit?.blocked === true
    && fit?.status === 'needs_more_memory'
    && fit?.memoryType !== 'unified memory'
    && fit?.minimumRuntimeBytes != null
    && fit?.totalMemoryBytes != null
    && fit.totalMemoryBytes >= fit.minimumRuntimeBytes
    && fit?.availableMemoryBytes != null
    && fit.availableMemoryBytes < fit.minimumRuntimeBytes,
  );
}

let activeSummaryUnloadConfirmDismiss = null;

function confirmUnloadSummaryModel({ loadedModelName, targetModelName }) {
  if (typeof activeSummaryUnloadConfirmDismiss === 'function') {
    activeSummaryUnloadConfirmDismiss();
  }
  return new Promise((resolve) => {
    let settled = false;
    const previousFocus = document.activeElement;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'modal-content';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'summary-unload-confirm-title');
    const header = document.createElement('div');
    header.className = 'modal-header';
    const heading = document.createElement('h2');
    heading.id = 'summary-unload-confirm-title';
    heading.textContent = 'Unload loaded model?';
    header.appendChild(heading);
    const body = document.createElement('div');
    body.className = 'modal-body';
    const text = document.createElement('p');
    text.className = 'setting-description';
    text.textContent = `“${loadedModelName || 'A local model'}” is currently loaded in memory. Unload it to free graphics memory and continue with “${targetModelName || 'this model'}”?`;
    body.appendChild(text);
    const actions = document.createElement('div');
    actions.className = 'modal-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn btn-secondary';
    cancel.textContent = 'Cancel';
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'btn btn-primary';
    confirmBtn.textContent = 'Unload & Continue';
    actions.appendChild(cancel);
    actions.appendChild(confirmBtn);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (activeSummaryUnloadConfirmDismiss === dismiss) {
        activeSummaryUnloadConfirmDismiss = null;
      }
      overlay.remove();
      if (previousFocus?.isConnected) previousFocus.focus();
      resolve(value);
    };
    const dismiss = () => finish(false);
    activeSummaryUnloadConfirmDismiss = dismiss;
    cancel.onclick = () => finish(false);
    confirmBtn.onclick = () => finish(true);
    overlay.onkeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = [cancel, confirmBtn];
      const index = controls.indexOf(document.activeElement);
      if ((event.shiftKey && index <= 0) || (!event.shiftKey && index === controls.length - 1)) {
        event.preventDefault();
        controls[event.shiftKey ? controls.length - 1 : 0].focus();
      }
    };
    dialog.appendChild(header);
    dialog.appendChild(body);
    dialog.appendChild(actions);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    confirmBtn.focus();
  });
}

function renderSummaryModelLibrary(library) {
  const container = document.getElementById('summary-model-library');
  if (!container) return;
  if (!renderSummaryModelLibrary._disclosureState) {
    renderSummaryModelLibrary._disclosureState = {
      restrictedOpen: false,
      openDetailsIds: new Set(),
    };
  }
  const disclosureState = renderSummaryModelLibrary._disclosureState;
  container.replaceChildren();
  const legacySetupBtn = document.getElementById('setup-summary-btn');
  const legacyActionsRow = legacySetupBtn?.parentElement || null;
  for (const id of ['summary-footprint', 'summary-status-text', 'setup-summary-btn', 'validate-summary-btn', 'remove-summary-btn', 'summary-progress', 'cancel-summary-btn']) {
    const element = document.getElementById(id);
    if (element) {
      element.hidden = Boolean(library);
      if (library && (id === 'summary-progress' || id === 'cancel-summary-btn') && element.style) {
        element.style.display = 'none';
      }
    }
  }
  if (legacyActionsRow) {
    legacyActionsRow.hidden = Boolean(library);
  }
  if (!library) return;
  const modelsWithFiles = (library.models || []).filter(summaryModelHasFiles);
  const releaseModelId = modelsWithFiles.some((model) => model.modelId === chatState.modelState.modelId)
    ? chatState.modelState.modelId : library.defaultModelId;
  const toolbar = document.createElement('div');
  toolbar.className = 'summary-library-toolbar';
  const total = document.createElement('p');
  total.className = 'summary-library-storage-bar';
  total.textContent = `${formatBytes(library.installedBytes || 0)} used by models · ${formatBytes(library.sharedRuntimeBytes || 0)} shared runtime · ${library.availableBytes == null ? 'Free space unknown' : `${formatBytes(library.availableBytes)} free`}`;
  toolbar.appendChild(total);
  const checkDevice = document.createElement('button');
  checkDevice.type = 'button';
  checkDevice.id = 'summary-check-device';
  checkDevice.disabled = summaryDeviceCheckPending;
  checkDevice.className = 'btn btn-small btn-secondary';
  checkDevice.textContent = summaryDeviceCheckPending ? 'Checking device…' : 'Check this device';
  checkDevice.addEventListener('click', async () => {
    if (summaryDeviceCheckPending) return;
    const generation = summaryDeviceCheckGeneration;
    summaryDeviceCheckPending = true;
    checkDevice.disabled = true;
    checkDevice.textContent = 'Checking device…';
    try {
      const status = await window.electronAPI.getAiAddonStatus({ includeStorageSizes: false, checkDevice: true });
      if (generation !== summaryDeviceCheckGeneration) return;
      summaryDeviceCheckSnapshot = new Map((status?.summaryLibrary?.models || []).map((model) => [model.modelId, { fit: model.fit, storageFit: model.storageFit }]));
      aiAddonStatusSnapshot = status;
      summaryDeviceCheckPending = false;
      updateAiAddonSettings(status);
      updateHomeAiAddonCTA(status);
    } catch (error) {
      if (generation === summaryDeviceCheckGeneration) {
        showAppToast(error.message || 'Could not check this device. Try again.', 'error');
      }
    } finally {
      summaryDeviceCheckPending = false;
      const currentButton = document.getElementById('summary-check-device') || checkDevice;
      currentButton.disabled = false;
      currentButton.textContent = 'Check this device';
    }
  });
  toolbar.appendChild(checkDevice);
  container.appendChild(toolbar);

  const createDisclosureChevron = () => {
    if (typeof document.createElementNS !== 'function') return null;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'summary-library-chevron');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const pathEl = document.createElementNS(ns, 'path');
    pathEl.setAttribute('d', 'M6 4l4 4-4 4');
    svg.appendChild(pathEl);
    return svg;
  };
  const formatCompactMemoryBytes = (bytes) => formatBytes(bytes).replace(/\.0(?=\s[A-Z]+$)/, '');
  const tierOrder = ['compact', 'balanced', 'high-capability'];
  const tierLabels = {
    compact: 'Compact',
    balanced: 'Balanced',
    'high-capability': 'High-Capability',
  };
  const resolveModelTier = (model) => tierOrder.includes(model.tier) ? model.tier : null;
  const progress = aiAddonDownloadState.summary;

  const isHardwareMemoryRestricted = (model) => {
    const blockedOnlyByLoadedModel = isSummaryModelBlockedOnlyByLoadedModel(model);
    const fitBlocked = model.fit?.blocked === true && !blockedOnlyByLoadedModel;
    return Boolean(fitBlocked && model.fit?.status === 'needs_more_memory');
  };

  const renderModelCard = (model, sectionKey, parentEl) => {
    const installed = sectionKey === 'installed';
    const isRestricted = sectionKey === 'restricted';
    const isAvailableRow = sectionKey === 'available';
    const card = document.createElement('div');
    const isDefault = model.modelId === library.defaultModelId;
    const isLoadedInMemory = chatState.modelState.modelId === model.modelId && chatState.modelState.status === 'loaded';
    const blockedOnlyByLoadedModel = isSummaryModelBlockedOnlyByLoadedModel(model);
    const fitBlocked = model.fit?.blocked === true && !blockedOnlyByLoadedModel;
    const isUnavailable = !installed && fitBlocked;
    card.className = `summary-library-model${isDefault ? ' is-default' : ''}${isUnavailable ? ' is-unavailable' : ''}${isAvailableRow ? ' is-available-row' : ''}${isRestricted ? ' is-restricted-row' : ''}`;
    if (card.dataset) {
      card.dataset.modelId = model.modelId;
      card.dataset.librarySection = sectionKey;
    }

    const removalIncomplete = Boolean(model.removalPending || /removal is incomplete/i.test(model.error || ''));
    const activeModel = Boolean(progress.active && progress.modelId === model.modelId);
    const stateBadgeInfo = typeof formatSummaryModelStateBadge === 'function'
      ? formatSummaryModelStateBadge(model, { activeModel, progress, removalIncomplete, installed })
      : { text: activeModel ? (progress.cancelling ? 'Cancelling…' : (progress.message || 'Preparing setup…')) : removalIncomplete ? 'Removal incomplete' : model.status === 'ready' ? 'Ready' : model.status === 'error' ? 'Needs attention' : 'Available', tone: '' };

    const mainWrap = isAvailableRow ? document.createElement('div') : card;
    if (isAvailableRow) mainWrap.className = 'summary-library-row-main';

    const header = document.createElement('div');
    header.className = 'summary-library-model-header';
    const name = document.createElement('strong');
    name.className = 'summary-library-model-name';
    name.textContent = model.modelName;
    header.appendChild(name);

    const tier = resolveModelTier(model);
    if (tier) {
      const tierEl = document.createElement('span');
      tierEl.className = `summary-library-tier-heading is-tier-${tier}`;
      tierEl.textContent = tierLabels[tier];
      header.appendChild(tierEl);
    }

    const badges = document.createElement('span');
    badges.className = 'summary-library-badges';
    if (isDefault) {
      const defaultBadge = document.createElement('span');
      defaultBadge.className = 'summary-library-badge is-default';
      defaultBadge.textContent = 'Default';
      badges.appendChild(defaultBadge);
    }
    if (isLoadedInMemory) {
      const loadedBadge = document.createElement('span');
      loadedBadge.className = 'summary-library-badge is-ready';
      loadedBadge.textContent = 'In memory';
      badges.appendChild(loadedBadge);
    }
    const retiredNotice = getRetiredSummaryModelNotice(model);
    if (retiredNotice) {
      const retiredBadge = document.createElement('span');
      retiredBadge.className = 'summary-library-badge';
      retiredBadge.textContent = retiredNotice.badge;
      badges.appendChild(retiredBadge);
    }
    const suppressReady = !activeModel && installed && !removalIncomplete && stateBadgeInfo.text === 'Ready' && (isDefault || isLoadedInMemory);
    if (!isRestricted) {
      const stateBadge = document.createElement('span');
      stateBadge.className = `summary-library-badge summary-library-state-badge${stateBadgeInfo.tone ? ` is-${stateBadgeInfo.tone}` : ''}`;
      stateBadge.textContent = stateBadgeInfo.text;
      stateBadge.hidden = suppressReady;
      badges.appendChild(stateBadge);
    }
    if (badges.children.length > 0) {
      header.appendChild(badges);
    }
    mainWrap.appendChild(header);

    const capabilitiesText = typeof formatSummaryModelCapabilities === 'function'
      ? formatSummaryModelCapabilities(model)
      : null;
    const memorySpec = model.fit?.workingMemoryBytes != null
      ? `${formatCompactMemoryBytes(model.fit.workingMemoryBytes)} ${model.fit.memoryType || 'memory'} recommended`
      : null;

    const storageP = document.createElement('p');
    storageP.className = 'setting-description summary-library-model-storage';
    if (isRestricted) {
      const reqBytes = model.fit?.workingMemoryBytes ?? model.fit?.minimumRuntimeBytes;
      const memType = model.fit?.memoryType || 'memory';
      const reqText = reqBytes != null
        ? `Requires ${formatCompactMemoryBytes(reqBytes)} ${memType}`
        : (model.fit?.reason || 'Requires more memory');
      const hostPrefix = memType === 'unified memory' ? 'This Mac has' : 'This device has';
      const hostText = model.fit?.totalMemoryBytes != null
        ? `${hostPrefix} ${formatCompactMemoryBytes(model.fit.totalMemoryBytes)}`
        : null;
      storageP.textContent = [
        model.downloadBytes == null ? null : `${formatBytes(model.downloadBytes)} download`,
        reqText,
        hostText,
      ].filter(Boolean).join(' · ');
    } else if (installed) {
      storageP.textContent = [
        `${formatBytes(removalIncomplete ? (model.residualBytes ?? model.installedBytes ?? 0) : (model.installedBytes || 0))} ${removalIncomplete ? 'remaining after removal' : 'on disk'}`,
        !removalIncomplete ? memorySpec : null,
        !removalIncomplete ? capabilitiesText : null,
      ].filter(Boolean).join(' · ');
    } else {
      storageP.textContent = [
        model.downloadBytes == null ? 'Download size unknown' : `${formatBytes(model.downloadBytes)} download`,
        model.estimatedInstalledBytes != null && model.estimatedInstalledBytes !== model.downloadBytes ? `${formatBytes(model.estimatedInstalledBytes)} installed` : null,
        memorySpec,
        capabilitiesText,
      ].filter(Boolean).join(' · ');
    }
    mainWrap.appendChild(storageP);

    if (isAvailableRow) {
      card.appendChild(mainWrap);
    }

    const checked = summaryDeviceCheckSnapshot?.get(model.modelId);
    const activeStorageFit = checked ? (model.storageFit || checked.storageFit) : null;
    let deviceDetailsEl = null;
    if (checked) {
      const fit = checked.fit || {};
      const storageFit = activeStorageFit || {};
      const measured = (value) => value == null ? 'unknown' : formatBytes(value);
      const recommendation = (value) => value == null ? '' : `, ${formatBytes(value)} recommended`;
      const unified = fit.memoryType === 'unified memory';
      const residentNote = !unified && fit.residentModelId && fit.availableMemoryBytes != null
        && fit.minimumRuntimeBytes != null && fit.availableMemoryBytes < fit.minimumRuntimeBytes
        ? ` (${fit.residentModelName || 'A local model'} is loaded. Unloading frees graphics memory.)`
        : '';
      const memory = `${unified ? 'Unified memory' : 'Graphics memory'} — ${measured(fit.totalMemoryBytes)} total, ${measured(unified ? fit.systemAvailableBytes : fit.availableMemoryBytes)} free${residentNote}${recommendation(fit.workingMemoryBytes)}`;
      const system = unified ? null : `System RAM — ${measured(fit.systemTotalBytes)} total, ${measured(fit.systemAvailableBytes)} free${fit.systemRecommendedBytes == null ? ', minimum unverified' : recommendation(fit.systemRecommendedBytes)}`;
      let storage = null;
      if (activeStorageFit) {
        storage = storageFit.requiredBytes === 0
          ? 'Setup needs no additional disk space'
          : `Storage — ${measured(storageFit.availableBytes)} available, ${measured(storageFit.requiredBytes)} needed for setup`;
      }
      deviceDetailsEl = document.createElement('p');
      deviceDetailsEl.className = 'setting-description summary-library-model-device';
      const fitLabel = fit.status ? summaryFitLabel(fit.status) : null;
      deviceDetailsEl.textContent = ['Last device check', fitLabel, memory, system, storage, fit.reason, storageFit.reason].filter(Boolean).join(' · ');
    }

    // Actionable warnings, failed checks, progress, and repair guidance stay outside Details.
    if (!isRestricted && model.storageFit?.blocked && model.storageFit.reason && model.storageFit.reason !== activeStorageFit?.reason) {
      const storageNote = document.createElement('p');
      storageNote.className = 'setting-description summary-library-card-error';
      storageNote.textContent = model.storageFit.reason;
      card.appendChild(storageNote);
    }

    const fitStatus = model.fit?.status;
    const showFitNote = Boolean(
      !isRestricted
      && model.fit?.reason
      && model.fit.reason !== checked?.fit?.reason
      && (
        model.fit?.blocked === true || fitStatus === 'tight'
        || (!installed && fitStatus === 'unknown')
      ),
    );
    if (showFitNote) {
      const deviceMemoryNote = fitStatus === 'needs_more_memory' && model.fit?.totalMemoryBytes != null
        ? `Your device: ${formatBytes(model.fit.totalMemoryBytes)} ${model.fit.memoryType || 'memory'}${model.fit.availableMemoryBytes != null ? ` (${formatBytes(model.fit.availableMemoryBytes)} free)` : ''}.`
        : null;
      const fitP = document.createElement('p');
      fitP.className = 'setting-description summary-library-model-fit';
      fitP.textContent = [model.fit.reason, deviceMemoryNote].filter(Boolean).join(' ');
      card.appendChild(fitP);
    }

    const showError = Boolean(
      model.error
      && !(removalIncomplete && /removal is incomplete/i.test(model.error))
      && model.error !== model.fit?.reason,
    );
    if (showError) {
      const errorP = document.createElement('p');
      errorP.className = 'setting-description summary-library-card-error';
      errorP.textContent = model.error;
      card.appendChild(errorP);
    }
    const isStoreBuild = isStoreSummaryModel(model);
    const outdatedRuntimeRepair = Boolean(!isStoreBuild && model.runtimeOutdated === true);
    const effectiveRepairFit = outdatedRuntimeRepair && model.repairFit ? model.repairFit : model.fit;
    const repairBlockedOnlyByLoadedModel = effectiveRepairFit === model.fit
      ? blockedOnlyByLoadedModel
      : isSummaryModelBlockedOnlyByLoadedModel({ fit: effectiveRepairFit });
    const repairFitBlocked = outdatedRuntimeRepair
      ? (model.repairAvailable === false || (effectiveRepairFit?.blocked === true && !repairBlockedOnlyByLoadedModel))
      : fitBlocked;
    const repairBlockedReason = repairFitBlocked
      ? (model.repairBlockedReason || effectiveRepairFit?.reason || null)
      : null;
    const repairUnavailableNote = repairBlockedReason
      && repairBlockedReason !== model.error
      && (!showFitNote || repairBlockedReason !== model.fit?.reason)
      ? `Repair unavailable: ${repairBlockedReason}`
      : null;
    const repairNoteParts = [
      model.repairMessage && model.repairMessage !== model.error ? model.repairMessage : null,
      repairUnavailableNote,
    ].filter(Boolean);
    const showRepairNote = Boolean(
      installed
      && !removalIncomplete
      && !model.retired
      && outdatedRuntimeRepair
      && repairNoteParts.length > 0,
    );
    if (showRepairNote) {
      const repairP = document.createElement('p');
      repairP.className = 'setting-description summary-library-model-repair';
      repairP.textContent = repairNoteParts.join(' ');
      card.appendChild(repairP);
    }
    if (retiredNotice?.replacement) {
      const replacementP = document.createElement('p');
      replacementP.className = 'setting-description summary-library-model-replacement';
      replacementP.textContent = retiredNotice.replacement;
      card.appendChild(replacementP);
    }
    if (!installed && !isRestricted && !model.storageFit && library.availableBytes != null && model.peakFreeBytes != null && model.peakFreeBytes > library.availableBytes) {
      const warning = document.createElement('p');
      warning.className = 'setting-description summary-library-card-error';
      warning.textContent = `Free ${formatBytes(model.peakFreeBytes - library.availableBytes)} to download this model. Remove an installed model above to free space.`;
      card.appendChild(warning);
    }
    if (activeModel) {
      card.appendChild(createSummaryCardProgressBox(progress, model.modelName));
    }

    const actions = document.createElement('div');
    actions.className = 'ai-addon-actions';
    if (activeModel && !progress.terminal) {
      const cancelBtn = createSummaryCardCancelButton();
      cancelBtn.disabled = Boolean(progress.cancelling);
      cancelBtn.textContent = progress.cancelling ? 'Cancelling…' : 'Cancel setup';
      actions.appendChild(cancelBtn);
    }
    const addAction = (label, action, disabled = false, variant = 'secondary') => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `btn btn-small btn-${variant}${variant === 'danger' ? ' summary-library-remove-btn' : ''}`;
      button.textContent = label;
      if (button.dataset) button.dataset.baseDisabled = disabled ? 'true' : 'false';
      button.disabled = disabled || aiAddonDownloadState.summary.active;
      button.addEventListener('click', async () => {
        const wasFocused = document.activeElement === button;
        let canceled = false;
        button.disabled = true;
        try {
          if ((await action()) === false) {
            canceled = true;
            return;
          }
          await refreshAiAddonSettings();
          await refreshChatEligibility();
        }
        catch (error) { showAppToast(error.message || 'Could not update the model.', 'error'); await refreshAiAddonSettings(); }
        finally {
          button.disabled = (button.dataset?.baseDisabled === 'true') || Boolean(aiAddonDownloadState.summary.active);
          if (canceled && wasFocused && button.isConnected && typeof button.focus === 'function') {
            button.focus();
          }
        }
      });
      actions.appendChild(button);
    };
    const resolveLibraryModelName = (id) => (
      library?.models?.find((item) => item.modelId === id)?.modelName || id || 'A local model'
    );
    const confirmSetup = async () => {
      if (!window.confirm(summaryDownloadConfirmation(model, library))) return false;
      const runtimeOnlyRepair = isSummaryRuntimeOnlyRepair(model, isStoreBuild)
        || isRetiredSummaryRuntimeRepairOffered(model, isStoreBuild);
      let unloadLoadedModel = false;
      if (chatState.modelState?.status === 'loaded' && chatState.modelState.modelId !== model.modelId) {
        const loadedModelName = chatState.modelState.modelName || resolveLibraryModelName(chatState.modelState.modelId);
        const confirmed = await confirmUnloadSummaryModel({
          loadedModelName,
          targetModelName: model.modelName,
        });
        if (!confirmed) return false;
        unloadLoadedModel = true;
      }
      const runSetup = async (shouldUnload) => {
        if (typeof beginDownloadsIndicatorAttempt === 'function') {
          beginDownloadsIndicatorAttempt('summary', model.modelId);
        }
        setAiAddonProgressState('summary', { active: true, terminal: false, cancelling: false, modelId: model.modelId, percent: 0, message: 'Preparing setup…' });
        try {
          requireAiAddonSetupSuccess('summary', await window.electronAPI.setupSummaryModel({
            modelId: model.modelId,
            ...(runtimeOnlyRepair ? { runtimeOnlyRepair: true } : {}),
            ...(shouldUnload ? { unloadLoadedModel: true } : {}),
          }), model.modelId);
          if (aiAddonDownloadState.summary.active && !aiAddonDownloadState.summary.terminal) {
            setAiAddonProgressState('summary', { terminal: true, cancelling: false });
            hideAiAddonProgressSoon('summary', 2500);
          }
        } catch (error) {
          const loadedConflict = !shouldUnload ? parseSummaryModelLoadedInMemoryError(error) : null;
          if (loadedConflict) {
            setAiAddonProgressState('summary', { active: false, terminal: false, cancelling: false, modelId: null, message: '' });
            if (typeof clearDownloadsIndicatorEntry === 'function') {
              clearDownloadsIndicatorEntry('summary');
            }
            const loadedModelName = loadedConflict.loadedModelName
              || (loadedConflict.loadedModelId ? resolveLibraryModelName(loadedConflict.loadedModelId) : null)
              || chatState.modelState?.modelName
              || 'A local model';
            const confirmed = await confirmUnloadSummaryModel({
              loadedModelName,
              targetModelName: model.modelName,
            });
            if (!confirmed) return false;
            return runSetup(true);
          }
          const wasCancelled = isSetupCancelError(error);
          const message = getIpcErrorMessage(error, wasCancelled ? 'Summaries & Chat setup was cancelled.' : 'Setup failed.');
          if (wasCancelled) {
            if (typeof clearDownloadsIndicatorEntry === 'function') {
              clearDownloadsIndicatorEntry('summary');
            }
          } else if (typeof ensureDownloadsIndicatorError === 'function') {
            ensureDownloadsIndicatorError('summary', message, model.modelId);
          }
          setAiAddonProgressState('summary', {
            active: true,
            terminal: true,
            cancelling: false,
            percent: wasCancelled ? 0 : Math.max(aiAddonDownloadState.summary.percent || 0, 100),
            modelId: model.modelId,
            message,
          });
          hideAiAddonProgressSoon('summary', 5000);
          if (wasCancelled) {
            return true;
          }
          throw new Error(message);
        }
        return true;
      };
      return runSetup(unloadLoadedModel);
    };
    const runWithUnloadPrompt = async ({ requireOtherModel, invoke }) => {
      let unloadLoadedModel = false;
      if (chatState.modelState?.status === 'loaded' && (!requireOtherModel || chatState.modelState.modelId !== model.modelId)) {
        const loadedModelName = chatState.modelState.modelName || resolveLibraryModelName(chatState.modelState.modelId);
        const confirmed = await confirmUnloadSummaryModel({
          loadedModelName,
          targetModelName: model.modelName,
        });
        if (!confirmed) return false;
        unloadLoadedModel = true;
      }
      try {
        await invoke(unloadLoadedModel);
        return true;
      } catch (error) {
        const loadedConflict = !unloadLoadedModel ? parseSummaryModelLoadedInMemoryError(error) : null;
        if (!loadedConflict) throw error;
        const loadedModelName = loadedConflict.loadedModelName
          || (loadedConflict.loadedModelId ? resolveLibraryModelName(loadedConflict.loadedModelId) : null)
          || chatState.modelState?.modelName
          || 'A local model';
        const confirmed = await confirmUnloadSummaryModel({
          loadedModelName,
          targetModelName: model.modelName,
        });
        if (!confirmed) return false;
        await invoke(true);
        return true;
      }
    };
    const storageBlocked = model.storageFit?.blocked === true || (!model.storageFit && library.availableBytes != null && model.peakFreeBytes != null && model.peakFreeBytes > library.availableBytes);
    const setupBlocked = fitBlocked || storageBlocked;
    const repairBlocked = repairFitBlocked || storageBlocked;
    // A retired model is never downloaded again: without its files it can only be removed.
    if (!installed && !isRestricted && !model.retired) {
      addAction(model.status === 'error' ? 'Retry download' : 'Download', confirmSetup, setupBlocked, setupBlocked ? 'secondary' : 'primary');
    } else if (installed || model.retired) {
      if (!removalIncomplete && installed) {
        if (model.modelId !== library.defaultModelId) {
          const canSetAsDefault = usableSummaryModels(library).includes(model)
            || (model.installed && model.setupComplete && model.status === 'ready' && blockedOnlyByLoadedModel);
          addAction('Set as default', () => runWithUnloadPrompt({
            requireOtherModel: false,
            invoke: (unloadLoadedModel) => window.electronAPI.setDefaultSummaryModel({
              modelId: model.modelId,
              ...(unloadLoadedModel ? { unloadLoadedModel: true } : {}),
            }),
          }), !canSetAsDefault, 'secondary');
        }
        addAction('Check setup', () => runWithUnloadPrompt({
          requireOtherModel: true,
          invoke: async (unloadLoadedModel) => {
            try {
              await window.electronAPI.validateSummaryModel({
                modelId: model.modelId,
                ...(unloadLoadedModel ? { unloadLoadedModel: true } : {}),
              });
              if (aiAddonDownloadState.summary.active && !aiAddonDownloadState.summary.terminal) {
                setAiAddonProgressState('summary', { terminal: true, cancelling: false });
                hideAiAddonProgressSoon('summary', 2500);
              }
            } catch (error) {
              if (!unloadLoadedModel && parseSummaryModelLoadedInMemoryError(error)) {
                throw error;
              }
              if (aiAddonDownloadState.summary.active) {
                const wasCancelled = isSetupCancelError(error);
                setAiAddonProgressState('summary', {
                  active: true,
                  terminal: true,
                  cancelling: false,
                  percent: wasCancelled ? 0 : Math.max(aiAddonDownloadState.summary.percent || 0, 100),
                  modelId: model.modelId,
                  message: getIpcErrorMessage(error, wasCancelled ? 'Setup check cancelled.' : 'Validation failed.'),
                });
                hideAiAddonProgressSoon('summary', 5000);
                if (wasCancelled) {
                  return;
                }
              }
              throw error;
            }
          },
        }), false, 'secondary');
        if (model.retired
          ? isRetiredSummaryRuntimeRepairOffered(model, isStoreBuild)
          : ((!model.setupComplete && model.status === 'error') || outdatedRuntimeRepair)) {
          addAction('Repair', confirmSetup, repairBlocked, repairBlocked ? 'secondary' : 'primary');
        }
      }
      if ((chatState.modelState.status === 'loaded' && chatState.modelState.modelId === model.modelId)
        || (chatState.modelState.status === 'release_error' && releaseModelId === model.modelId)) {
        addAction('Free memory', unloadSummaryModelFromUi, false, 'secondary');
      }
      addAction(removalIncomplete ? 'Retry removal' : 'Remove model', async () => {
        const others = usableSummaryModels(library)
          .filter((item) => item.modelId !== model.modelId)
          .sort((a, b) => (b.modelId === model.replacedByModelId ? 1 : 0) - (a.modelId === model.replacedByModelId ? 1 : 0));
        let replacementModelId = null;
        if (model.modelId === library.defaultModelId && others.length > 1) {
          replacementModelId = await chooseSummaryReplacement(model, others);
          if (!replacementModelId) return false;
        } else {
          replacementModelId = others[0]?.modelId || null;
          const replacement = model.modelId === library.defaultModelId ? `\n${others.length ? `${others[0].modelName} will become the default.` : 'There will be no default model.'}` : '';
          if (!window.confirm(`Remove ${model.modelName}? About ${formatBytes(model.reclaimableBytes || 0)} can be freed. Saved summaries and conversations stay available.${replacement}`)) return false;
        }
        await window.electronAPI.removeSummaryModel({ modelId: model.modelId, replacementModelId });
        if (typeof clearResolvedDownloadFailures === 'function') {
          clearResolvedDownloadFailures('summary', model.modelId);
        }
        return true;
      }, false, 'danger');
    }

    if (actions.children.length > 0) {
      card.appendChild(actions);
    }

    const descParts = [model.description, capabilitiesText].filter(Boolean);
    const hasDetailsContent = Boolean(descParts.length || deviceDetailsEl);
    if (hasDetailsContent && (!isRestricted || deviceDetailsEl)) {
      const details = document.createElement('details');
      details.className = 'summary-library-details';
      details.open = disclosureState.openDetailsIds.has(model.modelId);
      details.addEventListener('toggle', () => {
        if (details.open) disclosureState.openDetailsIds.add(model.modelId);
        else disclosureState.openDetailsIds.delete(model.modelId);
      });
      const summary = document.createElement('summary');
      summary.className = 'summary-library-details-summary';
      const chevron = createDisclosureChevron();
      if (chevron) summary.appendChild(chevron);
      const summaryText = document.createElement('span');
      summaryText.textContent = 'Details';
      summary.appendChild(summaryText);
      details.appendChild(summary);
      const detailsBody = document.createElement('div');
      detailsBody.className = 'summary-library-details-body';
      if (descParts.length) {
        const descP = document.createElement('p');
        descP.className = 'setting-description summary-library-model-desc';
        descP.textContent = descParts.join(' · ');
        detailsBody.appendChild(descP);
      }
      if (deviceDetailsEl) {
        detailsBody.appendChild(deviceDetailsEl);
      }
      details.appendChild(detailsBody);
      card.appendChild(details);
    }

    parentEl.appendChild(card);
  };

  const allModels = Array.isArray(library.models) ? library.models : [];
  const installedModels = allModels
    .filter(summaryModelHasFiles)
    .sort((a, b) => (b.modelId === library.defaultModelId ? 1 : 0) - (a.modelId === library.defaultModelId ? 1 : 0));
  const uninstalledModels = allModels.filter((model) => !summaryModelHasFiles(model));
  const inProgressModels = uninstalledModels.filter(
    (model) => Boolean(progress.active && progress.modelId === model.modelId),
  );
  const inProgressIds = new Set(inProgressModels.map((m) => m.modelId));
  const needsAttentionModels = uninstalledModels.filter(
    (model) => !inProgressIds.has(model.modelId) && model.status === 'error',
  );
  const needsAttentionIds = new Set(needsAttentionModels.map((m) => m.modelId));
  const remainingUninstalled = uninstalledModels.filter(
    (model) => !inProgressIds.has(model.modelId) && !needsAttentionIds.has(model.modelId),
  );
  const restrictedModels = remainingUninstalled.filter(isHardwareMemoryRestricted);
  const restrictedIds = new Set(restrictedModels.map((m) => m.modelId));
  const availableModels = remainingUninstalled.filter((model) => !restrictedIds.has(model.modelId));

  const appendSection = (sectionKey, headingText, list) => {
    if (!list.length) return;
    const section = document.createElement('div');
    section.className = 'summary-library-section';
    if (section.dataset) section.dataset.section = sectionKey;
    const title = document.createElement('h4');
    title.className = 'summary-library-section-title';
    title.textContent = headingText;
    section.appendChild(title);
    for (const model of list) {
      renderModelCard(model, sectionKey, section);
    }
    container.appendChild(section);
  };

  appendSection('installed', `Installed (${installedModels.length})`, installedModels);
  appendSection('in-progress', 'In progress', inProgressModels);
  appendSection('needs-attention', 'Needs attention', needsAttentionModels);
  appendSection('available', `Available to download (${availableModels.length})`, availableModels);

  if (restrictedModels.length > 0) {
    const restrictedDetails = document.createElement('details');
    restrictedDetails.className = 'summary-library-restricted-disclosure';
    if (restrictedDetails.dataset) restrictedDetails.dataset.section = 'restricted';
    restrictedDetails.open = Boolean(disclosureState.restrictedOpen);
    restrictedDetails.addEventListener('toggle', () => {
      disclosureState.restrictedOpen = Boolean(restrictedDetails.open);
    });
    const restrictedSummary = document.createElement('summary');
    restrictedSummary.className = 'summary-library-restricted-summary';
    const chevron = createDisclosureChevron();
    if (chevron) restrictedSummary.appendChild(chevron);
    const label = document.createElement('span');
    label.textContent = `Models requiring more memory (${restrictedModels.length})`;
    restrictedSummary.appendChild(label);
    restrictedDetails.appendChild(restrictedSummary);
    const restrictedList = document.createElement('div');
    restrictedList.className = 'summary-library-restricted-list';
    for (const model of restrictedModels) {
      renderModelCard(model, 'restricted', restrictedList);
    }
    restrictedDetails.appendChild(restrictedList);
    container.appendChild(restrictedDetails);
  }
}

function chooseSummaryReplacement(model, choices) {
  return new Promise((resolve) => {
    const previousFocus = document.activeElement;
    const overlay = document.createElement('div'); overlay.className = 'modal-overlay';
    const dialog = document.createElement('div'); dialog.className = 'modal-content';
    dialog.setAttribute('role', 'dialog'); dialog.setAttribute('aria-modal', 'true'); dialog.setAttribute('aria-labelledby', 'summary-replacement-title');
    const header = document.createElement('div'); header.className = 'modal-header';
    const heading = document.createElement('h2'); heading.id = 'summary-replacement-title'; heading.textContent = 'Remove model';
    header.appendChild(heading);
    const body = document.createElement('div'); body.className = 'modal-body';
    const text = document.createElement('p'); text.className = 'setting-description';
    text.textContent = `Remove ${model.modelName} and free about ${formatBytes(model.reclaimableBytes || 0)}. Saved summaries and conversations stay available. Choose a new default.`;
    const field = document.createElement('div'); field.className = 'ai-addon-field';
    const label = document.createElement('label'); label.htmlFor = 'summary-replacement-select'; label.textContent = 'New default model';
    const select = document.createElement('select'); select.id = 'summary-replacement-select'; select.className = 'device-select';
    for (const choice of choices) select.add(new Option(choice.modelName, choice.modelId));
    field.append(label, select);
    body.append(text, field);
    const actions = document.createElement('div'); actions.className = 'modal-actions';
    const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn btn-secondary'; cancel.textContent = 'Cancel';
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'btn btn-danger'; remove.textContent = 'Remove model';
    actions.append(cancel, remove);
    const finish = (value) => { overlay.remove(); if (previousFocus?.isConnected) previousFocus.focus(); resolve(value); };
    cancel.onclick = () => finish(null); remove.onclick = () => finish(select.value);
    overlay.onkeydown = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); finish(null); return; }
      if (event.key !== 'Tab') return;
      const controls = [select, cancel, remove];
      const index = controls.indexOf(document.activeElement);
      if ((event.shiftKey && index <= 0) || (!event.shiftKey && index === controls.length - 1)) {
        event.preventDefault(); controls[event.shiftKey ? controls.length - 1 : 0].focus();
      }
    };
    dialog.append(header, body, actions); overlay.appendChild(dialog); document.body.appendChild(overlay); select.focus();
  });
}

async function refreshChatEligibility() {
  if (!window.electronAPI?.getHistoryQaEligibility) return;
  chatState.eligibility = await window.electronAPI.getHistoryQaEligibility();
  renderChatOnboardingAndComposer();
}

function renderChatModelChoice() {
  const select = document.getElementById('chat-model-select');
  const labelPill = document.getElementById('chat-model-label');
  const manage = document.getElementById('chat-manage-models');
  const library = summaryLibrary();
  if (!select || !manage) return;
  if (!library) {
    select.hidden = true;
    if (labelPill) labelPill.hidden = true;
    manage.hidden = true;
    return;
  }
  const usable = usableSummaryModels(library);
  let saved = (chatState.activeThread ? chatState.activeThread.modelId : chatState.pendingModelId) || '';
  const savedModel = library.models?.find((model) => model.modelId === saved);
  const replacementModel = saved && !summaryModelHasFiles(savedModel || {}) && saved === 'bonsai-2-27b-q2-0'
    ? usable.find((model) => model.modelId === 'bonsai-2.5-27b-q2-0')
    : null;
  if (saved && !summaryModelHasFiles(savedModel || {}) && (replacementModel || usable.some((model) => model.modelId === library.defaultModelId))) {
    const nextModelId = replacementModel
      ? (replacementModel.modelId === library.defaultModelId ? null : replacementModel.modelId)
      : null;
    const thread = chatState.activeThread;
    if (thread && chatState.resettingRemovedModelThreadId !== thread.id) {
      chatState.resettingRemovedModelThreadId = thread.id;
      void window.electronAPI.updateChatThreadModel({ threadId: thread.id, modelId: nextModelId }).then((result) => {
        if (chatState.activeThread?.id === thread.id) {
          chatState.activeThread = result?.thread || { ...thread, modelId: nextModelId };
          chatState.resettingRemovedModelThreadId = null;
          showAppToast(
            replacementModel
              ? `Bonsai 2 27B was replaced by ${replacementModel.modelName}.`
              : `The removed model was replaced by the default, ${summaryModelName(library.defaultModelId, library)}.`,
          );
          renderChatOnboardingAndComposer();
        }
      }).catch((error) => showAppToast(`Could not reset the removed model: ${error.message}`, 'error'))
        .finally(() => { chatState.resettingRemovedModelThreadId = null; });
    } else if (!thread) chatState.pendingModelId = nextModelId;
    saved = nextModelId || '';
  }
  const defaultUsable = usable.some((model) => model.modelId === library.defaultModelId);
  const hasUnavailableSaved = Boolean(saved && !usable.some((model) => model.modelId === saved));
  const hasInstalledModel = Boolean(library.models?.some((m) => m.installed));
  const summaryFeature = aiAddonStatusSnapshot?.features?.summary || null;
  const hardwareContextKnown = Boolean(
    (typeof homePromptContext !== 'undefined' && homePromptContext && homePromptContext.platform)
    || (typeof lastGpuCheckInfo !== 'undefined' && lastGpuCheckInfo)
    || (typeof lastStoreSystemCudaStatus !== 'undefined' && lastStoreSystemCudaStatus)
    || (summaryFeature && summaryFeature.availability),
  );
  const hardwareSupported = !hardwareContextKnown || typeof isSummaryHardwareEligible !== 'function'
    ? true
    : isSummaryHardwareEligible(getSummaryHardwareContext(aiAddonStatusSnapshot));
  const hideUninstalledSetupAction = usable.length === 0 && !hardwareSupported;
  manage.hidden = hideUninstalledSetupAction;
  manage.textContent = usable.length ? 'Manage models' : (hasInstalledModel ? 'Manage models' : 'Set up Summaries & Chat');
  manage.onclick = openSettingsAtAiAddons;

  if (usable.length === 0 && !hasUnavailableSaved) {
    select.hidden = true;
    if (labelPill) labelPill.hidden = true;
    return;
  }
  if (usable.length === 1 && !hasUnavailableSaved) {
    select.hidden = true;
    if (labelPill) {
      labelPill.hidden = false;
      labelPill.textContent = usable[0].modelName;
    }
    return;
  }

  if (labelPill) labelPill.hidden = true;
  select.hidden = false;
  select.replaceChildren();
  if (!defaultUsable) {
    select.add(new Option('Choose an available model', ''));
  }
  for (const model of usable) {
    const isDefault = defaultUsable && model.modelId === library.defaultModelId;
    select.add(new Option(isDefault ? `${model.modelName} · Default` : model.modelName, isDefault ? '' : model.modelId));
  }
  if (hasUnavailableSaved) {
    select.add(new Option(`${summaryModelName(saved, library)} · unavailable`, saved));
  }
  select.value = (saved && (!defaultUsable || saved !== library.defaultModelId)) ? saved : '';
  select.disabled = Boolean(chatState.sending);
  select.onchange = async () => {
    const modelId = select.value || null;
    try {
      if (chatState.activeThread) {
        const result = await window.electronAPI.updateChatThreadModel({ threadId: chatState.activeThread.id, modelId });
        if (result?.thread) chatState.activeThread = result.thread;
        else chatState.activeThread.modelId = modelId;
      } else chatState.pendingModelId = modelId;
      renderChatOnboardingAndComposer();
    } catch (error) { showAppToast(`Could not change model: ${error.message}`, 'error'); renderChatModelChoice(); }
  };
}

function updateAiAddonSettings(status) {
  if (typeof syncSummaryRuntimeCheckingPoll === 'function') syncSummaryRuntimeCheckingPoll(status);
  if (typeof renderSummaryModelLibrary === 'function') renderSummaryModelLibrary(status?.summaryLibrary);
  if (typeof renderChatModelChoice === 'function') renderChatModelChoice();
  const diarization = status && status.features && status.features.diarization;
  const summary = status && status.features && status.features.summary;
  const library = status && status.summaryLibrary;
  const usableInLibrary = library ? usableSummaryModels(library) : [];
  const hasInstalledSummaryError = Boolean(library?.models?.some((m) => summaryModelHasFiles(m) && (m.status === 'error' || m.removalPending)));
  const diarizationUnsupported = diarization && diarization.status === 'unsupported';
  const diarizationSetupLocking = isAiAddonSetupLockingControls({
    featureStatus: diarization && diarization.status,
    progressActive: aiAddonDownloadState.diarization.active,
    progressTerminal: Boolean(aiAddonDownloadState.diarization.terminal),
  });
  const summarySetupLocking = isAiAddonSetupLockingControls({
    featureStatus: summary && summary.status,
    progressActive: aiAddonDownloadState.summary.active,
    progressTerminal: Boolean(aiAddonDownloadState.summary.terminal),
  });
  const effectiveSummaryStatus = summarySetupLocking
    ? 'downloading'
    : (summary && summary.status === 'unsupported'
      ? 'unsupported'
      : library
        ? (usableInLibrary.length > 0 ? 'ready' : (hasInstalledSummaryError ? 'error' : (summary?.status || 'notConfigured')))
        : (summary?.status || 'notConfigured'));
  const hasActiveSetup = diarizationSetupLocking || summarySetupLocking;
  const overallStatus = hasActiveSetup
    ? 'downloading'
    : ((diarization && diarization.status === 'ready') || effectiveSummaryStatus === 'ready'
      ? 'ready'
      : ((diarization && diarization.status === 'error') || effectiveSummaryStatus === 'error' ? 'error' : 'notConfigured'));

  setStatusBadge(document.getElementById('ai-addons-status-badge'), overallStatus);

  const diarizationCard = document.getElementById('diarization-addon-card');
  const summaryCard = document.getElementById('summary-addon-card');
  if (diarizationCard) {
    diarizationCard.classList.toggle('is-unsupported', Boolean(diarizationUnsupported));
  }
  if (summaryCard) {
    summaryCard.classList.toggle('is-unsupported', Boolean(summary && summary.status === 'unsupported'));
  }

  if (diarization) {
    setStatusBadge(document.getElementById('diarization-status-badge'), diarization.status);
    const diarizationControlState = buildAiAddonControlState({
      feature: diarization,
      type: 'diarization',
      setupActive: diarizationSetupLocking,
      unsupported: diarizationUnsupported,
    });

    applyAiAddonButtonState({
      setupButton: document.getElementById('setup-diarization-btn'),
      validateButton: document.getElementById('validate-diarization-btn'),
      removeButton: document.getElementById('remove-diarization-btn'),
      controlState: diarizationControlState,
      setupLabel: getDiarizationSetupButtonLabel(),
      validateLabel: getAiAddonValidateButtonLabel(),
      removeLabel: getAiAddonRemoveButtonLabel(),
    });

    const statusText = document.getElementById('diarization-status-text');
    if (statusText) {
      const rendererPlatform = typeof getRendererPlatform === 'function' ? getRendererPlatform() : undefined;
      const isStoreBuild = Boolean(typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild);
      const missingDirectWinGpu = rendererPlatform === 'win32'
        && !isStoreBuild
        && diarization.status === 'notConfigured'
        && typeof homePromptContext !== 'undefined'
        && homePromptContext?.hasNvidiaGpu === false;
      const hasActionableReason = Boolean(
        diarization.error
        || (diarization.validation && diarization.validation.message)
        || (diarization.cache && diarization.cache.reason)
        || (diarization.runtimeCache && diarization.runtimeCache.reason)
        || (diarization.availability && diarization.availability.reason)
        || diarization.cliPresent === false,
      );
      if (diarization.status === 'notConfigured' && !hasActionableReason && !missingDirectWinGpu) {
        statusText.textContent = '';
        statusText.hidden = true;
      } else {
        let statusMessage = getDiarizationSetupMessage(diarization, {
          platform: rendererPlatform,
          isStoreBuild,
        });
        if (missingDirectWinGpu) {
          statusMessage = `${statusMessage} No NVIDIA GPU was detected on this Windows PC; Speaker Identification requires an NVIDIA GPU (CUDA).`;
        }
        statusText.textContent = statusMessage;
        statusText.hidden = !statusMessage;
      }
    }
    if (aiAddonDownloadState.diarization.active && isAiAddonTerminalStatus(diarization.status) && !aiAddonProgressHideTimers.diarization) {
      hideAiAddonProgressSoon('diarization', 2500);
    }
    updateDiarizationFootprint(diarization);
    const diarizationGpuGuidanceEl = document.getElementById('diarization-gpu-guidance');
    if (diarizationGpuGuidanceEl && typeof renderInlineGpuGuidanceBox === 'function') {
      if (diarization.status !== 'ready' && typeof getAiAddonPrerequisitePrompt === 'function') {
        const prompt = getAiAddonPrerequisitePrompt({
          featureType: 'diarization',
          feature: diarization,
          platform: typeof getRendererPlatform === 'function' ? getRendererPlatform() : '',
          arch: typeof homePromptContext !== 'undefined' && homePromptContext ? homePromptContext.arch : '',
          isStoreBuild: Boolean(typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild),
          gpuInfo: typeof lastGpuCheckInfo !== 'undefined' ? lastGpuCheckInfo : null,
          cudaInfo: typeof lastCudaCheckInfo !== 'undefined' ? lastCudaCheckInfo : null,
          systemCuda: typeof lastStoreSystemCudaStatus !== 'undefined' ? lastStoreSystemCudaStatus : null,
        });
        renderInlineGpuGuidanceBox(diarizationGpuGuidanceEl, prompt);
      } else {
        renderInlineGpuGuidanceBox(diarizationGpuGuidanceEl, null);
      }
    }
  }

  if (summary) {
    setStatusBadge(document.getElementById('summary-status-badge'), effectiveSummaryStatus);
    const summaryControlState = buildAiAddonControlState({
      feature: summary,
      type: 'summary',
      setupActive: summarySetupLocking,
    });
    const profileSelect = document.getElementById('summary-profile-select');
    if (profileSelect) {
      const savedProfile = loadSettings().summaryProfile;
      profileSelect.value = savedProfile || summary.profile || DEFAULT_SUMMARY_PROFILE;
      profileSelect.disabled = summarySetupLocking
        || effectiveSummaryStatus === 'unsupported'
        || (library ? usableInLibrary.length === 0 : !summaryControlState.canConfigure);
    }

    applyAiAddonButtonState({
      setupButton: document.getElementById('setup-summary-btn'),
      validateButton: document.getElementById('validate-summary-btn'),
      removeButton: document.getElementById('remove-summary-btn'),
      controlState: summaryControlState,
      setupLabel: getSummarySetupButtonLabel(),
      validateLabel: getAiAddonValidateButtonLabel(),
      removeLabel: getAiAddonRemoveButtonLabel(),
    });

    const statusText = document.getElementById('summary-status-text');
    if (statusText) {
      statusText.textContent = getSummarySetupMessage(summary);
    }
    if (aiAddonDownloadState.summary.active && (!library || aiAddonDownloadState.summary.terminal) && isAiAddonTerminalStatus(summary.status) && !aiAddonProgressHideTimers.summary) {
      hideAiAddonProgressSoon('summary', 2500);
    }
    updateSummaryFootprint(summary);
    const summaryGpuGuidanceEl = document.getElementById('summary-gpu-guidance');
    if (summaryGpuGuidanceEl && typeof renderInlineGpuGuidanceBox === 'function') {
      if (effectiveSummaryStatus !== 'ready' && typeof getAiAddonPrerequisitePrompt === 'function') {
        const prompt = getAiAddonPrerequisitePrompt({
          featureType: 'summary',
          feature: summary,
          platform: typeof getRendererPlatform === 'function' ? getRendererPlatform() : '',
          arch: typeof homePromptContext !== 'undefined' && homePromptContext ? homePromptContext.arch : '',
          isStoreBuild: Boolean(typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild),
          gpuInfo: typeof lastGpuCheckInfo !== 'undefined' ? lastGpuCheckInfo : null,
          cudaInfo: typeof lastCudaCheckInfo !== 'undefined' ? lastCudaCheckInfo : null,
          systemCuda: typeof lastStoreSystemCudaStatus !== 'undefined' ? lastStoreSystemCudaStatus : null,
        });
        renderInlineGpuGuidanceBox(summaryGpuGuidanceEl, prompt);
      } else {
        renderInlineGpuGuidanceBox(summaryGpuGuidanceEl, null);
      }
    }
  }

  renderAiAddonProgress('diarization');
  renderAiAddonProgress('summary');

  updateAiAddonFootprintWarning(status);
  updateSummaryGenerationButtons();
  if (historyLanguageCaptionMeeting) {
    updateSummaryLanguageCaptions(historyLanguageCaptionMeeting);
  }
  if (typeof renderCudaMigrationCard === 'function') {
    renderCudaMigrationCard();
  }
  if (typeof renderOnboardingWizardIfOpen === 'function') {
    renderOnboardingWizardIfOpen();
  }
}

async function refreshAiAddonSettings() {
  if (aiAddonStatusRefreshPromise) {
    return aiAddonStatusRefreshPromise;
  }

  const generation = summaryDeviceCheckGeneration;
  aiAddonStatusRefreshPromise = (async () => {
    try {
      if (typeof getCachedDistributionMode === 'function') {
        await getCachedDistributionMode();
      }
      const status = await window.electronAPI.getAiAddonStatus({ includeStorageSizes: false });
      if (generation !== summaryDeviceCheckGeneration) return null;
      aiAddonStatusSnapshot = status;
      updateAiAddonSettings(status);
      updateHomeAiAddonCTA(status);
      if (typeof refreshOpenMeetingDiarizationBanner === 'function') {
        refreshOpenMeetingDiarizationBanner();
      }
      const retryRow = document.getElementById('ai-addon-retry-row');
      if (retryRow) {
        retryRow.hidden = true;
      }
      return status;
    } catch (error) {
      if (generation !== summaryDeviceCheckGeneration) return null;
      if (typeof syncSummaryRuntimeCheckingPoll === 'function') syncSummaryRuntimeCheckingPoll(null);
      addLog(`Failed to check AI add-ons: ${error.message}`, 'error');
      setStatusBadge(document.getElementById('ai-addons-status-badge'), 'error');
      updateHomeAiAddonCTA(null);
      const retryRow = document.getElementById('ai-addon-retry-row');
      if (retryRow) {
        retryRow.hidden = false;
      }
      return null;
    } finally {
      if (generation === summaryDeviceCheckGeneration) aiAddonStatusRefreshPromise = null;
    }
  })();

  return aiAddonStatusRefreshPromise;
}

async function refreshHomeAiAddonPrompt() {
  const generation = summaryDeviceCheckGeneration;
  try {
    if (typeof getCachedDistributionMode === 'function') {
      await getCachedDistributionMode();
    }
    const isParakeetBusy = typeof parakeetEngineSettingsBusy !== 'undefined' && Boolean(parakeetEngineSettingsBusy);
    const parakeetPromise = (
      typeof window !== 'undefined'
      && window.electronAPI
      && typeof window.electronAPI.getTranscriptionEngineStatus === 'function'
      && !isParakeetBusy
    )
      ? window.electronAPI.getTranscriptionEngineStatus(
        typeof buildParakeetIpcOptions === 'function'
          ? buildParakeetIpcOptions({ includeStorage: false })
          : { engine: 'parakeet', includeStorage: false },
      ).catch(() => null)
      : Promise.resolve(null);
    const [status, nextParakeetStatus] = await Promise.all([
      window.electronAPI.getAiAddonStatus({ includeStorageSizes: false }),
      parakeetPromise,
    ]);
    if (generation !== summaryDeviceCheckGeneration) return null;
    if (
      nextParakeetStatus
      && typeof nextParakeetStatus.status === 'string'
      && typeof parakeetEngineStatus !== 'undefined'
      && !isParakeetBusy
    ) {
      parakeetEngineStatus = nextParakeetStatus;
    }
    aiAddonStatusSnapshot = status;
    if (typeof syncSummaryRuntimeCheckingPoll === 'function') syncSummaryRuntimeCheckingPoll(status);
    if (typeof renderSummaryModelLibrary === 'function') renderSummaryModelLibrary(status?.summaryLibrary);
    if (typeof renderChatOnboardingAndComposer === 'function') renderChatOnboardingAndComposer();
    updateHomeAiAddonCTA(status);
    updateSummaryGenerationButtons();
    if (typeof refreshOpenMeetingDiarizationBanner === 'function') {
      refreshOpenMeetingDiarizationBanner();
    }
    if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
      refreshCurrentMeetingAudioOnlyUI();
    }
    if (typeof renderOnboardingWizardIfOpen === 'function') {
      renderOnboardingWizardIfOpen();
    }
    return status;
  } catch (error) {
    if (generation !== summaryDeviceCheckGeneration) return null;
    if (typeof syncSummaryRuntimeCheckingPoll === 'function') syncSummaryRuntimeCheckingPoll(null);
    console.warn('Could not refresh home AI add-on prompt:', error);
    updateHomeAiAddonCTA(null);
    updateSummaryGenerationButtons();
    return null;
  }
}

async function withAiAddonAction(button, label, action) {
  setAiAddonControlsDisabled(true);
  setButtonBusy(button, true, label);
  let latestStatus = null;
  try {
    const status = await action();
    if (status) {
      latestStatus = status;
    } else {
      latestStatus = await refreshAiAddonSettings();
    }
  } catch (error) {
    console.error('AI add-on action failed:', error);
    addLog(`AI add-on action failed: ${error.message}`, 'error');
    appendAiAddonLog(`ERROR: ${error.message}`);
    latestStatus = await refreshAiAddonSettings();
  } finally {
    setButtonBusy(button, false);
    if (latestStatus) {
      aiAddonStatusSnapshot = latestStatus;
      updateAiAddonSettings(latestStatus);
      updateHomeAiAddonCTA(latestStatus);
    } else if (aiAddonStatusSnapshot) {
      updateAiAddonSettings(aiAddonStatusSnapshot);
      updateHomeAiAddonCTA(aiAddonStatusSnapshot);
    } else {
      setAiAddonControlsDisabled(false);
    }
  }
}

// Setup resolves with the add-on status even when it failed or was cancelled. Turn that into the same
// rejection as an IPC failure, so every caller reports it once and with main's message.
function requireAiAddonSetupSuccess(feature, result, modelId = null) {
  const outcome = resolveAiAddonSetupOutcome(result, { feature, modelId });
  if (outcome.ok) return result;
  const error = new Error(outcome.message);
  error.code = outcome.cancelled ? 'AI_ADDON_SETUP_CANCELLED' : (outcome.code || 'AI_ADDON_SETUP_FAILED');
  throw error;
}

async function withAiAddonSetupAction(feature, button, label, startMessage, action) {
  if (typeof beginDownloadsIndicatorAttempt === 'function') {
    beginDownloadsIndicatorAttempt(feature);
  }
  setAiAddonControlsDisabled(true);
  setButtonBusy(button, true, label);
  let latestStatus = null;
  try {
    const status = await action();
    if (status) {
      latestStatus = status;
    } else {
      latestStatus = await refreshAiAddonSettings();
    }
  } catch (error) {
    const wasCancelled = isSetupCancelError(error)
      || Boolean(feature === 'summary' && aiAddonDownloadState.summary?.cancelling);
    const message = getIpcErrorMessage(error, wasCancelled ? 'Cancelled.' : `${startMessage} failed.`);
    if (feature !== 'diarization' || !wasCancelled) {
      console.error('AI add-on setup failed:', error);
      addLog(`AI add-on setup failed: ${message}`, 'error');
      appendAiAddonLog(`ERROR: ${message}`);
    }
    if (wasCancelled) {
      if (typeof clearDownloadsIndicatorEntry === 'function') {
        clearDownloadsIndicatorEntry(feature);
      }
      setAiAddonProgressState(feature, {
        active: true,
        terminal: true,
        error: false,
        cancelling: false,
        percent: 0,
        message,
      });
      hideAiAddonProgressSoon(feature, 2500);
    } else {
      if (typeof ensureDownloadsIndicatorError === 'function') {
        ensureDownloadsIndicatorError(feature, message);
      }
      setAiAddonProgressState(feature, {
        active: true,
        terminal: true,
        error: true,
        cancelling: false,
        percent: 100,
        message,
      });
      hideAiAddonProgressSoon(feature, 5000);
    }
    latestStatus = await refreshAiAddonSettings();
  } finally {
    setButtonBusy(button, false);
    if (latestStatus) {
      aiAddonStatusSnapshot = latestStatus;
      updateAiAddonSettings(latestStatus);
      updateHomeAiAddonCTA(latestStatus);
    } else if (aiAddonStatusSnapshot) {
      updateAiAddonSettings(aiAddonStatusSnapshot);
      updateHomeAiAddonCTA(aiAddonStatusSnapshot);
    } else {
      setAiAddonControlsDisabled(false);
    }
  }
}

let aiAddonSettingsListenersBound = false;

function setupAiAddonSettingsListeners() {
  if (aiAddonSettingsListenersBound) {
    return;
  }
  aiAddonSettingsListenersBound = true;
  const retryAiAddonStatusBtn = document.getElementById('retry-ai-addon-status-btn');
  if (retryAiAddonStatusBtn) {
    retryAiAddonStatusBtn.addEventListener('click', () => {
      void refreshAiAddonSettings();
    });
  }
  const setupDiarizationBtn = document.getElementById('setup-diarization-btn');
  const homeSetupDiarizationBtn = document.getElementById('home-setup-diarization-btn');
  const cancelDiarizationBtn = document.getElementById('cancel-diarization-btn');
  const homeCancelDiarizationBtn = document.getElementById('home-cancel-diarization-btn');
  const validateDiarizationBtn = document.getElementById('validate-diarization-btn');
  const removeDiarizationBtn = document.getElementById('remove-diarization-btn');
  const setupSummaryBtn = document.getElementById('setup-summary-btn');
  const cancelSummaryBtn = document.getElementById('cancel-summary-btn');
  const validateSummaryBtn = document.getElementById('validate-summary-btn');
  const removeSummaryBtn = document.getElementById('remove-summary-btn');
  const summaryProfileSelect = document.getElementById('summary-profile-select');

  function canRunControlAction(featureName, action) {
    const feature = aiAddonStatusSnapshot && aiAddonStatusSnapshot.features
      ? aiAddonStatusSnapshot.features[featureName]
      : null;
    return canRunAiAddonControlAction({
      action,
      feature,
      type: featureName,
      unsupported: Boolean(feature && feature.status === 'unsupported'),
      setupActive: isAiAddonSetupLockingControls({
        featureStatus: feature && feature.status,
        progressActive: Boolean(aiAddonDownloadState[featureName] && aiAddonDownloadState[featureName].active),
        progressTerminal: Boolean(aiAddonDownloadState[featureName] && aiAddonDownloadState[featureName].terminal),
      }),
    });
  }

  async function startDiarizationSetup(button) {
    if (!canRunControlAction('diarization', 'configure')) {
      return null;
    }
    const diarization = aiAddonStatusSnapshot && aiAddonStatusSnapshot.features
      ? aiAddonStatusSnapshot.features.diarization
      : null;
    const hasVerifiedLocalPack = Boolean(
      diarization
      && (
        diarization.status === 'ready'
        || (
          diarization.packCache
          && diarization.packCache.installed === true
          && diarization.packCache.valid === true
          && diarization.status !== 'error'
          && diarization.validationStatus !== 'error'
        )
      ),
    );
    const needsDownloadConsent = !hasVerifiedLocalPack;
    if (needsDownloadConsent) {
      const distMode = (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode)
        ? cachedDistributionMode
        : (typeof getCachedDistributionMode === 'function' ? await getCachedDistributionMode() : null);
      const consentMessage = getDiarizationDownloadConsentMessage({
        feature: diarization,
        platform: getRendererPlatform(),
        isStoreBuild: Boolean(distMode && distMode.isStoreBuild),
      });
      if (!confirm(consentMessage)) {
        return null;
      }
    }
    return withAiAddonSetupAction('diarization', button, 'Setting up…', 'Speaker Identification setup', async () => {
      setAiAddonProgressState('diarization', {
        active: true,
        terminal: false,
        error: false,
        cancelling: false,
        percent: 0,
        message: 'Starting Speaker Identification setup…',
      });
      const status = requireAiAddonSetupSuccess(
        'diarization',
        await window.electronAPI.setupDiarization({ engine: 'speakrs' }),
      );
      addLog('Speaker Identification setup checked.');
      return status;
    });
  }

  async function cancelDiarizationSetup() {
    const previousMessage = aiAddonDownloadState.diarization?.message || '';
    const restoreProgress = () => {
      if (!aiAddonDownloadState.diarization?.terminal && aiAddonDownloadState.diarization?.cancelling) {
        setAiAddonProgressState('diarization', { cancelling: false, message: previousMessage });
      }
    };
    setAiAddonProgressState('diarization', { cancelling: true, message: 'Cancelling and cleaning up partial files…' });
    try {
      const result = await window.electronAPI.cancelDiarizationSetup();
      if (!result || !result.canceled) {
        restoreProgress();
      }
    } catch (error) {
      addLog(`Failed to cancel Speaker Identification setup: ${error.message}`, 'error');
      appendAiAddonLog(`ERROR: ${error.message}`);
      restoreProgress();
    }
  }

  if (setupDiarizationBtn) {
    setupDiarizationBtn.addEventListener('click', () => startDiarizationSetup(setupDiarizationBtn));
  }
  if (homeSetupDiarizationBtn) {
    homeSetupDiarizationBtn.addEventListener('click', () => startDiarizationSetup(homeSetupDiarizationBtn));
  }

  if (cancelDiarizationBtn) {
    cancelDiarizationBtn.addEventListener('click', cancelDiarizationSetup);
  }
  if (homeCancelDiarizationBtn) {
    homeCancelDiarizationBtn.addEventListener('click', cancelDiarizationSetup);
  }

  if (validateDiarizationBtn) {
    validateDiarizationBtn.addEventListener('click', () => {
      if (!canRunControlAction('diarization', 'validate')) {
        return;
      }
      withAiAddonAction(validateDiarizationBtn, 'Validating…', async () => {
        const status = await window.electronAPI.validateDiarizationSetup();
        addLog('Speaker Identification validation complete.');
        return status;
      });
    });
  }

  if (removeDiarizationBtn) {
    removeDiarizationBtn.addEventListener('click', () => {
      if (!canRunControlAction('diarization', 'remove')) {
        return;
      }
      if (!confirm(getDiarizationRemoveConfirmMessage())) {
        return;
      }
      withAiAddonAction(removeDiarizationBtn, 'Removing…', async () => {
        const status = await window.electronAPI.removeDiarizationSetup();
        addLog('Speaker Identification setup removed.');
        return status;
      });
    });
  }

  if (setupSummaryBtn) {
    setupSummaryBtn.addEventListener('click', () => {
      if (!canRunControlAction('summary', 'configure')) {
        return;
      }
      withAiAddonSetupAction('summary', setupSummaryBtn, 'Installing…', 'Summaries & Chat setup', async () => {
        const status = requireAiAddonSetupSuccess('summary', await window.electronAPI.setupSummaryModel({
          profile: summaryProfileSelect ? summaryProfileSelect.value : DEFAULT_SUMMARY_PROFILE,
        }));
        addLog('Summaries & Chat setup checked.');
        return status;
      });
    });
  }

  if (cancelSummaryBtn) {
    cancelSummaryBtn.addEventListener('click', async () => {
      setAiAddonProgressState('summary', { cancelling: true, message: 'Cancelling and cleaning up partial files…' });
      try {
        const result = await window.electronAPI.cancelSummaryModelSetup();
        if (!result || !result.canceled) {
          setAiAddonProgressState('summary', { active: false, cancelling: false, terminal: false, error: false });
        }
      } catch (error) {
        addLog(`Failed to cancel Summaries & Chat setup: ${error.message}`, 'error');
        appendAiAddonLog(`ERROR: ${error.message}`);
        setAiAddonProgressState('summary', { cancelling: false });
      }
    });
  }

  if (validateSummaryBtn) {
    validateSummaryBtn.addEventListener('click', () => {
      if (!canRunControlAction('summary', 'validate')) {
        return;
      }
      withAiAddonAction(validateSummaryBtn, 'Validating…', async () => {
        const status = await window.electronAPI.validateSummaryModel({});
        addLog('Summary model validation complete.');
        return status;
      });
    });
  }

  if (removeSummaryBtn) {
    removeSummaryBtn.addEventListener('click', () => {
      if (!canRunControlAction('summary', 'remove')) {
        return;
      }
      if (!confirm('Disable and remove the Summaries & Chat model from this device? Summaries and Chat will stay off until you enable them again. Your recordings and transcripts are not affected.')) {
        return;
      }
      withAiAddonAction(removeSummaryBtn, 'Removing…', async () => {
        const removedModelId = aiAddonStatusSnapshot?.features?.summary?.modelId || null;
        const status = await window.electronAPI.removeSummaryModel({});
        clearResolvedDownloadFailures('summary', removedModelId);
        addLog('Summary model removed.');
        return status;
      });
    });
  }

  if (summaryProfileSelect) {
    summaryProfileSelect.addEventListener('change', () => {
      saveSettings({ summaryProfile: summaryProfileSelect.value });
    });
  }

  if (window.electronAPI.onAiAddonProgress) {
    registerCleanup(window.electronAPI.onAiAddonProgress((progress) => {
      handleAiAddonProgress(progress);
      if (shouldLogAiAddonProgress(progress)) {
        appendAiAddonLog(progress.message);
        addLog(progress.message);
      }
    }));
  }
}

// ============================================================================
// Transcription engine settings
// ============================================================================

function renderTranscriptionEngineSettings() {
  const parakeetRow = document.getElementById('parakeet-engine-row');
  const parakeetBadge = document.getElementById('parakeet-status-badge');
  const parakeetStatusText = document.getElementById('parakeet-status-text');
  const parakeetActiveWarning = document.getElementById('parakeet-active-warning');
  const runsOnEl = document.getElementById('parakeet-runs-on');
  const storageUsedEl = document.getElementById('parakeet-storage-used');
  const operationError = document.getElementById('parakeet-operation-error');
  const progress = document.getElementById('parakeet-progress');
  const progressTrack = document.getElementById('parakeet-progress-track');
  const progressBar = document.getElementById('parakeet-progress-bar');
  const progressText = document.getElementById('parakeet-progress-text');
  const downloadSize = document.getElementById('parakeet-download-size');
  const legacyV2Notice = document.getElementById('parakeet-legacy-v2-notice');
  if (!parakeetRow || !parakeetStatusText) return;

  if (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode === null && typeof getCachedDistributionMode === 'function') {
    void getCachedDistributionMode().then(() => {
      if (cachedDistributionMode !== null) {
        renderTranscriptionEngineSettings();
      }
    });
  }

  const isStoreBuild = Boolean(
    typeof cachedDistributionMode !== 'undefined'
    && cachedDistributionMode
    && cachedDistributionMode.isStoreBuild,
  );
  const activity = getParakeetSetupActivity();
  const view = buildParakeetSettingsView({
    status: parakeetEngineStatus,
    operation: activity.operation,
    progress: activity.progress,
    error: parakeetEngineOperationError,
    formatBytes,
    isStoreBuild,
    platform: typeof getRendererPlatform === 'function' ? getRendererPlatform() : '',
    arch: typeof homePromptContext !== 'undefined' && homePromptContext ? homePromptContext.arch : '',
    gpuInfo: typeof lastGpuCheckInfo !== 'undefined' ? lastGpuCheckInfo : null,
    cudaInfo: typeof lastCudaCheckInfo !== 'undefined' ? lastCudaCheckInfo : null,
    systemCuda: typeof lastStoreSystemCudaStatus !== 'undefined' ? lastStoreSystemCudaStatus : null,
  });

  if (runsOnEl) {
    runsOnEl.textContent = view.runsOn || (view.state === 'checking' ? 'Checking…' : 'Not available on this device');
  }
  if (storageUsedEl) {
    storageUsedEl.textContent = view.storageText || (view.state === 'checking' ? 'Checking…' : '—');
  }

  if (parakeetBadge) {
    const isBusy = ACTIVE_PARAKEET_UI_STATES.has(view.state);
    parakeetBadge.textContent = view.statusLabel;
    parakeetBadge.classList.remove('enabled', 'disabled', 'installing');
    parakeetBadge.classList.add(isBusy ? 'installing' : (view.state === 'ready' ? 'enabled' : 'disabled'));
  }

  const activeEngine = typeof transcriptionEnginePreferences !== 'undefined' && transcriptionEnginePreferences?.activeEngine
    ? transcriptionEnginePreferences.activeEngine
    : 'parakeet';
  const activeEngineBadge = document.getElementById('transcription-active-engine-badge');
  if (activeEngineBadge && typeof formatActiveTranscriptionEngineLabel === 'function') {
    activeEngineBadge.textContent = formatActiveTranscriptionEngineLabel(transcriptionEnginePreferences);
  }
  const parakeetUseBtn = document.getElementById('parakeet-use-btn');
  if (parakeetUseBtn) {
    parakeetUseBtn.hidden = !(view.state === 'ready' && activeEngine !== 'parakeet');
    parakeetUseBtn.disabled = isParakeetActionBlocked();
  }

  parakeetStatusText.textContent = view.statusText;
  if (parakeetStatusText.classList) {
    parakeetStatusText.classList.toggle('sr-only', view.state === 'ready');
  }
  if (parakeetActiveWarning) parakeetActiveWarning.hidden = activeEngine !== 'parakeet' || !view.activeUnavailable;
  if (operationError) {
    operationError.textContent = parakeetEngineOperationError;
    operationError.hidden = !parakeetEngineOperationError;
  }
  const parakeetGpuGuidanceEl = document.getElementById('parakeet-gpu-guidance');
  if (parakeetGpuGuidanceEl && typeof renderInlineGpuGuidanceBox === 'function') {
    const showParakeetGuidance = view.state !== 'ready'
      && view.gpuGuidance
      && Array.isArray(view.gpuGuidance.links)
      && view.gpuGuidance.links.length > 0;
    renderInlineGpuGuidanceBox(parakeetGpuGuidanceEl, showParakeetGuidance ? view.gpuGuidance : null);
  }

  const showProgress = ACTIVE_PARAKEET_UI_STATES.has(view.state) || view.state === 'removing';
  if (progress) progress.hidden = !showProgress;
  if (progressBar) {
    progressBar.classList.toggle('is-indeterminate', view.progressPercent == null);
    progressBar.style.width = view.progressPercent == null ? '28%' : `${view.progressPercent}%`;
  }
  if (progressTrack) {
    if (view.progressPercent == null) {
      progressTrack.removeAttribute('aria-valuenow');
    } else {
      progressTrack.setAttribute('aria-valuenow', String(view.progressPercent));
    }
  }
  if (progressText) progressText.textContent = view.progressText;

  if (downloadSize) {
    downloadSize.hidden = view.state !== 'not-installed' || view.downloadBytes == null;
    const runtimeBundled = Boolean(view.runtimeBundled || isStoreBuild);
    downloadSize.textContent = view.downloadBytes == null
      ? ''
      : (runtimeBundled
        ? `Model download: ${formatBytes(view.downloadBytes)} (runtime included with AvaNevis).`
        : `Model and runtime download: ${formatBytes(view.downloadBytes)} total.`);
  }
  if (legacyV2Notice) {
    legacyV2Notice.hidden = !view.legacyV2Installed || !view.legacyV2Notice;
    legacyV2Notice.textContent = view.legacyV2Notice || '';
  }
  const setupClarity = document.getElementById('parakeet-setup-clarity');
  if (setupClarity) {
    setupClarity.textContent = view.setupClarityText || '';
    setupClarity.hidden = !view.setupClarityText;
  }

  const adapterRow = document.getElementById('parakeet-adapter-row');
  const adapterSelect = document.getElementById('parakeet-adapter-select');
  const adapterHint = document.getElementById('parakeet-adapter-hint');
  if (Array.isArray(parakeetEngineStatus?.availableAdapters)) {
    renderTranscriptionEngineSettings._lastAvailableAdapters = parakeetEngineStatus.availableAdapters;
  }
  const previousAdapters = Array.isArray(renderTranscriptionEngineSettings._lastAvailableAdapters)
    ? renderTranscriptionEngineSettings._lastAvailableAdapters
    : [];
  const availableAdapters = Array.isArray(parakeetEngineStatus?.availableAdapters)
    ? parakeetEngineStatus.availableAdapters
    : (parakeetEngineStatus === null ? previousAdapters : []);
  if (adapterRow && adapterSelect) {
    if (availableAdapters.length > 1) {
      adapterRow.hidden = false;
      const activeAdapterId = transcriptionEnginePreferences?.parakeet?.adapterId
        || parakeetEngineStatus?.adapterId
        || availableAdapters[0].adapterId;
      const signature = availableAdapters
        .map((item) => `${item.adapterId}:${item.device || ''}:${Number.isFinite(item.downloadBytes) ? item.downloadBytes : ''}`)
        .join('|');
      if (adapterSelect.dataset.adapterSignature !== signature) {
        const fragment = document.createDocumentFragment();
        for (const item of availableAdapters) {
          const option = document.createElement('option');
          option.value = item.adapterId;
          option.dataset.device = item.device || '';
          option.textContent = item.device === 'cpu'
            ? 'CPU (int8)'
            : 'NVIDIA GPU (CUDA)';
          fragment.appendChild(option);
        }
        adapterSelect.replaceChildren(fragment);
        adapterSelect.dataset.adapterSignature = signature;
      }
      adapterSelect.value = activeAdapterId;
      adapterSelect.disabled = isParakeetActionBlocked() || parakeetEngineStatus === null;
      if (adapterHint) {
        const activeAdapter = availableAdapters.find((item) => item.adapterId === activeAdapterId)
          || availableAdapters[0];
        if (activeAdapter) {
          const hasDownloadBytes = Number.isFinite(activeAdapter.downloadBytes) && activeAdapter.downloadBytes > 0;
          const sizeLabel = hasDownloadBytes
            ? `${formatBytes(activeAdapter.downloadBytes)} download`
            : '';
          if (activeAdapter.device === 'cpu') {
            adapterHint.textContent = sizeLabel
              ? `INT8 · ${sizeLabel} · No NVIDIA GPU required`
              : 'INT8 · No NVIDIA GPU required';
          } else {
            adapterHint.textContent = sizeLabel
              ? `FP32 · ${sizeLabel}`
              : 'FP32';
          }
          adapterHint.hidden = false;
        } else {
          adapterHint.textContent = '';
          adapterHint.hidden = true;
        }
      }
    } else {
      adapterRow.hidden = true;
      if (adapterHint) {
        adapterHint.textContent = '';
        adapterHint.hidden = true;
      }
    }
  }

  const actions = new Set(view.actions);
  const setActionVisible = (id, key) => {
    const button = document.getElementById(id);
    if (!button) return;
    button.hidden = !actions.has(key);
    button.disabled = key === 'cancel'
      ? activity.cancelRequested
      : isParakeetActionBlocked();
  };
  setActionVisible('parakeet-setup-btn', 'setup');
  setActionVisible('parakeet-cancel-btn', 'cancel');
  setActionVisible('parakeet-recheck-btn', 'recheck');
  setActionVisible('parakeet-validate-btn', 'validate');
  setActionVisible('parakeet-repair-btn', 'repair');
  setActionVisible('parakeet-remove-btn', 'remove');
  const cancelButton = document.getElementById('parakeet-cancel-btn');
  if (cancelButton) {
    cancelButton.textContent = activity.cancelRequested ? 'Cancelling…' : 'Cancel';
  }
  const setupButton = document.getElementById('parakeet-setup-btn');
  if (setupButton) {
    setupButton.textContent = view.runtimeBundled || isStoreBuild
      ? 'Download model'
      : 'Download model and runtime';
  }
  const repairButton = document.getElementById('parakeet-repair-btn');
  if (repairButton) repairButton.textContent = 'Repair';
  if (typeof renderQwen3AsrSettings === 'function') {
    renderQwen3AsrSettings();
  }
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  if (typeof renderOnboardingWizardIfOpen === 'function') {
    renderOnboardingWizardIfOpen();
  }
}

function setSettingsTranscriptionTab(tabEngine, { focus = false } = {}) {
  const nextTab = tabEngine === 'qwen3-asr' ? 'qwen3-asr' : 'parakeet';
  settingsTranscriptionActiveTab = nextTab;
  const parakeetTab = document.getElementById('settings-parakeet-tab');
  const qwenTab = document.getElementById('settings-qwen-tab');
  const parakeetPanel = document.getElementById('parakeet-engine-card');
  const qwenPanel = document.getElementById('qwen-engine-card');
  const isQwen = nextTab === 'qwen3-asr';

  if (parakeetTab) {
    parakeetTab.setAttribute('aria-selected', isQwen ? 'false' : 'true');
    parakeetTab.tabIndex = isQwen ? -1 : 0;
  }
  if (qwenTab) {
    qwenTab.setAttribute('aria-selected', isQwen ? 'true' : 'false');
    qwenTab.tabIndex = isQwen ? 0 : -1;
  }
  if (parakeetPanel) parakeetPanel.hidden = isQwen;
  if (qwenPanel) qwenPanel.hidden = !isQwen;

  if (focus) {
    (isQwen ? qwenTab : parakeetTab)?.focus();
  }
  if (isQwen && qwenEngineStatus === null && typeof refreshQwen3AsrEngineStatus === 'function') {
    void refreshQwen3AsrEngineStatus();
  }
}

function isQwenActionBlocked() {
  return Boolean(
    qwenEngineSettingsBusy
    || (typeof cudaMigrationUiState !== 'undefined' && cudaMigrationUiState && cudaMigrationUiState.busy),
  );
}

function getQwen3AsrSettingsView() {
  if (typeof buildQwen3AsrSettingsView !== 'function') return null;
  const activeEngine = transcriptionEnginePreferences?.activeEngine || 'parakeet';
  const activeModelId = transcriptionEnginePreferences?.qwen3Asr?.modelId || 'qwen3-asr-0.6b';
  return buildQwen3AsrSettingsView({
    status: qwenEngineStatus,
    activeEngine,
    activeModelId,
    operation: qwenEngineOperation,
    operationModelId: qwenEngineOperationModelId,
    progress: qwenSetupProgress,
    error: qwenEngineOperationError,
    errorModelId: qwenEngineOperationErrorModelId,
    cancelRequested: qwenSetupCancelRequested,
    actionBlocked: isQwenActionBlocked(),
    formatBytes,
  });
}

function getQwenModelActionsSignature(actions) {
  return Array.isArray(actions)
    ? actions.map((action) => `${action.id}:${action.variant}`).join(',')
    : '';
}

function updateQwen3AsrModelProgressInPlace(modelId) {
  const listEl = document.getElementById('qwen-model-list');
  const view = getQwen3AsrSettingsView();
  if (!listEl || !view) return false;

  const targetId = modelId
    ? (typeof normalizeQwenModelId === 'function' ? normalizeQwenModelId(modelId) : String(modelId))
    : qwenEngineOperationModelId;
  if (!targetId) return false;

  const model = view.models.find((entry) => entry.id === targetId);
  if (!model) return false;

  const rows = Array.from(listEl.children || []);
  const row = rows.find((child) => child?.dataset?.modelId === model.id) || null;
  if (!row) return false;

  const expectedActionsSig = getQwenModelActionsSignature(model.actions);
  const progressWrap = row.querySelector('.transcription-engine-progress');
  const errorEl = row.querySelector('.transcription-engine-operation-error');
  const wantsProgress = Boolean(model.progress && model.progress.visible);
  const wantsError = Boolean(model.errorText);

  if (row.dataset.modelState !== model.state
      || row.dataset.actionsSignature !== expectedActionsSig
      || Boolean(progressWrap) !== wantsProgress
      || Boolean(errorEl) !== wantsError) {
    return false;
  }

  if (wantsProgress && progressWrap) {
    const track = progressWrap.querySelector('.progress-bar-container');
    const bar = progressWrap.querySelector('.progress-bar');
    const text = progressWrap.querySelector('.progress-text');
    if (track) {
      if (model.progress.percent == null) {
        track.removeAttribute?.('aria-valuenow');
      } else {
        track.setAttribute('aria-valuenow', String(model.progress.percent));
      }
    }
    if (bar) {
      bar.classList.toggle('is-indeterminate', Boolean(model.progress.indeterminate));
      bar.style.width = model.progress.percent == null ? '28%' : `${model.progress.percent}%`;
    }
    if (text) {
      text.textContent = model.progress.text || '';
    }
  }

  const actionsEl = row.querySelector('.transcription-model-actions');
  if (actionsEl) {
    const buttons = Array.from(actionsEl.children || []);
    for (const action of model.actions) {
      const btn = buttons.find((el) => el?.dataset?.qwenAction === action.id);
      if (btn) {
        btn.disabled = Boolean(action.disabled);
        btn.textContent = action.label;
      }
    }
  }

  return true;
}

function updateOnboardingQwenProgressInPlace() {
  if (typeof onboardingWizardOpen === 'undefined' || !onboardingWizardOpen) {
    return true;
  }
  const activeStep = Array.isArray(onboardingWizardSteps)
    ? onboardingWizardSteps[onboardingWizardStepIndex]
    : null;
  if (!activeStep || activeStep.id !== 'transcription') {
    return false;
  }
  if (typeof getOnboardingQwenView !== 'function' || typeof getOnboardingHardwareContext !== 'function') {
    return false;
  }
  const effectiveQwen = getOnboardingQwenView(getOnboardingHardwareContext());
  if (!effectiveQwen) return false;

  const qwenProgWrap = document.getElementById('onboarding-qwen-progress');
  const qwenProgTrack = document.getElementById('onboarding-qwen-progress-track');
  const qwenProgBar = document.getElementById('onboarding-qwen-progress-bar');
  const qwenProgText = document.getElementById('onboarding-qwen-progress-text');
  const qwenCancelBtn = document.getElementById('onboarding-qwen-cancel-btn');

  if (!qwenProgWrap || !qwenCancelBtn) return false;
  if (Boolean(!qwenProgWrap.hidden) !== Boolean(effectiveQwen.progress && effectiveQwen.progress.visible)
      || Boolean(!qwenCancelBtn.hidden) !== Boolean(effectiveQwen.isBusy)) {
    return false;
  }

  if (qwenProgBar) {
    qwenProgBar.classList.toggle('is-indeterminate', Boolean(effectiveQwen.progress.indeterminate));
    qwenProgBar.style.width = effectiveQwen.progress.percent == null ? '28%' : `${effectiveQwen.progress.percent}%`;
  }
  if (qwenProgTrack) {
    if (effectiveQwen.progress.percent == null) qwenProgTrack.removeAttribute?.('aria-valuenow');
    else qwenProgTrack.setAttribute('aria-valuenow', String(effectiveQwen.progress.percent));
  }
  if (qwenProgText) {
    qwenProgText.textContent = effectiveQwen.progress.text || '';
  }
  qwenCancelBtn.disabled = !effectiveQwen.canCancel;
  qwenCancelBtn.textContent = effectiveQwen.cancelButtonLabel || 'Cancel';
  return true;
}

function renderQwen3AsrSettings() {
  const listEl = document.getElementById('qwen-model-list');
  const view = getQwen3AsrSettingsView();
  if (!listEl || !view) return;

  const unsupportedEl = document.getElementById('qwen-engine-unsupported');
  if (unsupportedEl) {
    unsupportedEl.textContent = view.unsupportedMessage || '';
    unsupportedEl.hidden = view.supported || !view.unsupportedMessage;
  }

  const frag = document.createDocumentFragment();
  for (const model of view.models) {
    const row = document.createElement('div');
    row.className = 'transcription-model-row';
    row.dataset.modelId = model.id;
    row.dataset.modelState = model.state;
    row.dataset.actionsSignature = getQwenModelActionsSignature(model.actions);

    const heading = document.createElement('div');
    heading.className = 'transcription-model-heading';

    const title = document.createElement('span');
    title.className = 'transcription-model-title';
    title.textContent = model.title;

    const badges = document.createElement('span');
    badges.className = 'transcription-model-badges';
    if (model.fitBadge) {
      const fitPill = document.createElement('span');
      fitPill.className = `onboarding-pill${model.fitBadgeTone === 'accent' ? ' is-accent' : (model.fitBadgeTone === 'warn' ? ' is-warn' : '')}`;
      fitPill.textContent = model.fitBadge;
      badges.appendChild(fitPill);
    }
    if (model.statusBadge) {
      const statusBadge = document.createElement('span');
      statusBadge.className = `setting-badge${model.statusBadgeTone ? ` ${model.statusBadgeTone}` : ''}`;
      statusBadge.textContent = model.statusBadge;
      badges.appendChild(statusBadge);
    }
    heading.append(title, badges);
    row.appendChild(heading);

    const meta = document.createElement('p');
    meta.className = 'transcription-model-meta';
    meta.textContent = model.metaLine;
    row.appendChild(meta);

    if (model.fitNote) {
      const fitNote = document.createElement('p');
      fitNote.className = 'transcription-model-fit-note';
      fitNote.textContent = model.fitNote;
      row.appendChild(fitNote);
    }

    if (model.errorText) {
      const errEl = document.createElement('p');
      errEl.className = 'transcription-engine-operation-error';
      errEl.setAttribute('role', 'alert');
      errEl.textContent = model.errorText;
      row.appendChild(errEl);
    }

    if (model.progress && model.progress.visible) {
      const progressWrap = document.createElement('div');
      progressWrap.className = 'transcription-engine-progress';
      const track = document.createElement('div');
      track.className = 'progress-bar-container';
      track.setAttribute('role', 'progressbar');
      track.setAttribute('aria-label', `Qwen3-ASR ${model.shortLabel} progress`);
      track.setAttribute('aria-valuemin', '0');
      track.setAttribute('aria-valuemax', '100');
      if (model.progress.percent != null) {
        track.setAttribute('aria-valuenow', String(model.progress.percent));
      }
      const bar = document.createElement('div');
      bar.className = `progress-bar${model.progress.indeterminate ? ' is-indeterminate' : ''}`;
      bar.style.width = model.progress.percent == null ? '28%' : `${model.progress.percent}%`;
      track.appendChild(bar);
      const text = document.createElement('p');
      text.className = 'progress-text';
      text.setAttribute('role', 'status');
      text.setAttribute('aria-live', 'polite');
      text.textContent = model.progress.text || '';
      progressWrap.append(track, text);
      row.appendChild(progressWrap);
    }

    if (model.actions.length > 0) {
      const actionsEl = document.createElement('div');
      actionsEl.className = 'transcription-model-actions';
      for (const action of model.actions) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn btn-${action.variant} btn-small`;
        btn.textContent = action.label;
        btn.disabled = Boolean(action.disabled);
        btn.dataset.qwenAction = action.id;
        btn.dataset.modelId = model.id;
        actionsEl.appendChild(btn);
      }
      row.appendChild(actionsEl);
    }

    frag.appendChild(row);
  }
  listEl.replaceChildren(frag);
}

async function refreshQwen3AsrEngineStatus({ allowWhileBusy = false, includeStorage = true } = {}) {
  if (qwenEngineSettingsBusy && !allowWhileBusy) return qwenEngineStatus;
  refreshQwen3AsrEngineStatus._epoch = (refreshQwen3AsrEngineStatus._epoch || 0) + 1;
  const epoch = refreshQwen3AsrEngineStatus._epoch;
  let nextStatus = null;
  let nextError = '';
  try {
    if (typeof window.electronAPI?.getTranscriptionEngineStatus !== 'function') {
      throw new Error('Qwen3-ASR status is unavailable in this version.');
    }
    nextStatus = await window.electronAPI.getTranscriptionEngineStatus({
      engine: 'qwen3-asr',
      includeStorage,
    });
  } catch (error) {
    nextStatus = { engine: 'qwen3-asr', status: 'unknown', supported: true, models: [] };
    nextError = error?.message || 'Could not check Qwen3-ASR status.';
  }
  if (epoch !== refreshQwen3AsrEngineStatus._epoch || (qwenEngineSettingsBusy && !allowWhileBusy)) {
    return qwenEngineStatus;
  }
  qwenEngineStatus = nextStatus;
  if (nextError) {
    qwenEngineOperationError = nextError;
    qwenEngineOperationErrorModelId = '';
  }
  renderTranscriptionEngineSettings();
  if (typeof updateHomeAiAddonCTA === 'function') {
    updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
  }
  return qwenEngineStatus;
}

function updateQwenDownloadsIndicator(event) {
  const modelMeta = typeof describeQwen3AsrModel === 'function'
    ? describeQwen3AsrModel(event?.modelId || qwenEngineOperationModelId)
    : { shortLabel: '0.6B' };
  const phase = String(event?.phase || '').toLowerCase();
  if (phase === 'completed' || phase === 'cancelled') {
    if (typeof removeGlobalDownloadEntry === 'function') {
      removeGlobalDownloadEntry('qwen3-asr');
    }
    return;
  }
  if (typeof upsertGlobalDownloadEntry !== 'function') return;
  const isError = phase === 'error';
  upsertGlobalDownloadEntry({
    id: 'qwen3-asr',
    source: 'qwen3-asr',
    engine: 'qwen3-asr',
    modelId: event?.modelId || qwenEngineOperationModelId || null,
    operationId: event?.operationId || qwenSetupOperationId || null,
    operation: event?.operation || qwenEngineOperation || 'install',
    label: `Qwen3-ASR ${modelMeta.shortLabel}`,
    status: isError ? 'error' : (qwenSetupCancelRequested ? 'cancelling' : 'active'),
    phase: phase || 'downloading',
    percent: Number.isFinite(Number(event?.percent)) ? Math.round(Number(event.percent)) : null,
    downloadedBytes: event?.downloadedBytes,
    totalBytes: event?.totalBytes,
    speedBytesPerSec: event?.speedBytesPerSec,
    etaSeconds: event?.etaSeconds,
    message: event?.message || (isError ? 'Qwen3-ASR setup failed.' : `Downloading Qwen3-ASR ${modelMeta.shortLabel}…`),
    settingsTarget: 'transcription',
  }, {
    onCancel: () => cancelQwen3AsrSetup(),
  });
}

function handleQwen3AsrSetupProgress(event) {
  if (!event) return;
  updateQwenDownloadsIndicator(event);
  const phase = String(event.phase || '').toLowerCase();
  const isTerminal = phase === 'completed' || phase === 'cancelled' || phase === 'error';
  if (!qwenEngineSettingsBusy) {
    if (isTerminal) {
      void refreshQwen3AsrEngineStatus();
    }
    return;
  }
  if (isTerminal) {
    if (!qwenSetupOwnedByRenderer) {
      const finishedModelId = event.modelId ? String(event.modelId) : qwenEngineOperationModelId;
      qwenEngineSettingsBusy = false;
      qwenEngineOperation = null;
      qwenEngineOperationModelId = '';
      qwenSetupProgress = null;
      qwenSetupOperationId = null;
      qwenSetupCancelRequested = false;
      qwenSetupCancelSent = false;
      if (phase === 'error') {
        qwenEngineOperationError = event.message || 'Qwen3-ASR setup failed.';
        qwenEngineOperationErrorModelId = finishedModelId;
      }
      renderQwen3AsrSettings();
      if (typeof onboardingWizardOpen !== 'undefined' && onboardingWizardOpen && typeof renderOnboardingWizard === 'function') {
        renderOnboardingWizard();
      }
      void refreshQwen3AsrEngineStatus();
    }
    return;
  }
  const operationId = String(event.operationId || '');
  if (qwenSetupOperationId && operationId && operationId !== qwenSetupOperationId) return;
  if (operationId) qwenSetupOperationId = operationId;
  if (event.modelId) qwenEngineOperationModelId = String(event.modelId);
  qwenSetupProgress = {
    phase: event.phase,
    percent: event.percent,
    downloadedBytes: event.downloadedBytes,
    totalBytes: event.totalBytes,
    speedBytesPerSec: event.speedBytesPerSec,
    etaSeconds: event.etaSeconds,
    message: event.message,
  };
  if (qwenSetupCancelRequested) void sendQwen3AsrSetupCancellation();
  const targetModelId = event.modelId ? String(event.modelId) : qwenEngineOperationModelId;
  if (!updateQwen3AsrModelProgressInPlace(targetModelId)) {
    renderQwen3AsrSettings();
  }
  if (typeof onboardingWizardOpen !== 'undefined' && onboardingWizardOpen) {
    if (!updateOnboardingQwenProgressInPlace() && typeof renderOnboardingWizard === 'function') {
      renderOnboardingWizard();
    }
  }
}

async function sendQwen3AsrSetupCancellation() {
  if (!qwenSetupOperationId || qwenSetupCancelSent) return;
  qwenSetupCancelSent = true;
  try {
    await window.electronAPI.cancelTranscriptionEngineSetup({
      engine: 'qwen3-asr',
      operationId: qwenSetupOperationId,
    });
  } catch (error) {
    qwenEngineOperationError = error?.message || 'Could not cancel Qwen3-ASR setup.';
    qwenEngineOperationErrorModelId = qwenEngineOperationModelId;
    renderTranscriptionEngineSettings();
  }
}

async function setupQwen3AsrModel(modelId, { repair = false, activateOnSuccess = false } = {}) {
  if (isQwenActionBlocked()) return;
  const normalizedModelId = typeof normalizeQwenModelId === 'function'
    ? normalizeQwenModelId(modelId)
    : (modelId || 'qwen3-asr-0.6b');
  if (typeof ensureParakeetSetupProgressListener === 'function') {
    ensureParakeetSetupProgressListener();
  }
  qwenEngineSettingsBusy = true;
  qwenSetupOwnedByRenderer = true;
  qwenEngineOperation = repair ? 'repair' : 'install';
  qwenEngineOperationModelId = normalizedModelId;
  qwenSetupProgress = { phase: 'downloading', percent: null };
  qwenSetupOperationId = null;
  qwenSetupCancelRequested = false;
  qwenSetupCancelSent = false;
  qwenEngineOperationError = '';
  qwenEngineOperationErrorModelId = '';
  updateQwenDownloadsIndicator({ modelId: normalizedModelId, phase: 'downloading' });
  renderTranscriptionEngineSettings();

  try {
    const result = await window.electronAPI.setupTranscriptionEngine({
      engine: 'qwen3-asr',
      modelId: normalizedModelId,
      ...(repair ? { repair: true } : {}),
    });
    if (result && result.ok === false
        && result.code !== 'QWEN3_ASR_SETUP_CANCELLED'
        && result.code !== 'AI_ADDON_SETUP_CANCELLED') {
      qwenEngineOperationError = result.message || 'Qwen3-ASR setup did not finish.';
      qwenEngineOperationErrorModelId = normalizedModelId;
      updateQwenDownloadsIndicator({ modelId: normalizedModelId, phase: 'error', message: qwenEngineOperationError });
    } else if (result && result.ok !== false && !qwenSetupCancelRequested) {
      updateQwenDownloadsIndicator({ modelId: normalizedModelId, phase: 'completed' });
      const meta = typeof describeQwen3AsrModel === 'function' ? describeQwen3AsrModel(normalizedModelId) : { shortLabel: normalizedModelId };
      addLog(`Qwen3-ASR ${meta.shortLabel} is ready on this device.`);
      if (activateOnSuccess) {
        persistTranscriptionEnginePreferences({
          activeEngine: 'qwen3-asr',
          qwen3Asr: { modelId: normalizedModelId },
        });
      }
    } else {
      updateQwenDownloadsIndicator({ modelId: normalizedModelId, phase: 'cancelled' });
    }
  } catch (error) {
    qwenEngineOperationError = error?.message || 'Qwen3-ASR setup failed.';
    qwenEngineOperationErrorModelId = normalizedModelId;
    updateQwenDownloadsIndicator({
      modelId: normalizedModelId,
      phase: qwenSetupCancelRequested ? 'cancelled' : 'error',
      message: qwenEngineOperationError,
    });
  } finally {
    const savedErr = qwenEngineOperationError;
    const savedErrModel = qwenEngineOperationErrorModelId;
    qwenEngineOperation = null;
    qwenEngineOperationModelId = '';
    qwenSetupProgress = null;
    qwenSetupOperationId = null;
    qwenSetupCancelRequested = false;
    qwenSetupCancelSent = false;
    qwenSetupOwnedByRenderer = false;
    await refreshQwen3AsrEngineStatus({ allowWhileBusy: true });
    qwenEngineSettingsBusy = false;
    if (savedErr) {
      qwenEngineOperationError = savedErr;
      qwenEngineOperationErrorModelId = savedErrModel;
    }
    renderTranscriptionEngineSettings();
    if (typeof updateHomeAiAddonCTA === 'function') {
      updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
    }
  }
}

async function cancelQwen3AsrSetup() {
  if (!qwenEngineSettingsBusy) return;
  qwenSetupCancelRequested = true;
  if (!updateQwen3AsrModelProgressInPlace(qwenEngineOperationModelId)) {
    renderQwen3AsrSettings();
  }
  if (typeof onboardingWizardOpen !== 'undefined' && onboardingWizardOpen) {
    if (!updateOnboardingQwenProgressInPlace() && typeof renderOnboardingWizard === 'function') {
      renderOnboardingWizard();
    }
  }
  await sendQwen3AsrSetupCancellation();
}

async function removeQwen3AsrModel(modelId) {
  if (isQwenActionBlocked()) return;
  const normalizedModelId = typeof normalizeQwenModelId === 'function'
    ? normalizeQwenModelId(modelId)
    : (modelId || 'qwen3-asr-0.6b');
  const isActive = transcriptionEnginePreferences?.activeEngine === 'qwen3-asr'
    && (transcriptionEnginePreferences?.qwen3Asr?.modelId || 'qwen3-asr-0.6b') === normalizedModelId;
  const promptText = typeof getQwen3AsrRemoveConfirmMessage === 'function'
    ? getQwen3AsrRemoveConfirmMessage(normalizedModelId, { isActive })
    : `Remove Qwen3-ASR ${normalizedModelId}? Saved recordings and transcripts will stay in History.`;
  if (typeof confirm === 'function' && !confirm(promptText)) {
    return;
  }
  qwenEngineSettingsBusy = true;
  qwenEngineOperation = 'remove';
  qwenEngineOperationModelId = normalizedModelId;
  qwenEngineOperationError = '';
  qwenEngineOperationErrorModelId = '';
  renderTranscriptionEngineSettings();
  try {
    const result = await window.electronAPI.removeTranscriptionEngine({
      engine: 'qwen3-asr',
      modelId: normalizedModelId,
    });
    if (result && result.ok === false) {
      qwenEngineOperationError = result.message || 'Could not remove Qwen3-ASR model.';
      qwenEngineOperationErrorModelId = normalizedModelId;
    } else {
      const meta = typeof describeQwen3AsrModel === 'function' ? describeQwen3AsrModel(normalizedModelId) : { shortLabel: normalizedModelId };
      addLog(`Qwen3-ASR ${meta.shortLabel} was removed from this device.`);
    }
  } catch (error) {
    qwenEngineOperationError = error?.message || 'Could not remove Qwen3-ASR model.';
    qwenEngineOperationErrorModelId = normalizedModelId;
  } finally {
    const savedErr = qwenEngineOperationError;
    const savedErrModel = qwenEngineOperationErrorModelId;
    qwenEngineOperation = null;
    qwenEngineOperationModelId = '';
    await refreshQwen3AsrEngineStatus({ allowWhileBusy: true });
    qwenEngineSettingsBusy = false;
    if (savedErr) {
      qwenEngineOperationError = savedErr;
      qwenEngineOperationErrorModelId = savedErrModel;
    }
    renderTranscriptionEngineSettings();
    if (typeof updateHomeAiAddonCTA === 'function') {
      updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
    }
  }
}

/** What Settings and the wizard show as running. The CUDA upgrade shows its own Parakeet step. */
function getParakeetSetupActivity() {
  const untracked = cudaMigrationUiState.busy ? null : getUntrackedParakeetSetup();
  return {
    operation: parakeetEngineOperation || untracked?.operation || null,
    progress: parakeetSetupProgress || untracked,
    cancelRequested: Boolean(parakeetSetupCancelRequested || untracked?.status === 'cancelling'),
  };
}

const ACTIVE_PARAKEET_UI_STATES = new Set([
  'checking-device', 'downloading', 'verifying', 'waiting-for-validation', 'validating',
]);

function buildParakeetIpcOptions(extra = {}) {
  const saved = transcriptionEnginePreferences?.parakeet;
  const adapterId = saved?.adapterId || parakeetEngineStatus?.adapterId || '';
  const device = saved?.device || parakeetEngineStatus?.device || '';
  return {
    engine: 'parakeet',
    ...(adapterId ? { adapterId } : {}),
    ...(device ? { device } : {}),
    ...extra,
  };
}

async function refreshTranscriptionEngineStatus(overrideOptions = null, { allowWhileBusy = false } = {}) {
  if (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode === null && typeof getCachedDistributionMode === 'function') {
    await getCachedDistributionMode();
  }
  if (parakeetEngineSettingsBusy && !allowWhileBusy) return parakeetEngineStatus;
  refreshTranscriptionEngineStatus._epoch = (refreshTranscriptionEngineStatus._epoch || 0) + 1;
  const epoch = refreshTranscriptionEngineStatus._epoch;
  const queryOptions = overrideOptions && typeof overrideOptions === 'object'
    ? { engine: 'parakeet', ...overrideOptions }
    : buildParakeetIpcOptions();
  parakeetEngineStatus = null;
  parakeetEngineOperationError = '';
  renderTranscriptionEngineSettings();
  if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
    refreshCurrentMeetingAudioOnlyUI();
  }
  let nextStatus;
  let nextError = '';
  try {
    if (typeof window.electronAPI.getTranscriptionEngineStatus !== 'function') {
      throw new Error('Parakeet status is unavailable in this version.');
    }
    nextStatus = await window.electronAPI.getTranscriptionEngineStatus(queryOptions);
  } catch (error) {
    nextStatus = { status: 'unknown' };
    nextError = error.message || 'Could not check Parakeet status.';
  }
  if (epoch !== refreshTranscriptionEngineStatus._epoch || (parakeetEngineSettingsBusy && !allowWhileBusy)) {
    return parakeetEngineStatus;
  }
  parakeetEngineStatus = nextStatus;
  if (nextStatus && nextStatus.device === 'cuda') {
    parakeetCudaMigrationStatus = nextStatus;
  }
  parakeetEngineOperationError = nextError;
  renderTranscriptionEngineSettings();
  if (typeof renderCudaMigrationCard === 'function') {
    renderCudaMigrationCard();
  }
  if (typeof updateHomeAiAddonCTA === 'function') {
    updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
  }
  if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
    refreshCurrentMeetingAudioOnlyUI();
  }
  return parakeetEngineStatus;
}

async function sendParakeetSetupCancellation() {
  if (!parakeetSetupOperationId || parakeetSetupCancelSent) return;
  parakeetSetupCancelSent = true;
  try {
    await window.electronAPI.cancelTranscriptionEngineSetup(
      buildSetupCancellationOptions(parakeetSetupOperationId),
    );
  } catch (error) {
    parakeetEngineOperationError = error.message || 'Could not cancel Parakeet setup.';
    renderTranscriptionEngineSettings();
  }
}

function handleParakeetSetupProgress(event) {
  if (!event) {
    return;
  }
  if (String(event.engine || '').trim().toLowerCase() === 'qwen3-asr') {
    if (typeof handleQwen3AsrSetupProgress === 'function') {
      handleQwen3AsrSetupProgress(event);
    }
    return;
  }
  const wasUntracked = Boolean(getUntrackedParakeetSetup());
  if (typeof handleDownloadsIndicatorParakeetProgress === 'function') {
    handleDownloadsIndicatorParakeetProgress(event);
  }
  const phase = String(event.phase || '').toLowerCase();
  const isTerminal = phase === 'completed' || phase === 'cancelled' || phase === 'error';
  if (!parakeetEngineSettingsBusy
      || !['install', 'repair', 'validate'].includes(parakeetEngineOperation)) {
    if (isTerminal && (wasUntracked || initSettingsTab.promise)) {
      void refreshTranscriptionEngineStatus();
    }
    return;
  }
  if (isTerminal) {
    return;
  }
  const operationId = String(event.operationId || '');
  if (parakeetSetupOperationId && operationId && operationId !== parakeetSetupOperationId) return;
  if (operationId) parakeetSetupOperationId = operationId;
  parakeetSetupProgress = {
    phase: event.phase,
    percent: event.percent,
    downloadedBytes: event.downloadedBytes,
    totalBytes: event.totalBytes,
    speedBytesPerSec: event.speedBytesPerSec,
    etaSeconds: event.etaSeconds,
  };
  if (parakeetSetupCancelRequested) void sendParakeetSetupCancellation();
  renderTranscriptionEngineSettings();
}

async function setupParakeetEngine(operation = 'install', { skipConfirm = false } = {}) {
  if (isParakeetActionBlocked()) return;
  if (!skipConfirm
      && operation !== 'repair'
      && typeof confirm === 'function'
      && typeof getParakeetDownloadConsentMessage === 'function') {
    const isStoreBuild = Boolean(
      typeof cachedDistributionMode !== 'undefined'
      && cachedDistributionMode
      && cachedDistributionMode.isStoreBuild,
    );
    const runtimeBundled = Boolean(
      isStoreBuild
      || (parakeetEngineStatus && (parakeetEngineStatus.bundledRuntime === true || parakeetEngineStatus.runtimeBundled === true)),
    );
    const consentMessage = getParakeetDownloadConsentMessage({
      status: parakeetEngineStatus,
      runtimeBundled,
      formatBytes,
    });
    if (!confirm(consentMessage)) {
      return;
    }
  }
  parakeetEngineSettingsBusy = true;
  parakeetEngineOperation = operation === 'repair' ? 'repair' : 'install';
  parakeetSetupProgress = null;
  parakeetSetupOperationId = null;
  parakeetSetupCancelRequested = false;
  parakeetSetupCancelSent = false;
  parakeetEngineOperationError = '';
  renderTranscriptionEngineSettings();
  updateHomeAiAddonCTA(aiAddonStatusSnapshot);
  if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
    refreshCurrentMeetingAudioOnlyUI();
  }
  let setupResult = null;
  try {
    setupResult = await window.electronAPI.setupTranscriptionEngine(buildParakeetIpcOptions({
      operation: parakeetEngineOperation,
    }));
    if (setupResult && setupResult.status) parakeetEngineStatus = setupResult;
    if (setupResult && setupResult.ok === false
        && setupResult.code !== 'PARAKEET_SETUP_CANCELLED'
        && setupResult.code !== 'AI_ADDON_SETUP_CANCELLED') {
      parakeetEngineOperationError = setupResult.message || 'Parakeet setup did not finish.';
    } else if (setupResult && setupResult.status === 'ready' && !parakeetSetupCancelRequested) {
      addLog('Parakeet v3 is ready. New recordings and imports will be transcribed on this device.');
    }
  } catch (error) {
    parakeetEngineOperationError = error.message || 'Parakeet setup failed.';
    if (typeof handleDownloadsIndicatorParakeetProgress === 'function') {
      handleDownloadsIndicatorParakeetProgress({
        operationId: parakeetSetupOperationId,
        operation: parakeetEngineOperation,
        phase: parakeetSetupCancelRequested ? 'cancelled' : 'error',
        message: parakeetEngineOperationError,
      });
    }
  } finally {
    parakeetEngineOperation = null;
    parakeetSetupProgress = null;
    parakeetSetupOperationId = null;
    parakeetSetupCancelRequested = false;
    parakeetSetupCancelSent = false;
    const operationError = parakeetEngineOperationError;
    await refreshTranscriptionEngineStatus(null, { allowWhileBusy: true });
    parakeetEngineSettingsBusy = false;
    if (operationError) {
      parakeetEngineOperationError = operationError;
    }
    renderTranscriptionEngineSettings();
    if (typeof updateHomeAiAddonCTA === 'function') {
      updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
    }
    if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
      refreshCurrentMeetingAudioOnlyUI();
    }
  }
}

async function cancelParakeetSetup() {
  if (!parakeetEngineSettingsBusy
      || !['install', 'repair', 'validate'].includes(parakeetEngineOperation)) {
    if (getUntrackedParakeetSetup()) await cancelDownloadFromIndicator('parakeet');
    return;
  }
  parakeetSetupCancelRequested = true;
  renderTranscriptionEngineSettings();
  await sendParakeetSetupCancellation();
}

async function validateParakeetEngine() {
  if (isParakeetActionBlocked()) return;
  parakeetEngineSettingsBusy = true;
  parakeetEngineOperation = 'validate';
  parakeetSetupProgress = null;
  parakeetSetupOperationId = null;
  parakeetSetupCancelRequested = false;
  parakeetSetupCancelSent = false;
  parakeetEngineOperationError = '';
  renderTranscriptionEngineSettings();
  try {
    const result = await window.electronAPI.validateTranscriptionEngine(buildParakeetIpcOptions());
    if (result && result.status) parakeetEngineStatus = result;
    if (result && result.ok === false
        && result.code !== 'AI_ADDON_SETUP_CANCELLED'
        && result.code !== 'PARAKEET_SETUP_CANCELLED') {
      parakeetEngineOperationError = result.message || 'Parakeet validation failed.';
    }
  } catch (error) {
    parakeetEngineOperationError = error.message || 'Parakeet validation failed.';
    if (typeof handleDownloadsIndicatorParakeetProgress === 'function') {
      handleDownloadsIndicatorParakeetProgress({
        operationId: parakeetSetupOperationId,
        operation: 'validate',
        phase: parakeetSetupCancelRequested ? 'cancelled' : 'error',
        message: parakeetEngineOperationError,
      });
    }
  } finally {
    parakeetEngineOperation = null;
    parakeetSetupProgress = null;
    parakeetSetupOperationId = null;
    parakeetSetupCancelRequested = false;
    parakeetSetupCancelSent = false;
    const operationError = parakeetEngineOperationError;
    await refreshTranscriptionEngineStatus(null, { allowWhileBusy: true });
    parakeetEngineSettingsBusy = false;
    if (operationError) {
      parakeetEngineOperationError = operationError;
    }
    renderTranscriptionEngineSettings();
    if (typeof updateHomeAiAddonCTA === 'function') {
      updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
    }
    if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
      refreshCurrentMeetingAudioOnlyUI();
    }
  }
}

async function removeParakeetEngine() {
  if (isParakeetActionBlocked()) return;
  const isStoreBuild = Boolean(
    parakeetEngineStatus?.bundledRuntime
    || (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild),
  );
  const isCpuParakeet = parakeetEngineStatus?.device === 'cpu';
  const keepNote = 'Your recordings and transcripts will be kept. New recordings can\'t be transcribed until you download the model again.';
  const confirmed = confirm(
    isStoreBuild
      ? `Remove the downloaded Parakeet model from this device? ${keepNote}`
      : (isCpuParakeet
        ? `Remove the Parakeet model and its CPU runtime files from this device? ${keepNote}`
        : `Remove Parakeet and its GPU runtime from this device? ${keepNote}`),
  );
  if (!confirmed) return;

  parakeetEngineSettingsBusy = true;
  parakeetEngineOperation = 'remove';
  parakeetEngineOperationError = '';
  renderTranscriptionEngineSettings();
  if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
    refreshCurrentMeetingAudioOnlyUI();
  }
  try {
    const result = await window.electronAPI.removeTranscriptionEngine(buildParakeetIpcOptions());
    if (result && result.status) parakeetEngineStatus = result;
    if (result && result.ok === false) {
      parakeetEngineOperationError = result.message || 'Parakeet could not be removed.';
    } else {
      if (typeof clearResolvedDownloadFailures === 'function') {
        clearResolvedDownloadFailures('parakeet');
      }
      addLog('Parakeet was removed. Download the model again in Settings > Transcription to transcribe new recordings.');
    }
  } catch (error) {
    parakeetEngineOperationError = error.message || 'Parakeet could not be removed.';
  } finally {
    parakeetEngineOperation = null;
    const operationError = parakeetEngineOperationError;
    await refreshTranscriptionEngineStatus(null, { allowWhileBusy: true });
    parakeetEngineSettingsBusy = false;
    if (operationError) {
      parakeetEngineOperationError = operationError;
    }
    renderTranscriptionEngineSettings();
    if (typeof updateHomeAiAddonCTA === 'function') {
      updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
    }
    if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
      refreshCurrentMeetingAudioOnlyUI();
    }
  }
}

function ensureParakeetSetupProgressListener() {
  if (parakeetSetupProgressListenerBound) return;
  if (typeof window.electronAPI?.onTranscriptionEngineSetupProgress !== 'function') return;
  parakeetSetupProgressListenerBound = true;
  registerCleanup(window.electronAPI.onTranscriptionEngineSetupProgress(handleParakeetSetupProgress));
}

function setupTranscriptionEngineSettings() {
  if (transcriptionEngineSettingsListenersBound) return;
  transcriptionEngineSettingsListenersBound = true;
  const parakeetTab = document.getElementById('settings-parakeet-tab');
  const qwenTab = document.getElementById('settings-qwen-tab');
  parakeetTab?.addEventListener('click', () => setSettingsTranscriptionTab('parakeet'));
  qwenTab?.addEventListener('click', () => setSettingsTranscriptionTab('qwen3-asr'));
  const handleSwitcherKeydown = (event) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      setSettingsTranscriptionTab(settingsTranscriptionActiveTab === 'qwen3-asr' ? 'parakeet' : 'qwen3-asr', { focus: true });
    } else if (event.key === 'Home') {
      event.preventDefault();
      setSettingsTranscriptionTab('parakeet', { focus: true });
    } else if (event.key === 'End') {
      event.preventDefault();
      setSettingsTranscriptionTab('qwen3-asr', { focus: true });
    }
  };
  parakeetTab?.addEventListener('keydown', handleSwitcherKeydown);
  qwenTab?.addEventListener('keydown', handleSwitcherKeydown);
  setSettingsTranscriptionTab(transcriptionEnginePreferences?.activeEngine === 'qwen3-asr' ? 'qwen3-asr' : 'parakeet');

  document.getElementById('parakeet-use-btn')?.addEventListener('click', () => {
    if (isParakeetActionBlocked()) return;
    persistTranscriptionEnginePreferences({ activeEngine: 'parakeet' });
    if (typeof updateHomeAiAddonCTA === 'function') {
      updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
    }
  });
  document.getElementById('qwen-model-list')?.addEventListener('click', (event) => {
    const btn = event.target?.closest?.('button[data-qwen-action]');
    if (!btn || btn.disabled) return;
    const action = btn.dataset.qwenAction;
    const modelId = btn.dataset.modelId || 'qwen3-asr-0.6b';
    if (action === 'download') {
      void setupQwen3AsrModel(modelId, { repair: false });
    } else if (action === 'repair') {
      void setupQwen3AsrModel(modelId, { repair: true });
    } else if (action === 'cancel') {
      void cancelQwen3AsrSetup();
    } else if (action === 'use') {
      persistTranscriptionEnginePreferences({
        activeEngine: 'qwen3-asr',
        qwen3Asr: { modelId },
      });
      if (typeof updateHomeAiAddonCTA === 'function') {
        updateHomeAiAddonCTA(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null);
      }
    } else if (action === 'remove') {
      void removeQwen3AsrModel(modelId);
    }
  });

  const vocabInput = document.getElementById('qwen-custom-vocabulary');
  vocabInput?.addEventListener('input', () => {
    const maxChars = typeof QWEN3_ASR_MAX_CONTEXT_CHARS === 'number' ? QWEN3_ASR_MAX_CONTEXT_CHARS : 1000;
    const clamped = typeof clampQwenContextTerms === 'function'
      ? clampQwenContextTerms(vocabInput.value)
      : String(vocabInput.value || '').slice(0, maxChars);
    if (vocabInput.value !== clamped) {
      vocabInput.value = clamped;
    }
    const vocabCount = document.getElementById('qwen-vocabulary-count');
    if (vocabCount) {
      vocabCount.textContent = `${Array.from(clamped).length} / ${maxChars}`;
    }
    persistTranscriptionEnginePreferences({
      qwen3Asr: { contextTerms: clamped },
    });
  });

  document.getElementById('parakeet-adapter-select')?.addEventListener('change', (event) => {
    const select = event.target;
    const adapterId = String(select?.value || '').trim();
    const selectedOption = select?.selectedOptions?.[0];
    const device = String(selectedOption?.dataset?.device || '').trim();
    if (!adapterId) return;
    persistTranscriptionEnginePreferences({ parakeet: { adapterId, device } });
    void refreshTranscriptionEngineStatus({ adapterId, ...(device ? { device } : {}) });
  });
  document.getElementById('parakeet-setup-btn')?.addEventListener('click', () => {
    void setupParakeetEngine('install');
  });
  document.getElementById('parakeet-repair-btn')?.addEventListener('click', () => {
    void setupParakeetEngine('repair');
  });
  document.getElementById('parakeet-cancel-btn')?.addEventListener('click', () => {
    void cancelParakeetSetup();
  });
  document.getElementById('parakeet-recheck-btn')?.addEventListener('click', () => {
    void refreshTranscriptionEngineStatus();
  });
  document.getElementById('parakeet-validate-btn')?.addEventListener('click', () => {
    void validateParakeetEngine();
  });
  document.getElementById('parakeet-remove-btn')?.addEventListener('click', () => {
    void removeParakeetEngine();
  });
  ensureParakeetSetupProgressListener();
}

// ============================================================================
// Settings Tab - GPU Acceleration
// ============================================================================

async function initSettingsTab() {
  if (initSettingsTab.promise) {
    return initSettingsTab.promise;
  }

  initSettingsTab.promise = initSettingsTabOnce().catch((error) => {
    initSettingsTab.promise = null;
    throw error;
  });

  return initSettingsTab.promise;
}

async function initSettingsTabOnce() {
  // Get system info
  try {
    const systemInfo = await window.electronAPI.getSystemInfo();
    document.getElementById('app-version').textContent = systemInfo.app;
    document.getElementById('electron-version').textContent = systemInfo.electron;
    document.getElementById('python-version').textContent = systemInfo.python;
  } catch (error) {
    console.error('Failed to get system info:', error);
  }

  // Check GPU status
  await checkGPUStatus();

  // Set up event listeners
  document.getElementById('uninstall-gpu-btn').addEventListener('click', uninstallGPUAcceleration);
  const recheckSystemCudaBtn = document.getElementById('recheck-system-cuda-btn');
  if (recheckSystemCudaBtn) {
    recheckSystemCudaBtn.addEventListener('click', recheckStoreSystemCuda);
  }

  setupTranscriptionEngineSettings();
  await Promise.all([
    refreshTranscriptionEngineStatus(),
    refreshQwen3AsrEngineStatus(),
  ]);

  setupAiAddonSettingsListeners();
  await refreshAiAddonSettings();

  setupCudaMigrationListeners();
  await refreshParakeetCudaMigrationStatus();
  renderCudaMigrationCard();

  if (typeof syncRecordingAndExportSettingsControls === 'function') {
    syncRecordingAndExportSettingsControls();
  }
  if (typeof refreshStorageUsage === 'function') {
    await refreshStorageUsage().catch(() => {});
  }

  if (typeof renderUpdateUi === 'function') {
    renderUpdateUi();
  }

  const openLegalNoticesBtn = document.getElementById('open-legal-notices-btn');
  if (openLegalNoticesBtn) {
    openLegalNoticesBtn.addEventListener('click', async () => {
      try {
        const result = await window.electronAPI.openLegalNotices();
        if (!result || !result.success) {
          addLog(`Could not open third-party notices: ${result?.error || 'unknown error'}`);
        }
      } catch (error) {
        addLog(`Could not open third-party notices: ${error.message}`);
      }
    });
  }
  bindAboutSupportEmailCopy();
}

function bindAboutSupportEmailCopy() {
  const copySupportEmailBtn = document.getElementById('copy-support-email-btn');
  if (!copySupportEmailBtn || copySupportEmailBtn.dataset.bound === 'true') {
    return;
  }
  copySupportEmailBtn.dataset.bound = 'true';
  let supportEmailCopyTimer = null;
  const setTransientLabel = (label) => {
    copySupportEmailBtn.textContent = label;
    if (supportEmailCopyTimer) {
      clearTimeout(supportEmailCopyTimer);
    }
    supportEmailCopyTimer = setTimeout(() => {
      copySupportEmailBtn.textContent = 'Copy';
      supportEmailCopyTimer = null;
    }, 1600);
  };
  copySupportEmailBtn.addEventListener('click', async () => {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        addLog('Could not copy support email: clipboard API unavailable');
        setTransientLabel('Copy failed');
        return;
      }
      await navigator.clipboard.writeText('support@avanevis.com');
      setTransientLabel('Copied');
    } catch (error) {
      addLog(`Could not copy support email: ${error.message}`);
      setTransientLabel('Copy failed');
    }
  });
}

let cachedDistributionMode = null;
let distributionModePromise = null;
let lastStoreSystemCudaStatus = null;
let lastGpuCheckInfo = null;
let lastCudaCheckInfo = null;
let isRecheckingSystemCuda = false;

function applySponsorsLinkVisibility(distributionMode) {
  const container = document.getElementById('app-footer-sponsors');
  if (!container) {
    return;
  }
  const helper = typeof sponsorsLinkHelpers !== 'undefined' && sponsorsLinkHelpers
    ? sponsorsLinkHelpers
    : (typeof window !== 'undefined' ? window.sponsorsLinkHelpers : null);
  const visible = Boolean(
    helper
    && typeof helper.shouldShowSponsorsLink === 'function'
    && helper.shouldShowSponsorsLink(distributionMode),
  );
  container.hidden = !visible;
}

async function getCachedDistributionMode() {
  if (cachedDistributionMode) {
    return cachedDistributionMode;
  }
  if (!window.electronAPI || typeof window.electronAPI.getDistributionMode !== 'function') {
    return { distributionMode: 'direct', isStoreBuild: false, allowsRuntimeCodeDownload: true, allowsSelfUpdate: true };
  }
  if (!distributionModePromise) {
    distributionModePromise = Promise.resolve(window.electronAPI.getDistributionMode())
      .then((mode) => {
        if (mode && typeof mode === 'object') {
          cachedDistributionMode = mode;
          return mode;
        }
        return { distributionMode: 'unknown', isStoreBuild: false, allowsRuntimeCodeDownload: false, allowsSelfUpdate: false };
      })
      .catch(() => ({ distributionMode: 'unknown', isStoreBuild: false, allowsRuntimeCodeDownload: false, allowsSelfUpdate: false }))
      .finally(() => {
        distributionModePromise = null;
      });
  }
  return distributionModePromise;
}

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
  const recheckBtn = document.getElementById('recheck-system-cuda-btn');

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
      if (linksEl) {
        if (typeof renderOfficialGuidanceLinks === 'function') {
          renderOfficialGuidanceLinks(linksEl, vm.guidance.links || []);
        } else {
          linksEl.replaceChildren();
          for (const link of vm.guidance.links || []) {
            if (!link || typeof link.url !== 'string' || !link.url.startsWith('https://')) {
              continue;
            }
            const anchor = document.createElement('a');
            anchor.className = 'store-gpu-link';
            anchor.href = link.url;
            anchor.target = '_blank';
            anchor.rel = 'noopener noreferrer';
            anchor.textContent = link.label;
            linksEl.appendChild(anchor);
          }
        }
      }
    } else {
      guidanceEl.hidden = true;
    }
  }

  if (recheckBtn) {
    recheckBtn.textContent = vm.recheckButtonLabel;
    recheckBtn.disabled = vm.recheckDisabled;
  }
}

async function recheckStoreSystemCuda() {
  if (isRecheckingSystemCuda || !window.electronAPI || typeof window.electronAPI.recheckSystemCuda !== 'function') {
    return;
  }
  isRecheckingSystemCuda = true;
  let recheckError = '';
  renderStoreGpuStatusPanel(lastStoreSystemCudaStatus, { isRechecking: true });
  try {
    const refreshed = await window.electronAPI.recheckSystemCuda();
    lastStoreSystemCudaStatus = refreshed;
    const cudaInfo = await window.electronAPI.checkCUDA().catch(() => null);
    const hasGpu = Boolean(refreshed && refreshed.driver && refreshed.driver.available);
    homePromptContext = {
      ...homePromptContext,
      hasNvidiaGpu: hasGpu,
      cudaInstalled: Boolean(cudaInfo && cudaInfo.installed),
    };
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
    renderStoreGpuStatusPanel(lastStoreSystemCudaStatus, { isRechecking: false, recheckError });
    if (typeof renderCudaMigrationCard === 'function') {
      renderCudaMigrationCard();
    }
  }
}

async function checkGPUStatus() {
  const statusBadge = document.getElementById('gpu-status-badge');
  const gpuDescription = document.getElementById('gpu-description');
  const gpuInfoEl = document.getElementById('gpu-info');
  const storeGpuPanel = document.getElementById('store-gpu-panel');
  const gpuLabel1 = document.getElementById('gpu-label-1');
  const gpuValue1 = document.getElementById('gpu-value-1');
  const gpuLabel2 = document.getElementById('gpu-label-2');
  const gpuValue2 = document.getElementById('gpu-value-2');
  const gpuLabel3 = document.getElementById('gpu-label-3');
  const gpuValue3 = document.getElementById('gpu-value-3');
  const gpuRow3 = document.getElementById('gpu-row-3');
  const gpuLabel4 = document.getElementById('gpu-label-4');
  const gpuValue4 = document.getElementById('gpu-value-4');
  const gpuRow4 = document.getElementById('gpu-row-4');
  const installBtn = document.getElementById('install-gpu-btn');
  const uninstallBtn = document.getElementById('uninstall-gpu-btn');
  const gpuActions = document.getElementById('gpu-actions');
  const ctaState = { platform: null, gpuInfo: null, cudaInfo: null, distributionMode: null };
  let checkFailed = false;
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

  try {
    // Get platform and distribution mode info
    const platform = await window.electronAPI.getPlatform();
    const distributionMode = await getCachedDistributionMode();
    ctaState.platform = platform;
    ctaState.distributionMode = distributionMode;

    if (shouldShowStoreGpuStatusPanel({ platform, distributionMode })) {
      const cudaInfo = await window.electronAPI.checkCUDA();
      ctaState.cudaInfo = cudaInfo;
      const systemCuda = (cudaInfo && cudaInfo.systemCuda)
        || (typeof window.electronAPI.recheckSystemCuda === 'function'
          ? await window.electronAPI.recheckSystemCuda()
          : null);
      lastStoreSystemCudaStatus = systemCuda;
      ctaState.gpuInfo = {
        hasGPU: Boolean(systemCuda && systemCuda.driver && systemCuda.driver.available),
        gpuName: (systemCuda && systemCuda.driver && systemCuda.driver.gpuName) || null,
      };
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
      const isAppleSilicon = arch === 'arm64';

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

    } else if (platform === 'win32') {
      // Direct Windows (Decision C1, H-8): system CUDA 13 detection runs in
      // direct builds too. Verified system CUDA 13 is reported when present;
      // otherwise Parakeet GPU and Summaries & Chat offer explicit in-app
      // downloads of their pinned CUDA 13 runtimes.
      const gpuInfo = await window.electronAPI.checkGPU();
      ctaState.gpuInfo = gpuInfo;
      const hasGpu = Boolean(gpuInfo && gpuInfo.hasGPU);
      const systemCuda = (gpuInfo && gpuInfo.systemCuda) || null;
      const directGuidance = typeof buildDirectGpuSettingsGuidance === 'function'
        ? buildDirectGpuSettingsGuidance({ platform, arch: homePromptContext.arch || 'x64', gpuInfo, systemCuda })
        : null;
      gpuDescription.textContent = (directGuidance && directGuidance.description)
        || 'Speaker Identification uses your NVIDIA driver directly. GPU transcription and Summaries & Chat download their own CUDA 13 files when you set them up.';
      const badgeLabel = (directGuidance && directGuidance.statusLabel) || (hasGpu ? 'Driver detected' : 'CPU only');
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
      gpuValue1.textContent = hasGpu ? (gpuInfo.gpuName || 'NVIDIA GPU') : 'No NVIDIA GPU detected';
      gpuValue1.className = hasGpu && !isDirectCpuOnly ? 'info-value success' : 'info-value warning';

      gpuLabel2.textContent = 'NVIDIA driver';
      if (!hasGpu) {
        gpuValue2.textContent = 'Not detected';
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
    } else if (platform === 'linux') {
      // Linux (H-7): Speaker ID uses the NVIDIA driver directly; Summaries & Chat
      // and Parakeet GPU have separate CUDA 13 requirements. A leftover managed
      // CUDA 12 tree from an earlier version can only be uninstalled here.
      const gpuInfo = await window.electronAPI.checkGPU();
      ctaState.gpuInfo = gpuInfo;
      const cudaInfo = await window.electronAPI.checkCUDA();
      ctaState.cudaInfo = cudaInfo;
      const hasGpu = Boolean(gpuInfo && gpuInfo.hasGPU);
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

      gpuDescription.textContent = hasGpu && !isPreTuring
        ? getLinuxCudaSettingsDescription()
        : ((directGuidance && directGuidance.description) || unsupportedCopy.description);

      gpuLabel1.textContent = 'GPU detected';
      gpuValue1.textContent = hasGpu ? (gpuInfo.gpuName || 'NVIDIA GPU') : 'No NVIDIA GPU detected';
      gpuValue1.className = hasGpu && !isPreTuring ? 'info-value success' : 'info-value warning';

      gpuLabel2.textContent = 'NVIDIA driver';
      gpuValue2.textContent = hasGpu ? (linuxDriverVersion || 'Detected') : 'Not detected';
      gpuValue2.className = hasGpu ? 'info-value' : 'info-value warning';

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
      statusBadge.classList.add(hasGpu && !isPreTuring ? 'enabled' : 'disabled');
      installBtn.style.display = 'none';
      installBtn.disabled = true;
      uninstallBtn.style.display = legacyRuntime ? 'block' : 'none';
      gpuActions.style.display = legacyRuntime ? 'flex' : 'none';
    } else {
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
  } catch (error) {
    checkFailed = true;
    console.error('Failed to check GPU status:', error);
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
  } finally {
    updateGPUCTA(ctaState);
    updateCudaRuntimeWarning(ctaState);
    let arch = homePromptContext.arch;
    try {
      arch = await window.electronAPI.getArch();
    } catch (_error) {
      arch = homePromptContext.arch;
    }
    homePromptContext = {
      platform: ctaState.platform,
      arch,
      hasNvidiaGpu: Boolean(ctaState.gpuInfo && ctaState.gpuInfo.hasGPU),
      cudaInstalled: Boolean(ctaState.cudaInfo && ctaState.cudaInfo.installed),
    };
    lastGpuCheckInfo = ctaState.gpuInfo || lastGpuCheckInfo;
    lastCudaCheckInfo = ctaState.cudaInfo || lastCudaCheckInfo;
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
}

// ============================================================================
// Settings Tab - Unified CUDA 12 -> CUDA 13 Migration Card (Windows & Linux)
// ============================================================================

async function refreshParakeetCudaMigrationStatus() {
  let platform = homePromptContext && homePromptContext.platform ? homePromptContext.platform : '';
  if (!platform && typeof window.electronAPI?.getPlatform === 'function') {
    try {
      platform = await window.electronAPI.getPlatform();
    } catch (_error) {
      platform = '';
    }
  }
  if (platform !== 'win32' && platform !== 'linux') {
    parakeetCudaMigrationStatus = null;
    return null;
  }
  if (parakeetEngineStatus && parakeetEngineStatus.device === 'cuda') {
    parakeetCudaMigrationStatus = parakeetEngineStatus;
    cudaMigrationUiState.parakeetChecked = true;
    return parakeetCudaMigrationStatus;
  }
  if (typeof window.electronAPI?.getTranscriptionEngineStatus !== 'function') {
    cudaMigrationUiState.parakeetChecked = true;
    return parakeetCudaMigrationStatus;
  }
  try {
    const status = await window.electronAPI.getTranscriptionEngineStatus({
      engine: 'parakeet',
      device: 'cuda',
      includeStorage: false,
    });
    if (status && typeof status === 'object') {
      parakeetCudaMigrationStatus = status;
    }
  } catch (_error) {
    // Passive read-only check; keep existing status on transient error.
  }
  cudaMigrationUiState.parakeetChecked = true;
  return parakeetCudaMigrationStatus;
}

function getCudaMigrationDetectionAndPlan() {
  if (typeof detectCudaMigrationState !== 'function' || typeof buildCudaMigrationPlan !== 'function') {
    return {
      detection: { visible: false, mode: 'none', canRunMigration: false },
      plan: { visible: false, mode: 'none', canRunMigration: false, steps: [], removals: [], downloads: [], blockedItems: [] },
    };
  }
  const platform = (homePromptContext && homePromptContext.platform) || '';
  const systemCuda = lastStoreSystemCudaStatus
    || (lastCudaCheckInfo && lastCudaCheckInfo.systemCuda)
    || (lastGpuCheckInfo && lastGpuCheckInfo.systemCuda)
    || null;
  const detection = detectCudaMigrationState({
    platform,
    distributionMode: cachedDistributionMode,
    cudaInfo: lastCudaCheckInfo,
    gpuInfo: lastGpuCheckInfo,
    systemCuda,
    aiStatus: aiAddonStatusSnapshot,
    parakeetCudaStatus: parakeetCudaMigrationStatus,
    parakeetEngineStatus,
    loadedModelState: typeof chatState !== 'undefined' ? chatState.modelState : null,
    // An unknown distribution mode could be a Store build, so it never offers the upgrade.
    installedStatusReady: Boolean(
      cachedDistributionMode && aiAddonStatusSnapshot && cudaMigrationUiState.parakeetChecked,
    ),
  });
  const plan = buildCudaMigrationPlan(detection, { formatBytes });
  return { detection, plan };
}

function formatCudaMigrationStepStatusLabel(step) {
  switch (step && step.status) {
    case 'running':
      return 'Running…';
    case 'completed':
      return 'Done';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
    case 'skipped':
      return 'Skipped';
    default:
      return 'Pending';
  }
}

function getCurrentCudaMigrationActivityBlocker() {
  const isSetupActive = (state) => Boolean(state && state.active && !state.terminal && !state.error);
  return getCudaMigrationActivityBlocker({
    recordingState,
    transcriptionBusy: transcriptionQueueState.busyCount > 0,
    summaryGenerating: Boolean(summaryGenerationMeetingId),
    chatAnswering: Boolean(chatState.sending),
    modelStatus: chatState.modelState?.status || '',
    setupActive: Boolean(parakeetEngineSettingsBusy)
      || isSetupActive(aiAddonDownloadState.summary)
      || isSetupActive(aiAddonDownloadState.diarization),
  });
}

/** The upgrade drives Parakeet setup itself, so other Parakeet actions wait until it has settled. */
function isParakeetActionBlocked() {
  return Boolean(parakeetEngineSettingsBusy || cudaMigrationUiState.busy || getUntrackedParakeetSetup());
}

/** Parakeet controls elsewhere follow the upgrade starting and ending. */
function syncParakeetControlsWithCudaMigration() {
  if (typeof renderTranscriptionEngineSettings === 'function') {
    renderTranscriptionEngineSettings();
  }
}

function getCudaMigrationActivityKey(blocker) {
  return `${blocker ? blocker.code : ''}|${chatState.modelState?.status || ''}`;
}

/** Re-render only when work elsewhere in the app starts or stops blocking the upgrade. */
function syncCudaMigrationActivity() {
  if (!cudaMigrationUiState.cardVisible || cudaMigrationUiState.busy) return;
  if (getCudaMigrationActivityKey(getCurrentCudaMigrationActivityBlocker()) !== cudaMigrationUiState.activityKey) {
    renderCudaMigrationCard();
  }
}

// Writing unchanged text would make live regions and screen readers repeat it.
function setCudaMigrationText(element, text) {
  if (element && element.textContent !== text) element.textContent = text;
}

function renderCudaMigrationList(listEl, items) {
  if (!listEl) return;
  const signature = JSON.stringify(items.map((item) => [item.label, item.sizeLabel || '']));
  if (listEl.dataset.signature === signature) return;
  listEl.dataset.signature = signature;
  listEl.replaceChildren();
  for (const item of items) {
    const li = document.createElement('li');
    const labelSpan = document.createElement('span');
    labelSpan.textContent = item.label;
    li.appendChild(labelSpan);
    if (item.sizeLabel) {
      const sizeSpan = document.createElement('span');
      sizeSpan.className = 'cuda-migration-list-size';
      sizeSpan.textContent = item.sizeLabel;
      li.appendChild(sizeSpan);
    }
    listEl.appendChild(li);
  }
}

function renderCudaMigrationStepsList(listEl, steps) {
  if (!listEl) return;
  const signature = JSON.stringify(steps.map((step) => [step.id, step.label]));
  if (listEl.dataset.signature !== signature) {
    listEl.dataset.signature = signature;
    listEl.replaceChildren();
    for (const step of steps) {
      const li = document.createElement('li');
      const labelSpan = document.createElement('span');
      labelSpan.className = 'cuda-migration-step-label';
      labelSpan.textContent = step.label;
      const statusSpan = document.createElement('span');
      statusSpan.className = 'cuda-migration-step-status';
      li.appendChild(labelSpan);
      li.appendChild(statusSpan);
      listEl.appendChild(li);
    }
  }
  steps.forEach((step, index) => {
    const li = listEl.children[index];
    const className = `cuda-migration-step is-${step.status || 'pending'}`;
    if (li.className !== className) li.className = className;
    setCudaMigrationText(li.children[1], formatCudaMigrationStepStatusLabel(step));
  });
}

function renderCudaMigrationCard() {
  const card = document.getElementById('cuda-migration-card');
  if (!card) return;
  const el = (name) => document.getElementById(`cuda-migration-${name}`);

  const { detection, plan } = getCudaMigrationDetectionAndPlan();
  const activityBlocker = getCurrentCudaMigrationActivityBlocker();
  const runner = cudaMigrationUiState.runnerState;
  const view = buildCudaMigrationCardView({
    detection,
    plan,
    busy: cudaMigrationUiState.busy,
    running: runner.running,
    cancelRequested: runner.cancelRequested,
    progress: cudaMigrationUiState.lastProgress,
    pendingSteps: cudaMigrationUiState.activePlan ? cudaMigrationUiState.activePlan.steps : [],
    outcome: cudaMigrationUiState.lastOutcome,
    activityBlocker,
    notice: cudaMigrationUiState.notice,
  });

  const shownSignature = view.preview ? view.preview.signature : '';
  const previousSignature = cudaMigrationUiState.shownPlanSignature;
  if (previousSignature && shownSignature && previousSignature !== shownSignature) {
    cudaMigrationUiState.shownPlanChangedAt = Date.now();
  }
  cudaMigrationUiState.shownPlanSignature = shownSignature;
  cudaMigrationUiState.activityKey = getCudaMigrationActivityKey(activityBlocker);
  cudaMigrationUiState.cardVisible = view.visible;

  const focused = document.activeElement;
  const focusWasInCard = Boolean(focused && card.contains(focused));

  card.hidden = !view.visible;
  card.className = `ai-addon-card cuda-migration-card${view.tone ? ` ${view.tone}` : ''}`;

  const badgeEl = el('badge');
  setCudaMigrationText(badgeEl, view.badgeText);
  badgeEl.className = view.badgeClass;
  setCudaMigrationText(el('summary'), view.summary);

  // Hidden text is emptied too: the start button's aria-describedby reads these even while hidden.
  const blockersEl = el('blockers');
  blockersEl.hidden = view.blockers.length === 0;
  blockersEl.className = `cuda-migration-blockers${view.blockersTone ? ` ${view.blockersTone}` : ''}`;
  renderCudaMigrationList(el('blockers-list'), view.blockers.map((item) => ({ label: `${item.label}: ${item.reason}` })));
  setCudaMigrationText(el('blockers-title'), view.blockersTitle);
  const blockersNoteEl = el('blockers-note');
  blockersNoteEl.hidden = !view.blockerNote;
  setCudaMigrationText(blockersNoteEl, view.blockerNote);

  const preview = view.preview;
  el('preview').hidden = !preview;
  if (preview) {
    const introEl = el('preview-intro');
    introEl.hidden = !preview.intro;
    setCudaMigrationText(introEl, preview.intro);
    el('remove-section').hidden = preview.removals.length === 0;
    renderCudaMigrationList(el('remove-list'), preview.removals);
    setCudaMigrationText(el('remove-total'), preview.removalTotal);
    el('download-section').hidden = preview.downloads.length === 0;
    renderCudaMigrationList(el('download-list'), preview.downloads);
    setCudaMigrationText(el('download-total'), preview.downloadTotal);
    renderCudaMigrationList(el('notes'), preview.notes.map((label) => ({ label })));
  }

  el('progress').hidden = !view.progress;
  if (view.progress) {
    el('progress-track').setAttribute('aria-valuenow', String(view.progress.percent));
    el('progress-bar').style.width = `${view.progress.percent}%`;
    setCudaMigrationText(el('progress-text'), view.progress.text);
    renderCudaMigrationStepsList(el('steps'), view.progress.steps);
  }

  const feedbackEl = el('feedback');
  feedbackEl.hidden = !view.feedback;
  feedbackEl.className = `cuda-migration-feedback${view.feedback && view.feedback.tone ? ` ${view.feedback.tone}` : ''}`;
  setCudaMigrationText(feedbackEl, view.feedback ? view.feedback.text : '');

  const waitEl = el('wait');
  waitEl.hidden = !view.waitMessage;
  setCudaMigrationText(waitEl, view.waitMessage);

  const startBtn = el('start-btn');
  startBtn.hidden = !view.start;
  startBtn.disabled = Boolean(view.start && view.start.disabled);
  if (view.start) setCudaMigrationText(startBtn, view.start.label);
  const cancelBtn = el('cancel-btn');
  cancelBtn.hidden = !view.cancel;
  if (view.cancel) {
    // aria-disabled keeps keyboard focus on the button while the current step finishes.
    cancelBtn.setAttribute('aria-disabled', String(view.cancel.requested));
    setCudaMigrationText(cancelBtn, view.cancel.label);
  }
  const gpuLinkBtn = el('gpu-link-btn');
  gpuLinkBtn.hidden = !view.showGpuLink;
  const dismissBtn = el('dismiss-btn');
  dismissBtn.hidden = !view.showDismiss;
  el('actions').hidden = [startBtn, cancelBtn, gpuLinkBtn, dismissBtn].every((button) => button.hidden);

  setCudaMigrationText(el('live'), view.announcement);

  // The title is the fallback rather than the next button, so a held Enter key cannot press it.
  if (focusWasInCard && (card.hidden || focused.hidden || focused.disabled)) {
    const target = card.hidden ? document.getElementById('diarization-addon-card') : el('title');
    if (target) target.focus({ preventScroll: true });
  }
}

function requestCudaMigrationCancel() {
  if (!cudaMigrationUiState.runnerState.running || cudaMigrationUiState.runnerState.cancelRequested) {
    return;
  }
  cudaMigrationUiState.runnerState.cancelRequested = true;
  if (window.avanevisDownloadsIndicator && typeof buildCudaMigrationDownloadsEntry === 'function') {
    window.avanevisDownloadsIndicator.upsertEntry(
      buildCudaMigrationDownloadsEntry({
        ...(cudaMigrationUiState.lastProgress || {}),
        status: 'running',
        cancelRequested: true,
      }),
    );
  }
  renderCudaMigrationCard();
}

async function startCudaMigration() {
  if (cudaMigrationUiState.busy || cudaMigrationUiState.runnerState.running) {
    return;
  }

  // Read everything again at click time and run only the plan that is on screen.
  const shownSignature = cudaMigrationUiState.shownPlanSignature;
  const { detection, plan } = getCudaMigrationDetectionAndPlan();
  if (detection.mode !== 'direct' || !plan.canRunMigration || getCurrentCudaMigrationActivityBlocker()) {
    renderCudaMigrationCard();
    return;
  }
  const planChanged = shownSignature !== getCudaMigrationPlanSignature(plan);
  const justChanged = Date.now() - cudaMigrationUiState.shownPlanChangedAt < CUDA_MIGRATION_REVIEW_MS;
  if (planChanged || justChanged) {
    cudaMigrationUiState.notice = 'The list changed, so nothing was started. Review it, then select Upgrade again.';
    renderCudaMigrationCard();
    return;
  }

  cudaMigrationUiState.busy = true;
  cudaMigrationUiState.notice = '';
  cudaMigrationUiState.lastOutcome = null;
  cudaMigrationUiState.activePlan = plan;
  cudaMigrationUiState.lastProgress = null;
  cudaMigrationUiState.ranParakeetStep = false;
  cudaMigrationUiState.ranSummaryStep = false;
  syncParakeetControlsWithCudaMigration();

  const syncDownloadsIndicator = (snapshot) => {
    if (!window.avanevisDownloadsIndicator || typeof buildCudaMigrationDownloadsEntry !== 'function') {
      return;
    }
    if (snapshot.status === 'completed' || snapshot.status === 'cancelled') {
      window.avanevisDownloadsIndicator.removeEntry(CUDA_MIGRATION_DOWNLOAD_ID);
      return;
    }
    window.avanevisDownloadsIndicator.upsertEntry(
      buildCudaMigrationDownloadsEntry(snapshot),
      snapshot.status === 'failed' ? {} : { onCancel: requestCudaMigrationCancel },
    );
  };

  let result = null;
  try {
    result = await runCudaMigrationPlan(
      plan,
      {
        unloadModel: async () => {
          if (typeof window.electronAPI?.unloadHistoryQaModel !== 'function') {
            return { ok: true };
          }
          const unloadResult = await window.electronAPI.unloadHistoryQaModel();
          if (unloadResult && unloadResult.busy && unloadResult.unloaded === false) {
            return { ok: false, code: 'AI_MODEL_BUSY', message: 'A local model is still in use. Wait for it to finish, then retry.' };
          }
          if (!unloadResult || unloadResult.unloaded !== true) {
            return { ok: false, message: 'The local model could not be unloaded.' };
          }
          return { ok: true };
        },
        removeLegacyCudaRuntime: async () => {
          const uninstallResult = await window.electronAPI.uninstallGPU();
          if (!uninstallResult || uninstallResult.success !== true) {
            return { ok: false, message: (uninstallResult && uninstallResult.message) || 'The shared CUDA 12 runtime could not be removed.' };
          }
          return { ok: true };
        },
        repairParakeetCuda: async (step) => {
          cudaMigrationUiState.ranParakeetStep = true;
          const repairResult = await window.electronAPI.setupTranscriptionEngine({
            engine: 'parakeet',
            adapterId: step.adapterId,
            device: 'cuda',
            operation: 'repair',
          });
          if (repairResult && repairResult.ok === false) {
            return repairResult;
          }
          if (!repairResult || repairResult.status !== 'ready' || repairResult.runtimeOutdated === true) {
            return { ok: false, message: (repairResult && repairResult.message) || 'Parakeet did not finish setting up.' };
          }
          return { ok: true };
        },
        repairSummaryModel: async (step) => {
          cudaMigrationUiState.ranSummaryStep = true;
          if (typeof beginDownloadsIndicatorAttempt === 'function') {
            beginDownloadsIndicatorAttempt('summary', step.modelId);
          }
          const repairResult = await window.electronAPI.setupSummaryModel({
            modelId: step.modelId,
            runtimeOnlyRepair: true,
            unloadLoadedModel: true,
          });
          return resolveAiAddonSetupOutcome(repairResult, { feature: 'summary', modelId: step.modelId });
        },
      },
      {
        state: cudaMigrationUiState.runnerState,
        onProgress: (snapshot) => {
          cudaMigrationUiState.lastProgress = snapshot;
          syncDownloadsIndicator(snapshot);
          renderCudaMigrationCard();
        },
      },
    );
    cudaMigrationUiState.lastOutcome = result;
  } finally {
    // A failed upgrade stays pinned as one entry until dismissed, retried or resolved. Its message names
    // the failed step, so the sub-step entries this run started are always removed.
    if (window.avanevisDownloadsIndicator && result?.status !== 'failed') {
      window.avanevisDownloadsIndicator.removeEntry(CUDA_MIGRATION_DOWNLOAD_ID);
    }
    if (typeof clearDownloadsIndicatorEntry === 'function') {
      if (cudaMigrationUiState.ranParakeetStep) {
        clearDownloadsIndicatorEntry('parakeet');
      }
      if (cudaMigrationUiState.ranSummaryStep) {
        clearDownloadsIndicatorEntry('summary');
      }
    }
    cudaMigrationUiState.activePlan = null;
    cudaMigrationUiState.ranParakeetStep = false;
    cudaMigrationUiState.ranSummaryStep = false;

    // Refresh all Settings surfaces so standalone Repair/Uninstall stay accurate and usable.
    if (typeof checkGPUStatus === 'function') {
      await checkGPUStatus().catch(() => {});
    }
    if (typeof refreshTranscriptionEngineStatus === 'function') {
      await refreshTranscriptionEngineStatus().catch(() => {});
    }
    await refreshParakeetCudaMigrationStatus().catch(() => {});
    if (typeof refreshAiAddonSettings === 'function') {
      await refreshAiAddonSettings().catch(() => {});
    }
    if (typeof refreshChatEligibility === 'function') {
      await refreshChatEligibility().catch(() => {});
    }
    cudaMigrationUiState.busy = false;
    syncParakeetControlsWithCudaMigration();
    renderCudaMigrationCard();
  }
}

function setupCudaMigrationListeners() {
  if (cudaMigrationListenersBound) return;
  cudaMigrationListenersBound = true;

  const startBtn = document.getElementById('cuda-migration-start-btn');
  const cancelBtn = document.getElementById('cuda-migration-cancel-btn');
  const gpuLinkBtn = document.getElementById('cuda-migration-gpu-link-btn');
  const dismissBtn = document.getElementById('cuda-migration-dismiss-btn');

  if (startBtn) {
    startBtn.addEventListener('click', () => {
      void startCudaMigration();
    });
  }

  if (cancelBtn) {
    cancelBtn.addEventListener('click', (event) => {
      // The second click of a double-click on Start can land here once the layout changes.
      if (event.detail > 1) return;
      requestCudaMigrationCancel();
    });
  }

  if (gpuLinkBtn) {
    gpuLinkBtn.addEventListener('click', () => {
      const gpuSection = document.getElementById('gpu-settings');
      if (gpuSection && typeof gpuSection.scrollIntoView === 'function') {
        gpuSection.scrollIntoView({ block: 'start', behavior: getPreferredScrollBehavior() });
      }
    });
  }

  if (dismissBtn) {
    dismissBtn.addEventListener('click', () => {
      cudaMigrationUiState.lastOutcome = null;
      renderCudaMigrationCard();
    });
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
// Phase 3: Non-Intrusive In-App Auto-Updater UX
// ============================================================================

let updateUiState = null;
let updateStateSeq = -1;
let updatePopoverOpen = false;
let dismissedUpdateVersion = null;
let updateAiConfirmPending = false;
let lastRenderedReleaseNotesKey = null;
let lastAnnouncedUpdateStatus = null;
let updateManualCopyTimer = null;
let updateUiWired = false;

function isRecordingActiveForUpdate() {
  return recordingState !== 'idle' && recordingState !== 'transcribing';
}

function initUpdateUi() {
  if (!updateUiWired) {
    updateUiWired = true;

    const railBtn = document.getElementById('rail-update-btn');
    const popoverCloseBtn = document.getElementById('update-popover-close');
    const popoverPrimaryBtn = document.getElementById('update-popover-primary-btn');
    const popoverSecondaryBtn = document.getElementById('update-popover-secondary-btn');
    const popoverTertiaryBtn = document.getElementById('update-popover-tertiary-btn');
    const aiConfirmRestartBtn = document.getElementById('update-ai-confirm-restart');
    const aiConfirmWaitBtn = document.getElementById('update-ai-confirm-wait');
    const manualCopyBtn = document.getElementById('update-popover-manual-copy');
    const settingsPrimaryBtn = document.getElementById('update-settings-primary-btn');
    const settingsGithubBtn = document.getElementById('update-settings-github-btn');
    const autoDownloadToggle = document.getElementById('auto-download-updates-toggle');

    if (railBtn) {
      railBtn.addEventListener('click', () => {
        if (updatePopoverOpen) {
          closeUpdatePopover({ returnFocus: false });
        } else {
          openUpdatePopover({ focus: true });
        }
      });
    }

    if (popoverCloseBtn) {
      popoverCloseBtn.addEventListener('click', () => {
        closeUpdatePopover({ returnFocus: true });
      });
    }

    if (popoverPrimaryBtn) {
      popoverPrimaryBtn.addEventListener('click', () => {
        void handleUpdateAction(popoverPrimaryBtn.dataset.action || '');
      });
    }

    if (popoverSecondaryBtn) {
      popoverSecondaryBtn.addEventListener('click', () => {
        void handleUpdateAction(popoverSecondaryBtn.dataset.action || '');
      });
    }

    if (popoverTertiaryBtn) {
      popoverTertiaryBtn.addEventListener('click', () => {
        void handleUpdateAction(popoverTertiaryBtn.dataset.action || '');
      });
    }

    if (aiConfirmRestartBtn) {
      aiConfirmRestartBtn.addEventListener('click', () => {
        void handleInstallUpdateNow({ confirmAiInterrupt: true });
      });
    }

    if (aiConfirmWaitBtn) {
      aiConfirmWaitBtn.addEventListener('click', () => {
        updateAiConfirmPending = false;
        renderUpdateUi();
        const primaryBtn = document.getElementById('update-popover-primary-btn');
        const titleEl = document.getElementById('update-popover-title');
        if (primaryBtn && !primaryBtn.hidden && !primaryBtn.disabled && typeof primaryBtn.focus === 'function') {
          primaryBtn.focus();
        } else if (titleEl && typeof titleEl.focus === 'function') {
          titleEl.focus();
        }
      });
    }

    if (manualCopyBtn) {
      manualCopyBtn.addEventListener('click', () => {
        void handleCopyManualInstallCommand();
      });
    }

    if (settingsPrimaryBtn) {
      settingsPrimaryBtn.addEventListener('click', () => {
        void handleUpdateAction(settingsPrimaryBtn.dataset.action || '');
      });
    }

    if (settingsGithubBtn) {
      settingsGithubBtn.addEventListener('click', () => {
        void handleUpdateAction('github');
      });
    }

    if (autoDownloadToggle) {
      autoDownloadToggle.addEventListener('change', (event) => {
        void handleAutoDownloadToggleChange(event);
      });
    }

    const handleGlobalKeydown = (event) => {
      if (event.key === 'Escape' && updatePopoverOpen) {
        event.preventDefault();
        closeUpdatePopover({ returnFocus: true });
      }
    };
    document.addEventListener('keydown', handleGlobalKeydown);
    registerCleanup(() => document.removeEventListener('keydown', handleGlobalKeydown));

    const handleGlobalPointerDown = (event) => {
      if (!updatePopoverOpen) {
        return;
      }
      const popover = document.getElementById('update-popover');
      const railButton = document.getElementById('rail-update-btn');
      if (popover && popover.contains(event.target)) {
        return;
      }
      if (railButton && railButton.contains(event.target)) {
        return;
      }
      closeUpdatePopover({ returnFocus: false });
    };
    document.addEventListener('mousedown', handleGlobalPointerDown);
    registerCleanup(() => document.removeEventListener('mousedown', handleGlobalPointerDown));
    registerCleanup(() => {
      if (updateManualCopyTimer) {
        clearTimeout(updateManualCopyTimer);
        updateManualCopyTimer = null;
      }
    });
  }

  if (typeof window.electronAPI?.onUpdateStateChanged === 'function') {
    registerCleanup(window.electronAPI.onUpdateStateChanged((nextState) => {
      applyIncomingUpdateState(nextState, { isHydration: false });
    }));
  }

  if (typeof window.electronAPI?.getUpdateState === 'function') {
    window.electronAPI.getUpdateState()
      .then((initialState) => {
        applyIncomingUpdateState(initialState, { isHydration: true });
      })
      .catch((error) => {
        console.warn('Could not hydrate update state:', error);
      });
  }

  renderUpdateUi();
}

function applyIncomingUpdateState(nextState, { isHydration = false } = {}) {
  if (!shouldAcceptUpdateState(updateStateSeq, nextState)) {
    return;
  }

  const prevState = updateUiState;
  updateStateSeq = Number(nextState.seq);
  updateUiState = nextState;

  if (nextState.status !== 'ready-to-install') {
    updateAiConfirmPending = false;
  }

  if (!isHydration && nextState.status === 'ready-to-install') {
    dismissedUpdateVersion = null;
  }

  if (
    !isHydration
    && shouldAutoSurfaceUpdatePopover(prevState, nextState, {
      isRecordingActive: isRecordingActiveForUpdate(),
      dismissedVersion: dismissedUpdateVersion,
    })
  ) {
    openUpdatePopover({ focus: false });
  }

  renderUpdateUi();
}

function openUpdatePopover({ focus = true } = {}) {
  const popover = document.getElementById('update-popover');
  const railBtn = document.getElementById('rail-update-btn');
  if (!popover) {
    return;
  }
  updatePopoverOpen = true;
  popover.hidden = false;
  if (railBtn) {
    railBtn.setAttribute('aria-expanded', 'true');
  }
  renderUpdateUi();
  if (focus) {
    const titleEl = document.getElementById('update-popover-title');
    if (titleEl && typeof titleEl.focus === 'function') {
      titleEl.focus();
    }
  }
}

function focusFallbackAfterUpdateSurfaceClose() {
  const settingsTab = document.getElementById('settings-tab');
  const settingsPrimaryBtn = document.getElementById('update-settings-primary-btn');
  if (
    settingsTab
    && settingsTab.classList.contains('active')
    && settingsPrimaryBtn
    && !settingsPrimaryBtn.disabled
    && typeof settingsPrimaryBtn.focus === 'function'
  ) {
    settingsPrimaryBtn.focus();
    return;
  }
  const settingsRailBtn = document.querySelector('.rail-btn[data-tab="settings"]');
  if (settingsRailBtn && typeof settingsRailBtn.focus === 'function') {
    settingsRailBtn.focus();
  }
}

function closeUpdatePopover({ returnFocus = false, markDismissed = false } = {}) {
  const popover = document.getElementById('update-popover');
  const railBtn = document.getElementById('rail-update-btn');
  updatePopoverOpen = false;
  if (popover) {
    popover.hidden = true;
  }
  if (railBtn) {
    railBtn.setAttribute('aria-expanded', 'false');
  }
  if (markDismissed && updateUiState && updateUiState.availableVersion) {
    dismissedUpdateVersion = String(updateUiState.availableVersion);
  }
  renderUpdateUi();
  if (returnFocus) {
    if (railBtn && !railBtn.hidden && typeof railBtn.focus === 'function') {
      railBtn.focus();
    } else {
      focusFallbackAfterUpdateSurfaceClose();
    }
  }
}

function applyUpdateButtonVariant(button, variant) {
  if (!button) {
    return;
  }
  button.classList.remove('btn-primary', 'btn-secondary', 'btn-update-ready');
  if (variant === 'ready') {
    button.classList.add('btn-update-ready');
  } else if (variant === 'secondary') {
    button.classList.add('btn-secondary');
  } else {
    button.classList.add('btn-primary');
  }
}

function renderUpdateUi() {
  const vm = buildUpdateViewModel(updateUiState || {}, {
    isRecordingActive: isRecordingActiveForUpdate(),
    dismissedVersion: dismissedUpdateVersion,
    aiConfirmPending: updateAiConfirmPending,
  });

  // Surface 1: Left-rail indicator
  const railBtn = document.getElementById('rail-update-btn');
  if (railBtn) {
    const shouldShowRailBtn = Boolean(vm.rail.visible || updatePopoverOpen);
    if (
      !shouldShowRailBtn
      && !railBtn.hidden
      && (document.activeElement === railBtn || (typeof railBtn.contains === 'function' && railBtn.contains(document.activeElement)))
    ) {
      focusFallbackAfterUpdateSurfaceClose();
    }
    railBtn.hidden = !shouldShowRailBtn;
    railBtn.dataset.tone = vm.rail.tone;
    railBtn.setAttribute('aria-label', vm.rail.ariaLabel);
    railBtn.setAttribute('aria-expanded', updatePopoverOpen ? 'true' : 'false');

    const tooltip = document.getElementById('rail-update-tooltip');
    if (tooltip) {
      tooltip.textContent = vm.rail.tooltip;
    }

    const dot = document.getElementById('rail-update-dot');
    if (dot) {
      dot.hidden = !vm.rail.showDot;
    }

    const ring = document.getElementById('rail-update-ring');
    const ringFill = document.getElementById('rail-update-ring-fill');
    if (ring) {
      ring.toggleAttribute('hidden', !vm.rail.showRing);
    }
    if (ringFill) {
      ringFill.setAttribute('stroke-dasharray', String(vm.progress.ringDashArray));
      ringFill.setAttribute('stroke-dashoffset', String(vm.progress.ringDashOffset));
    }

    const iconArrow = document.getElementById('rail-update-icon-arrow');
    const iconReady = document.getElementById('rail-update-icon-ready');
    const iconSpinner = document.getElementById('rail-update-icon-spinner');
    const iconAlert = document.getElementById('rail-update-icon-alert');
    if (iconArrow) iconArrow.toggleAttribute('hidden', vm.rail.iconKind !== 'arrow-up');
    if (iconReady) iconReady.toggleAttribute('hidden', vm.rail.iconKind !== 'check-restart');
    if (iconSpinner) iconSpinner.toggleAttribute('hidden', vm.rail.iconKind !== 'spinner');
    if (iconAlert) iconAlert.toggleAttribute('hidden', vm.rail.iconKind !== 'alert');
  }

  // Surface 2: Anchored popover
  const popover = document.getElementById('update-popover');
  const chip = document.getElementById('update-status-chip');
  const chipLabel = document.getElementById('update-status-chip-label');
  const titleDot = document.getElementById('update-popover-title-dot');
  const titleEl = document.getElementById('update-popover-title');
  const subtitleEl = document.getElementById('update-popover-subtitle');
  const versionBadge = document.getElementById('update-popover-version');
  const notesEl = document.getElementById('update-popover-notes');
  const progressBlock = document.getElementById('update-popover-progress');
  const progressTrack = document.getElementById('update-popover-progress-track');
  const progressFill = document.getElementById('update-popover-progress-fill');
  const progressPercent = document.getElementById('update-popover-progress-percent');
  const progressBytes = document.getElementById('update-popover-progress-bytes');
  const progressSpeed = document.getElementById('update-popover-progress-speed');
  const busyNotice = document.getElementById('update-popover-busy-notice');
  const aiConfirm = document.getElementById('update-popover-ai-confirm');
  const manualBlock = document.getElementById('update-popover-manual');
  const manualGuidance = document.getElementById('update-popover-manual-guidance');
  const manualCmd = document.getElementById('update-popover-manual-cmd');
  const errorBlock = document.getElementById('update-popover-error');
  const errorText = document.getElementById('update-popover-error-text');
  const primaryBtn = document.getElementById('update-popover-primary-btn');
  const secondaryBtn = document.getElementById('update-popover-secondary-btn');
  const tertiaryBtn = document.getElementById('update-popover-tertiary-btn');
  const liveRegion = document.getElementById('update-popover-live');

  if (popover) {
    popover.dataset.compact = vm.popover.compact ? 'true' : 'false';
  }
  if (chip) {
    chip.dataset.tone = vm.popover.tone;
    chip.hidden = !vm.popover.chipLabel;
  }
  if (chipLabel) chipLabel.textContent = vm.popover.chipLabel;
  if (titleDot) {
    titleDot.dataset.tone = vm.popover.tone;
    titleDot.hidden = !vm.popover.showTitleDot;
  }
  if (titleEl) titleEl.textContent = vm.popover.title;
  if (subtitleEl) {
    subtitleEl.textContent = vm.popover.subtitle || '';
    subtitleEl.hidden = !vm.popover.subtitle;
  }
  if (versionBadge) {
    versionBadge.textContent = vm.popover.versionDelta;
    versionBadge.hidden = !vm.popover.versionDelta;
  }

  if (notesEl) {
    const rawNotes = updateUiState && updateUiState.releaseNotes ? String(updateUiState.releaseNotes) : '';
    const notesKey = `${vm.availableVersion || ''}:${rawNotes}`;
    if (vm.popover.hasReleaseNotes) {
      if (notesKey !== lastRenderedReleaseNotesKey) {
        renderSafeReleaseNotes(notesEl, rawNotes, {
          markdownRenderHelpers: window.markdownRenderHelpers,
        });
        lastRenderedReleaseNotesKey = notesKey;
      }
      notesEl.hidden = false;
    } else {
      notesEl.hidden = true;
    }
  }

  if (progressBlock) {
    progressBlock.hidden = !vm.popover.showProgress;
  }
  if (progressTrack) {
    progressTrack.setAttribute('aria-valuenow', String(Math.round(vm.progress.percent)));
  }
  if (progressFill) {
    progressFill.style.width = `${vm.progress.percent}%`;
  }
  if (progressPercent) progressPercent.textContent = vm.progress.percentText;
  if (progressBytes) progressBytes.textContent = vm.progress.transferredText;
  if (progressSpeed) progressSpeed.textContent = vm.progress.speedText;

  if (busyNotice) {
    busyNotice.hidden = !vm.popover.showRecordingNotice;
  }
  if (aiConfirm) {
    aiConfirm.hidden = !vm.popover.showAiConfirm;
  }
  if (manualBlock) {
    manualBlock.hidden = !vm.popover.showManualPackage;
    if (manualGuidance) manualGuidance.textContent = vm.popover.manualGuidance;
    if (manualCmd) manualCmd.textContent = vm.popover.manualInstallCommand;
  }
  if (errorBlock) {
    errorBlock.hidden = !vm.popover.showError;
    if (errorText) errorText.textContent = vm.popover.errorMessage;
  }

  if (primaryBtn) {
    primaryBtn.hidden = !vm.popover.primaryAction.visible;
    primaryBtn.textContent = vm.popover.primaryAction.label;
    primaryBtn.disabled = Boolean(vm.popover.primaryAction.disabled);
    primaryBtn.dataset.action = vm.popover.primaryAction.action || '';
    applyUpdateButtonVariant(primaryBtn, vm.popover.primaryAction.variant);
  }
  if (secondaryBtn) {
    secondaryBtn.hidden = !vm.popover.secondaryAction.visible;
    secondaryBtn.textContent = vm.popover.secondaryAction.label;
    secondaryBtn.disabled = Boolean(vm.popover.secondaryAction.disabled);
    secondaryBtn.dataset.action = vm.popover.secondaryAction.action || '';
  }
  if (tertiaryBtn) {
    tertiaryBtn.hidden = !vm.popover.tertiaryAction.visible;
    tertiaryBtn.textContent = vm.popover.tertiaryAction.label;
    tertiaryBtn.dataset.action = vm.popover.tertiaryAction.action || '';
  }

  if (liveRegion && vm.status !== lastAnnouncedUpdateStatus) {
    lastAnnouncedUpdateStatus = vm.status;
    if (vm.status !== 'idle' && vm.status !== 'downloading') {
      liveRegion.textContent = vm.popover.versionDelta
        ? `${vm.popover.title} (${vm.popover.versionDelta})`
        : vm.popover.title;
    }
  }

  // Surface 3: Settings -> Updates card
  const settingsBadge = document.getElementById('update-settings-badge');
  const settingsDescription = document.getElementById('update-settings-description');
  const settingsVersion = document.getElementById('update-settings-version');
  const settingsMode = document.getElementById('update-settings-mode');
  const settingsLastCheckedRow = document.getElementById('update-settings-last-checked-row');
  const settingsLastChecked = document.getElementById('update-settings-last-checked');
  const settingsProgress = document.getElementById('update-settings-progress');
  const settingsProgressTrack = document.getElementById('update-settings-progress-track');
  const settingsProgressFill = document.getElementById('update-settings-progress-fill');
  const settingsProgressPercent = document.getElementById('update-settings-progress-percent');
  const settingsProgressBytes = document.getElementById('update-settings-progress-bytes');
  const settingsProgressSpeed = document.getElementById('update-settings-progress-speed');
  const settingsBusyNotice = document.getElementById('update-settings-busy-notice');
  const settingsError = document.getElementById('update-settings-error');
  const settingsActions = document.getElementById('update-settings-actions');
  const settingsPrimaryBtn = document.getElementById('update-settings-primary-btn');
  const settingsGithubBtn = document.getElementById('update-settings-github-btn');
  const settingsAutoDownloadRow = document.getElementById('update-settings-auto-download-row');
  const autoDownloadToggle = document.getElementById('auto-download-updates-toggle');
  const autoDownloadHint = document.getElementById('auto-download-updates-hint');

  if (vm.settings.isStoreManaged && updatePopoverOpen) {
    closeUpdatePopover({ restoreFocus: false });
  }
  if (settingsBadge) {
    settingsBadge.textContent = vm.settings.badgeText;
    settingsBadge.className = `setting-badge ${vm.settings.badgeTone}`;
  }
  if (settingsDescription && vm.settings.descriptionText) {
    settingsDescription.textContent = vm.settings.descriptionText;
  }
  if (settingsVersion) {
    settingsVersion.textContent = vm.settings.versionText;
  }
  if (settingsMode) {
    settingsMode.textContent = vm.settings.modeText;
  }
  if (settingsLastCheckedRow) {
    settingsLastCheckedRow.hidden = vm.settings.showLastChecked === false;
  }
  if (settingsLastChecked) {
    settingsLastChecked.textContent = vm.settings.lastCheckedText;
  }
  if (settingsProgress) {
    settingsProgress.hidden = !vm.settings.showProgress;
  }
  if (settingsProgressTrack) {
    settingsProgressTrack.setAttribute('aria-valuenow', String(Math.round(vm.progress.percent)));
  }
  if (settingsProgressFill) {
    settingsProgressFill.style.width = `${vm.progress.percent}%`;
  }
  if (settingsProgressPercent) settingsProgressPercent.textContent = vm.progress.percentText;
  if (settingsProgressBytes) settingsProgressBytes.textContent = vm.progress.transferredText;
  if (settingsProgressSpeed) settingsProgressSpeed.textContent = vm.progress.speedText;

  if (settingsBusyNotice) {
    settingsBusyNotice.hidden = !vm.settings.showRecordingNotice;
  }
  if (settingsError) {
    settingsError.hidden = !vm.settings.showError;
    settingsError.textContent = vm.settings.errorMessage;
  }
  if (settingsActions) {
    settingsActions.hidden = vm.settings.showActions === false;
  }
  if (settingsPrimaryBtn) {
    settingsPrimaryBtn.hidden = vm.settings.primaryAction.visible === false;
    settingsPrimaryBtn.textContent = vm.settings.primaryAction.label;
    settingsPrimaryBtn.disabled = Boolean(vm.settings.primaryAction.disabled);
    settingsPrimaryBtn.dataset.action = vm.settings.primaryAction.action || '';
    applyUpdateButtonVariant(settingsPrimaryBtn, vm.settings.primaryAction.variant);
  }
  if (settingsGithubBtn) {
    settingsGithubBtn.hidden = vm.settings.showGithubLink === false;
    settingsGithubBtn.disabled = Boolean(vm.settings.isStoreManaged);
  }
  if (settingsAutoDownloadRow) {
    settingsAutoDownloadRow.hidden = vm.settings.showAutoDownloadRow === false;
  }
  if (autoDownloadToggle) {
    autoDownloadToggle.checked = vm.settings.autoDownload.checked;
    autoDownloadToggle.disabled = vm.settings.autoDownload.disabled;
  }
  if (autoDownloadHint) {
    autoDownloadHint.textContent = vm.settings.autoDownload.hint;
  }
}

async function handleUpdateAction(action) {
  try {
    switch (action) {
      case 'check':
      case 'retry': {
        if (typeof window.electronAPI?.checkForUpdates === 'function') {
          const nextState = await window.electronAPI.checkForUpdates();
          applyIncomingUpdateState(nextState, { isHydration: false });
        }
        break;
      }
      case 'download': {
        if (typeof window.electronAPI?.downloadUpdate === 'function') {
          const result = await window.electronAPI.downloadUpdate();
          if (result && result.state) {
            applyIncomingUpdateState(result.state, { isHydration: false });
          }
        }
        break;
      }
      case 'cancel': {
        if (typeof window.electronAPI?.cancelUpdateDownload === 'function') {
          const result = await window.electronAPI.cancelUpdateDownload();
          if (result && result.state) {
            applyIncomingUpdateState(result.state, { isHydration: false });
          }
        }
        break;
      }
      case 'install': {
        await handleInstallUpdateNow({ confirmAiInterrupt: false });
        break;
      }
      case 'github': {
        if (typeof window.electronAPI?.openUpdateReleasePage === 'function') {
          await window.electronAPI.openUpdateReleasePage();
        }
        break;
      }
      case 'later': {
        closeUpdatePopover({ returnFocus: true, markDismissed: true });
        break;
      }
      default:
        break;
    }
  } catch (error) {
    console.error(`Update action "${action}" failed:`, error);
    addLog(`Update action failed: ${error.message || error}`, 'error');
  }
}

async function handleInstallUpdateNow({ confirmAiInterrupt = false } = {}) {
  if (isRecordingActiveForUpdate()) {
    renderUpdateUi();
    return;
  }
  if (typeof window.electronAPI?.installUpdateNow !== 'function') {
    return;
  }
  try {
    const result = await window.electronAPI.installUpdateNow({ confirmAiInterrupt });
    if (result && result.state) {
      applyIncomingUpdateState(result.state, { isHydration: false });
    }
    if (result && !result.ok) {
      if (result.code === 'UPDATE_CONFIRM_AI_INTERRUPT') {
        updateAiConfirmPending = true;
        if (!updatePopoverOpen) {
          openUpdatePopover({ focus: false });
        } else {
          renderUpdateUi();
        }
        const aiConfirmWaitBtn = document.getElementById('update-ai-confirm-wait');
        if (aiConfirmWaitBtn && typeof aiConfirmWaitBtn.focus === 'function') {
          aiConfirmWaitBtn.focus();
        }
        return;
      }
      if (result.message) {
        addLog(result.message, 'warning');
      }
    }
  } catch (error) {
    console.error('Failed to install update:', error);
    addLog(`Failed to install update: ${error.message || error}`, 'error');
  }
}

async function handleAutoDownloadToggleChange(event) {
  const toggle = event && event.target ? event.target : null;
  if (!toggle || typeof window.electronAPI?.setAutoDownloadUpdates !== 'function') {
    return;
  }
  const desired = Boolean(toggle.checked);
  toggle.disabled = true;
  try {
    const result = await window.electronAPI.setAutoDownloadUpdates(desired);
    if (result && result.state) {
      applyIncomingUpdateState(result.state, { isHydration: false });
    }
  } catch (error) {
    console.error('Failed to update auto-download preference:', error);
    toggle.checked = !desired;
  } finally {
    renderUpdateUi();
  }
}

async function handleCopyManualInstallCommand() {
  const copyBtn = document.getElementById('update-popover-manual-copy');
  const cmd = updateUiState && updateUiState.manualInstallCommand
    ? String(updateUiState.manualInstallCommand)
    : '';
  if (!cmd || !copyBtn) {
    return;
  }
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(cmd);
    }
    copyBtn.textContent = 'Copied';
    if (updateManualCopyTimer) {
      clearTimeout(updateManualCopyTimer);
    }
    updateManualCopyTimer = setTimeout(() => {
      copyBtn.textContent = 'Copy';
      updateManualCopyTimer = null;
    }, 2000);
  } catch (error) {
    console.warn('Could not copy manual install command:', error);
  }
}

// ============================================================================
// Audio Visualizer Class — continuously scrolling centered capsule-bar monitor
// ============================================================================

const VISUALIZER_BAR_WIDTH = 3;
const VISUALIZER_BAR_PITCH = 5;
const VISUALIZER_SCROLL_SPEED = 75;
const VISUALIZER_SAMPLE_MS = (1000 * VISUALIZER_BAR_PITCH) / VISUALIZER_SCROLL_SPEED;
const VISUALIZER_MIN_FRAME_INTERVAL_MS = 15; // cap redraws at ~60fps on 120Hz ProMotion displays
const VISUALIZER_MAX_CATCHUP_MS = 250;
const VISUALIZER_HEARTBEAT_TIMEOUT_MS = 5000;
const VISUALIZER_HEARTBEAT_FADE_TAU_MS = 300;
const VISUALIZER_HEARTBEAT_CLEAR_MS = 1500;
const VISUALIZER_LONG_HIDDEN_CLEAR_MS = 3000;
const VISUALIZER_MIN_BAR_HEIGHT = 1.5;

class AudioVisualizer {
  constructor() {
    this.container = document.getElementById('audio-visualizer');
    this.micCanvas = document.getElementById('mic-waveform');
    this.desktopCanvas = document.getElementById('desktop-waveform');
    this.micTrackEl = document.getElementById('mic-visualizer-track');
    this.desktopTrackEl = document.getElementById('desktop-visualizer-track');

    // Defer 2D canvas context creation until recording actually starts and the
    // visualizer is visible; collapse any initial HTML canvas backing store so
    // idle windows hold zero visualizer GPU textures/IOSurfaces.
    this.micCtx = null;
    this.desktopCtx = null;
    releaseCanvasBackingStore(this.micCanvas);
    releaseCanvasBackingStore(this.desktopCanvas);

    // Which tracks this recording actually captures. A source that was never
    // opened must not be shown as a flat, permanently silent meter.
    this.includeMic = true;
    this.includeDesktop = true;

    this.dpr = 1;
    this.micColor = '184, 168, 201';
    this.desktopColor = '168, 176, 200';

    const initialHistorySize = visualizerHistorySize(520);
    this._tracks = {
      mic: this._createTrackState('mic', this.micCanvas, this.micCtx, this.micTrackEl, 1.5, this.micColor, initialHistorySize),
      desktop: this._createTrackState('desktop', this.desktopCanvas, this.desktopCtx, this.desktopTrackEl, 0.9, this.desktopColor, initialHistorySize),
    };

    this.rafId = null;
    this.isRunning = false;
    this.reducedMotion = false;

    this.lastFrameTime = 0;
    this.lastDrawTime = -Infinity;
    this.accumulatorMs = 0;
    this.lastPacketTime = 0;
    this.heartbeatExpired = false;
    this.heartbeatHistoryCleared = false;
    this.warningShown = false;
    this.heartbeatTimerId = null;
    this.hiddenSince = null;
    this.tabVisible = this._isRecordTabActive();

    this._visibilityHandler = null;
    this._resizeHandler = null;
    this._resizeObserver = null;
    this._reducedMotionMedia = null;
    this._reducedMotionHandler = null;
    this._dprMedia = null;
    this._dprHandler = null;

    this._frame = this._frame.bind(this);
  }

  _createTrackState(id, canvas, ctx, trackEl, radius, color, historySize) {
    return {
      id,
      canvas,
      ctx,
      trackEl,
      radius,
      color,
      width: 0,
      height: 0,
      dpr: 1,
      history: new Float32Array(historySize),
      writeIndex: 0,
      sampleCount: 0,
      envelope: 0,
      target: 0,
      muted: false,
      gradient: null,
      gradientHeadX: 0,
      gradientColor: '',
    };
  }

  _ensureTrackContext(track) {
    if (!track || !track.canvas) return null;
    if (!track.ctx && typeof track.canvas.getContext === 'function') {
      track.ctx = track.canvas.getContext('2d');
      if (track.id === 'mic') {
        this.micCtx = track.ctx;
      } else if (track.id === 'desktop') {
        this.desktopCtx = track.ctx;
      }
    }
    return track.ctx;
  }

  _releaseTrackBackingStore(track) {
    if (!track) return;
    releaseCanvasBackingStore(track.canvas);
    track.width = 0;
    track.height = 0;
    track.gradient = null;
    track.gradientHeadX = 0;
  }

  _getIncludedTracks() {
    const tracks = [];
    if (this.includeMic && this._tracks.mic.canvas) {
      tracks.push(this._tracks.mic);
    }
    if (this.includeDesktop && this._tracks.desktop.canvas) {
      tracks.push(this._tracks.desktop);
    }
    return tracks;
  }

  _clearTrackHistory(track) {
    track.history.fill(0);
    track.writeIndex = 0;
    track.sampleCount = 0;
    track.envelope = 0;
  }

  _clearAllHistory() {
    this._clearTrackHistory(this._tracks.mic);
    this._clearTrackHistory(this._tracks.desktop);
    this.accumulatorMs = 0;
  }

  _resizeTrackHistory(track, newSize) {
    const targetSize = Math.max(3, newSize);
    const oldBuf = track.history;
    const oldLen = oldBuf.length;
    if (oldLen === targetSize) return;

    const newBuf = new Float32Array(targetSize);
    const kept = Math.min(track.sampleCount, targetSize);
    for (let k = 0; k < kept; k += 1) {
      const age = kept - 1 - k;
      const srcIdx = (((track.writeIndex - 1 - age) % oldLen) + oldLen) % oldLen;
      newBuf[k] = oldBuf[srcIdx];
    }
    track.history = newBuf;
    track.writeIndex = kept % targetSize;
    track.sampleCount = kept;
  }

  _setupTrackCanvas(track) {
    if (!track || !track.canvas) return false;
    const rect = track.canvas.getBoundingClientRect();
    const sized = computeCanvasBackingSize(rect.width, rect.height, window.devicePixelRatio, 2);
    if (!sized) {
      return false;
    }
    const ctx = this._ensureTrackContext(track);
    if (!ctx) return false;

    const { cssWidth, cssHeight, dpr, backingWidth, backingHeight } = sized;
    const dimensionsChanged = track.width !== cssWidth
      || track.height !== cssHeight
      || track.dpr !== dpr
      || track.canvas.width !== backingWidth
      || track.canvas.height !== backingHeight;

    this.dpr = dpr;
    if (dimensionsChanged) {
      track.width = cssWidth;
      track.height = cssHeight;
      track.dpr = dpr;
      track.canvas.width = backingWidth;
      track.canvas.height = backingHeight;
      track.gradient = null;
      this._resizeTrackHistory(track, visualizerHistorySize(cssWidth));
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return true;
  }

  _measureIncludedTracks() {
    for (const track of this._getIncludedTracks()) {
      this._setupTrackCanvas(track);
    }
  }

  _ensureTrackGradient(track, headX) {
    const gradEnd = Math.max(1, headX);
    if (track.gradient && track.gradientHeadX === gradEnd && track.gradientColor === track.color) {
      return track.gradient;
    }
    const grad = track.ctx.createLinearGradient(0, 0, gradEnd, 0);
    grad.addColorStop(0, `rgba(${track.color}, 0.38)`);
    grad.addColorStop(0.2, `rgba(${track.color}, 0.70)`);
    grad.addColorStop(0.8, `rgba(${track.color}, 0.78)`);
    grad.addColorStop(1, `rgba(${track.color}, 0.90)`);
    track.gradient = grad;
    track.gradientHeadX = gradEnd;
    track.gradientColor = track.color;
    return grad;
  }

  _readReducedMotionPreference() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    try {
      return Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (_error) {
      return false;
    }
  }

  _clearHeartbeatTimer() {
    if (this.heartbeatTimerId !== null) {
      clearTimeout(this.heartbeatTimerId);
      this.heartbeatTimerId = null;
    }
  }

  _isRecordTabActive() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') {
      return true;
    }
    const recordPane = document.getElementById('record-tab');
    if (!recordPane || !recordPane.classList || typeof recordPane.classList.contains !== 'function') {
      return true;
    }
    return recordPane.classList.contains('active');
  }

  _isSuspended() {
    return Boolean(document.hidden || !this.tabVisible);
  }

  _syncSuspendedState(now = performance.now()) {
    if (!this.isRunning) return;
    if (this._isSuspended()) {
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
      this._clearHeartbeatTimer();
      if (this.hiddenSince === null) {
        this.hiddenSince = now;
      }
      return;
    }

    if (this.hiddenSince !== null && (now - this.hiddenSince) >= VISUALIZER_LONG_HIDDEN_CLEAR_MS) {
      this._clearAllHistory();
    }
    this.hiddenSince = null;
    this._measureIncludedTracks();
    this.lastFrameTime = now;
    this.lastDrawTime = -Infinity;
    this.accumulatorMs = 0;
    this.lastPacketTime = now;
    this.heartbeatExpired = false;
    this.heartbeatHistoryCleared = false;
    this.warningShown = false;

    if (this.reducedMotion) {
      this._drawIncludedTracks(now);
      this._scheduleIdleHeartbeat();
    } else {
      this._scheduleFrame();
    }
  }

  setTabVisible(visible) {
    const nextVisible = Boolean(visible);
    if (this.tabVisible === nextVisible) return;
    this.tabVisible = nextVisible;
    this._syncSuspendedState(performance.now());
  }

  _scheduleIdleHeartbeat() {
    this._clearHeartbeatTimer();
    if (!this.isRunning || this._isSuspended() || this.rafId !== null || this.heartbeatExpired) return;
    const now = performance.now();
    const remaining = Math.max(0, VISUALIZER_HEARTBEAT_TIMEOUT_MS - (now - this.lastPacketTime));
    this.heartbeatTimerId = setTimeout(() => {
      this.heartbeatTimerId = null;
      if (!this.isRunning || this._isSuspended()) return;
      if (!this.reducedMotion && this.rafId !== null) return;
      this._handleHeartbeatExpiry();
      if (!this.reducedMotion) {
        this.heartbeatHistoryCleared = true;
      }
      this._drawIncludedTracks(performance.now());
    }, remaining);
  }

  _areAllIncludedTracksQuiet() {
    for (const track of this._getIncludedTracks()) {
      if (track.muted) continue;
      if (track.target > 0 || track.envelope > 0) return false;
      const buf = track.history;
      const bufLen = buf.length;
      const height = track.height > 0 ? track.height : 28;
      for (let age = 0; age < track.sampleCount; age += 1) {
        const idx = (((track.writeIndex - 1 - age) % bufLen) + bufLen) % bufLen;
        if (visualizerBarHeight(buf[idx], height) >= VISUALIZER_MIN_BAR_HEIGHT) {
          return false;
        }
      }
    }
    return true;
  }

  _handleHeartbeatExpiry() {
    if (!this.heartbeatExpired) {
      this.heartbeatExpired = true;
      this.heartbeatHistoryCleared = false;
      this._tracks.mic.target = 0;
      this._tracks.desktop.target = 0;
      if (!this.warningShown && recordingState === 'recording') {
        console.warn('Visualizer: No audio levels for 5s - recording may be paused');
        addLog('⚠️ Warning: Audio visualization paused (no data from recorder)', 'warning');
        this.warningShown = true;
      }
    }
  }

  _attachDprWatcher() {
    this._detachDprWatcher();
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const currentDpr = window.devicePixelRatio || 1;
    try {
      const mql = window.matchMedia(`(resolution: ${currentDpr}dppx)`);
      if (!mql) return;
      this._dprMedia = mql;
      this._dprHandler = () => {
        if (!this.isRunning) return;
        if (!this._isSuspended()) {
          this._measureIncludedTracks();
          this._drawIncludedTracks(performance.now());
        }
        this._attachDprWatcher();
      };
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', this._dprHandler);
      } else if (typeof mql.addListener === 'function') {
        mql.addListener(this._dprHandler);
      }
    } catch (_error) {
      this._dprMedia = null;
      this._dprHandler = null;
    }
  }

  _detachDprWatcher() {
    if (this._dprMedia && this._dprHandler) {
      if (typeof this._dprMedia.removeEventListener === 'function') {
        this._dprMedia.removeEventListener('change', this._dprHandler);
      } else if (typeof this._dprMedia.removeListener === 'function') {
        this._dprMedia.removeListener(this._dprHandler);
      }
    }
    this._dprMedia = null;
    this._dprHandler = null;
  }

  _teardownListeners() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this._clearHeartbeatTimer();
    if (this._visibilityHandler) {
      document.removeEventListener('visibilitychange', this._visibilityHandler);
      this._visibilityHandler = null;
    }
    if (this._resizeHandler) {
      window.removeEventListener('resize', this._resizeHandler);
      this._resizeHandler = null;
    }
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    if (this._reducedMotionMedia && this._reducedMotionHandler) {
      if (typeof this._reducedMotionMedia.removeEventListener === 'function') {
        this._reducedMotionMedia.removeEventListener('change', this._reducedMotionHandler);
      } else if (typeof this._reducedMotionMedia.removeListener === 'function') {
        this._reducedMotionMedia.removeListener(this._reducedMotionHandler);
      }
    }
    this._reducedMotionMedia = null;
    this._reducedMotionHandler = null;
    this._detachDprWatcher();
  }

  _scheduleFrame() {
    if (!this.isRunning || this._isSuspended() || this.reducedMotion || this.rafId !== null) {
      return;
    }
    this._clearHeartbeatTimer();
    this.rafId = requestAnimationFrame(this._frame);
  }

  _frame(now) {
    this.rafId = null;
    if (!this.isRunning || this._isSuspended() || this.reducedMotion) {
      return;
    }
    const ts = Number.isFinite(now) ? now : performance.now();
    if (this.lastDrawTime > -Infinity && (ts - this.lastDrawTime) < VISUALIZER_MIN_FRAME_INTERVAL_MS) {
      this._scheduleFrame();
      return;
    }
    this._advanceTo(ts);
    this._drawIncludedTracks(ts);
    this.lastDrawTime = ts;

    if (this.heartbeatHistoryCleared) {
      return;
    }
    if (!this.heartbeatExpired && this._areAllIncludedTracksQuiet()) {
      this._scheduleIdleHeartbeat();
      return;
    }
    this._scheduleFrame();
  }

  _stepEnvelopes(dtMs) {
    for (const track of this._getIncludedTracks()) {
      if (track.muted) {
        track.envelope = 0;
        continue;
      }
      track.envelope = advanceVisualizerEnvelope(track.envelope, track.target, dtMs);
    }
  }

  _commitHistorySamples() {
    for (const track of this._getIncludedTracks()) {
      const value = track.muted ? 0 : track.envelope;
      track.history[track.writeIndex] = value;
      track.writeIndex = (track.writeIndex + 1) % track.history.length;
      if (track.sampleCount < track.history.length) {
        track.sampleCount += 1;
      }
    }
  }

  _advanceTo(now) {
    const packetAgeMs = now - this.lastPacketTime;
    if (packetAgeMs >= VISUALIZER_HEARTBEAT_TIMEOUT_MS) {
      this._handleHeartbeatExpiry();
      if (packetAgeMs >= VISUALIZER_HEARTBEAT_TIMEOUT_MS + VISUALIZER_HEARTBEAT_CLEAR_MS) {
        if (!this.heartbeatHistoryCleared) {
          this._clearAllHistory();
          this.heartbeatHistoryCleared = true;
        }
        this.lastFrameTime = now;
        this.accumulatorMs = 0;
        return;
      }
    }

    let dt = now - this.lastFrameTime;
    if (!Number.isFinite(dt) || dt < 0) {
      dt = 0;
    } else if (dt > VISUALIZER_MAX_CATCHUP_MS) {
      dt = VISUALIZER_MAX_CATCHUP_MS;
    }
    this.lastFrameTime = now;

    if (dt === 0) return;

    let remaining = dt;
    while (remaining > 1e-9) {
      const toBoundary = VISUALIZER_SAMPLE_MS - this.accumulatorMs;
      if (remaining + 1e-9 >= toBoundary) {
        this._stepEnvelopes(toBoundary);
        this._commitHistorySamples();
        remaining = Math.max(0, remaining - toBoundary);
        this.accumulatorMs = 0;
      } else {
        this._stepEnvelopes(remaining);
        this.accumulatorMs += remaining;
        remaining = 0;
      }
    }
  }

  // Future mute hook: clears the muted source's history and renders a quiet
  // centerline while keeping the source row and 88px label column in place.
  setSourceMuted(sourceId, muted) {
    const track = this._tracks[sourceId];
    if (!track) return;
    const nextMuted = Boolean(muted);
    if (track.muted === nextMuted) return;
    track.muted = nextMuted;
    if (track.muted) {
      track.target = 0;
      this._clearTrackHistory(track);
    }
    if (this.isRunning && !this._isSuspended()) {
      this._drawIncludedTracks(performance.now());
    }
  }

  start(captureMode) {
    this._teardownListeners();

    const sources = getCaptureModeSources(captureMode);
    this.includeMic = sources.includeMic;
    this.includeDesktop = sources.includeDesktop;
    if (this.micTrackEl) {
      this.micTrackEl.hidden = !this.includeMic;
    }
    if (this.desktopTrackEl) {
      this.desktopTrackEl.hidden = !this.includeDesktop;
    }
    if (!this.includeMic) {
      this._releaseTrackBackingStore(this._tracks.mic);
    }
    if (!this.includeDesktop) {
      this._releaseTrackBackingStore(this._tracks.desktop);
    }

    this.isRunning = true;
    if (this.container) {
      this.container.style.display = 'flex';
    }

    const rootStyles = getComputedStyle(document.documentElement);
    this.micColor = rootStyles.getPropertyValue('--accent-rgb').trim() || this.micColor;
    this.desktopColor = rootStyles.getPropertyValue('--sky-rgb').trim() || this.desktopColor;
    this._tracks.mic.color = this.micColor;
    this._tracks.desktop.color = this.desktopColor;
    this._tracks.mic.gradient = null;
    this._tracks.desktop.gradient = null;
    this._tracks.mic.target = 0;
    this._tracks.desktop.target = 0;
    this._tracks.mic.muted = false;
    this._tracks.desktop.muted = false;
    this._clearAllHistory();

    const now = performance.now();
    this.lastFrameTime = now;
    this.lastDrawTime = -Infinity;
    this.lastPacketTime = now;
    this.heartbeatExpired = false;
    this.heartbeatHistoryCleared = false;
    this.warningShown = false;
    this.tabVisible = this._isRecordTabActive();
    this.hiddenSince = this._isSuspended() ? now : null;
    this.reducedMotion = this._readReducedMotionPreference();

    if (!this._isSuspended()) {
      this._measureIncludedTracks();
    }

    this._visibilityHandler = () => {
      this._syncSuspendedState(performance.now());
    };
    document.addEventListener('visibilitychange', this._visibilityHandler);

    this._resizeHandler = () => {
      if (!this.isRunning || this._isSuspended()) return;
      this._measureIncludedTracks();
      this._drawIncludedTracks(performance.now());
    };
    window.addEventListener('resize', this._resizeHandler);

    if (typeof ResizeObserver === 'function') {
      this._resizeObserver = new ResizeObserver(() => {
        if (!this.isRunning || this._isSuspended()) return;
        this._measureIncludedTracks();
        this._drawIncludedTracks(performance.now());
      });
      for (const track of this._getIncludedTracks()) {
        const target = (track.canvas && track.canvas.parentElement) || track.canvas;
        if (target) {
          this._resizeObserver.observe(target);
        }
      }
    }

    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
        if (mql) {
          this._reducedMotionMedia = mql;
          this._reducedMotionHandler = (event) => {
            if (!this.isRunning) return;
            const nextReduced = Boolean(event && typeof event.matches === 'boolean' ? event.matches : mql.matches);
            if (nextReduced === this.reducedMotion) return;
            this.reducedMotion = nextReduced;
            const ts = performance.now();
            if (this.reducedMotion) {
              if (this.rafId !== null) {
                cancelAnimationFrame(this.rafId);
                this.rafId = null;
              }
              this._tracks.mic.envelope = this._tracks.mic.target;
              this._tracks.desktop.envelope = this._tracks.desktop.target;
              if (!this._isSuspended()) {
                this._drawIncludedTracks(ts);
                this._scheduleIdleHeartbeat();
              }
            } else {
              this._clearHeartbeatTimer();
              this._clearAllHistory();
              this.lastFrameTime = ts;
              this.lastDrawTime = -Infinity;
              if (!this._isSuspended()) {
                this._scheduleFrame();
              }
            }
          };
          if (typeof mql.addEventListener === 'function') {
            mql.addEventListener('change', this._reducedMotionHandler);
          } else if (typeof mql.addListener === 'function') {
            mql.addListener(this._reducedMotionHandler);
          }
        }
      } catch (_error) {
        this._reducedMotionMedia = null;
        this._reducedMotionHandler = null;
      }
    }

    this._attachDprWatcher();

    if (this.reducedMotion) {
      if (!this._isSuspended()) {
        this._drawIncludedTracks(now);
        this._scheduleIdleHeartbeat();
      }
    } else if (!this._isSuspended()) {
      this._scheduleFrame();
    }
  }

  stop() {
    this.isRunning = false;
    this._teardownListeners();
    this._tracks.mic.target = 0;
    this._tracks.desktop.target = 0;
    this._tracks.mic.muted = false;
    this._tracks.desktop.muted = false;
    this._clearAllHistory();
    this.heartbeatExpired = false;
    this.heartbeatHistoryCleared = false;
    this.warningShown = false;
    this.hiddenSince = null;
    this.lastDrawTime = -Infinity;
    this._releaseTrackBackingStore(this._tracks.mic);
    this._releaseTrackBackingStore(this._tracks.desktop);
    if (this.container) {
      this.container.style.display = 'none';
    }
  }

  updateLevels(levels) {
    if (!levels || typeof levels !== 'object') return;
    const now = performance.now();

    if (this.isRunning && this.heartbeatExpired) {
      // Recovery: discard stale pre-outage history and resume cleanly.
      this._clearAllHistory();
      this.heartbeatExpired = false;
      this.heartbeatHistoryCleared = false;
      this.warningShown = false;
      this.lastFrameTime = now;
      this.lastDrawTime = -Infinity;
    } else if (this.isRunning && !this.reducedMotion && !this._isSuspended() && this.rafId !== null) {
      // Advance using the previous targets up to this packet's timestamp so
      // incoming peaks never bleed retroactively into earlier history.
      this._advanceTo(now);
    }

    this.lastPacketTime = now;
    this.warningShown = false;

    const nextMicTarget = (this.includeMic && !this._tracks.mic.muted)
      ? mapVisualizerLevel(levels.mic)
      : 0;
    const nextDesktopTarget = (this.includeDesktop && !this._tracks.desktop.muted)
      ? mapVisualizerLevel(levels.desktop)
      : 0;

    this._tracks.mic.target = nextMicTarget;
    this._tracks.desktop.target = nextDesktopTarget;

    if (!this.isRunning) return;

    if (this.reducedMotion) {
      this._tracks.mic.envelope = nextMicTarget;
      this._tracks.desktop.envelope = nextDesktopTarget;
      this._scheduleIdleHeartbeat();
      if (!this._isSuspended()) {
        this._drawIncludedTracks(now);
      }
      return;
    }

    if (this._isSuspended()) return;

    if (this.rafId === null) {
      if (this._areAllIncludedTracksQuiet()) {
        this._scheduleIdleHeartbeat();
        return;
      }
      this.lastFrameTime = now;
      this.lastDrawTime = -Infinity;
      this.accumulatorMs = 0;
    }

    this._scheduleFrame();
  }

  _drawIncludedTracks(now = performance.now()) {
    for (const track of this._getIncludedTracks()) {
      this._drawTrack(track, now);
    }
  }

  _drawTrack(track, now) {
    if (!track || !track.canvas) return;
    const rawDpr = Number(window.devicePixelRatio);
    const currentDpr = Math.max(1, Math.min(Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1, 2));
    if (!track.ctx || track.width <= 0 || track.height <= 0 || track.dpr !== currentDpr) {
      if (!this._setupTrackCanvas(track)) return;
    }
    if (!track.ctx) return;

    const { ctx, width, height, color, radius } = track;
    const midY = height / 2;

    ctx.clearRect(0, 0, width, height);

    if (track.muted) {
      ctx.strokeStyle = `rgba(${color}, 0.08)`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(width, midY);
      ctx.stroke();
      return;
    }

    if (this.reducedMotion) {
      const railX = 6;
      const railWidth = Math.max(0, width - 12);
      const railHeight = 4;
      const railY = (height - railHeight) / 2;
      if (railWidth > 0) {
        ctx.fillStyle = `rgba(${color}, 0.12)`;
        ctx.beginPath();
        roundedBar(ctx, railX, railY, railWidth, railHeight, 2);
        ctx.fill();

        const meterLevel = this.heartbeatExpired ? 0 : track.target;
        const fillWidth = railWidth * Math.max(0, Math.min(1, meterLevel));
        if (fillWidth >= VISUALIZER_MIN_BAR_HEIGHT) {
          ctx.fillStyle = `rgba(${color}, 0.85)`;
          ctx.beginPath();
          roundedBar(ctx, railX, railY, fillWidth, railHeight, 2);
          ctx.fill();
        }
      }
      return;
    }

    // 1. Stationary 1px horizontal centerline at 0.16 opacity.
    ctx.strokeStyle = `rgba(${color}, 0.16)`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(width, midY);
    ctx.stroke();

    let fadeFactor = 1;
    if (this.heartbeatExpired) {
      const outageMs = Math.max(0, now - this.lastPacketTime - VISUALIZER_HEARTBEAT_TIMEOUT_MS);
      fadeFactor = outageMs >= VISUALIZER_HEARTBEAT_CLEAR_MS
        ? 0
        : Math.exp(-outageMs / VISUALIZER_HEARTBEAT_FADE_TAU_MS);
    }

    const headX = width - 7;
    const phasePx = (this.accumulatorMs / VISUALIZER_SAMPLE_MS) * VISUALIZER_BAR_PITCH;
    const gradient = this._ensureTrackGradient(track, headX);
    const buf = track.history;
    const bufLen = buf.length;
    const halfBar = VISUALIZER_BAR_WIDTH / 2;

    // 2. Historical bars, oldest to newest, in a single batched path.
    let emergingBar = null;
    let hasBatchedBars = false;
    ctx.beginPath();
    for (let age = track.sampleCount - 1; age >= 0; age -= 1) {
      const centerX = visualizerBarX(headX, age, phasePx);
      if (centerX + halfBar < 0) continue;

      const distance = headX - centerX;
      if (distance < 3) continue;

      const idx = (((track.writeIndex - 1 - age) % bufLen) + bufLen) % bufLen;
      const level = buf[idx] * fadeFactor;
      const h = visualizerBarHeight(level, height);
      if (h < VISUALIZER_MIN_BAR_HEIGHT) continue;

      if (distance < 5) {
        emergingBar = { centerX, h, alpha: (distance - 3) / 2 };
      } else {
        roundedBar(ctx, centerX - halfBar, (height - h) / 2, VISUALIZER_BAR_WIDTH, h, radius);
        hasBatchedBars = true;
      }
    }
    if (hasBatchedBars) {
      ctx.fillStyle = gradient;
      ctx.fill();
    }

    if (emergingBar && emergingBar.alpha > 0) {
      ctx.save();
      ctx.globalAlpha = emergingBar.alpha;
      ctx.fillStyle = gradient;
      ctx.beginPath();
      roundedBar(
        ctx,
        emergingBar.centerX - halfBar,
        (height - emergingBar.h) / 2,
        VISUALIZER_BAR_WIDTH,
        emergingBar.h,
        radius,
      );
      ctx.fill();
      ctx.restore();
    }

    // 3. Active live-head capsule at 0.98 opacity.
    const headLevel = track.envelope * fadeFactor;
    const headH = visualizerBarHeight(headLevel, height);
    if (headH >= VISUALIZER_MIN_BAR_HEIGHT) {
      ctx.fillStyle = `rgba(${color}, 0.98)`;
      ctx.beginPath();
      roundedBar(ctx, headX - halfBar, (height - headH) / 2, VISUALIZER_BAR_WIDTH, headH, radius);
      ctx.fill();
    }
  }
}

// Handle page visibility changes (for debugging backgrounded recording)
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    console.log('App backgrounded - recording should continue');
  } else {
    console.log('App foregrounded - resuming visualization');
  }
});

window.addEventListener('beforeunload', runCleanup);

// ============================================================================
// Developer Console drawer
// ============================================================================

function setupDevConsole() {
  const consoleEl = document.getElementById('dev-console');
  const toggle = document.getElementById('dev-console-toggle');
  if (!consoleEl || !toggle) return;

  const STORAGE_KEY = 'avanevis-devconsole-open';
  const setOpen = (open) => {
    consoleEl.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', String(open));
    try { localStorage.setItem(STORAGE_KEY, open ? '1' : '0'); } catch (_) {}
  };

  let initial = false;
  try { initial = localStorage.getItem(STORAGE_KEY) === '1'; } catch (_) {}
  setOpen(initial);

  toggle.addEventListener('click', () => {
    setOpen(!consoleEl.classList.contains('open'));
  });
}

// ============================================================================
// Custom Audio Player (drives the hidden native <audio id="audio-player">)
// ============================================================================

function setupCustomAudioPlayer() {
  const audio = document.getElementById('audio-player');
  const playBtn = document.getElementById('cap-play-btn');
  const playIcon = document.getElementById('cap-play-icon');
  const track = document.getElementById('cap-track');
  const fill = document.getElementById('cap-track-fill');
  const thumb = document.getElementById('cap-track-thumb');
  const currentEl = document.getElementById('cap-current');
  const durationEl = document.getElementById('cap-duration');
  const volume = document.getElementById('cap-volume');

  if (!audio || !playBtn || !track) return;

  const PLAY_PATH = 'M8 5v14l11-7z';
  const PAUSE_PATH = 'M6 5h4v14H6zM14 5h4v14h-4z';

  const fmt = (s) => {
    if (!Number.isFinite(s) || s < 0) s = 0;
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${String(sec).padStart(2, '0')}`;
  };

  const setIcon = (path) => {
    const svg = playIcon;
    if (!svg) return;
    svg.innerHTML = `<path d="${path}"/>`;
  };

  let lastFormattedCurrent = '';
  let lastAriaValueNow = '';
  const updateProgress = () => {
    const dur = audio.duration || 0;
    const cur = audio.currentTime || 0;
    const pct = dur > 0 ? (cur / dur) * 100 : 0;
    fill.style.width = `${pct}%`;
    thumb.style.left = `${pct}%`;
    const formattedCurrent = fmt(cur);
    if (formattedCurrent !== lastFormattedCurrent) {
      lastFormattedCurrent = formattedCurrent;
      currentEl.textContent = formattedCurrent;
    }
    const roundedPct = String(Math.round(pct));
    if (roundedPct !== lastAriaValueNow) {
      lastAriaValueNow = roundedPct;
      track.setAttribute('aria-valuenow', roundedPct);
    }
  };

  // ---- Smooth, frame-driven progress (avoids the stuttery 4Hz `timeupdate` event) ----
  let rafId = null;
  const tick = () => {
    rafId = null;
    if (!audio.paused && !audio.ended && !document.hidden) {
      updateProgress();
      rafId = requestAnimationFrame(tick);
    }
  };
  const startTicking = () => {
    if (rafId === null && !document.hidden) rafId = requestAnimationFrame(tick);
  };
  const stopTicking = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    updateProgress();
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    } else if (!audio.paused && !audio.ended) {
      updateProgress();
      startTicking();
    }
  });

  const updateDuration = () => {
    durationEl.textContent = fmt(audio.duration || 0);
  };

  audio.addEventListener('loadedmetadata', () => {
    updateDuration();
    updateProgress();
  });
  audio.addEventListener('durationchange', updateDuration);
  audio.addEventListener('play', () => {
    setIcon(PAUSE_PATH);
    startTicking();
  });
  audio.addEventListener('pause', () => {
    setIcon(PLAY_PATH);
    stopTicking();
  });
  audio.addEventListener('seeked', updateProgress);
  audio.addEventListener('ended', () => {
    setIcon(PLAY_PATH);
    stopTicking();
    audio.currentTime = 0;
    updateProgress();
  });

  playBtn.addEventListener('click', () => {
    if (!audio.src) return;
    if (audio.paused) {
      audio.play().catch((err) => console.warn('Audio play failed:', err));
    } else {
      audio.pause();
    }
  });

  // Seeking (click + drag on the track)
  let scrubbing = false;
  const seekFromEvent = (e) => {
    const rect = track.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
    const ratio = rect.width > 0 ? x / rect.width : 0;
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      audio.currentTime = ratio * audio.duration;
      updateProgress();
    } else {
      // Allow visual feedback even before metadata loads
      fill.style.width = `${ratio * 100}%`;
      thumb.style.left = `${ratio * 100}%`;
    }
  };

  const seekBySeconds = (deltaSeconds) => {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + deltaSeconds));
    updateProgress();
  };

  const seekToRatio = (ratio) => {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    audio.currentTime = Math.max(0, Math.min(1, ratio)) * audio.duration;
    updateProgress();
  };

  const beginScrub = (e) => {
    scrubbing = true;
    track.classList.add('scrubbing');
    seekFromEvent(e);
  };

  const endScrub = () => {
    if (scrubbing) {
      scrubbing = false;
      track.classList.remove('scrubbing');
    }
  };

  track.addEventListener('mousedown', (e) => {
    beginScrub(e);
  });
  window.addEventListener('mousemove', (e) => {
    if (scrubbing) seekFromEvent(e);
  });
  window.addEventListener('mouseup', endScrub);

  track.addEventListener('touchstart', (e) => {
    e.preventDefault();
    beginScrub(e);
  }, { passive: false });
  window.addEventListener('touchmove', (e) => {
    if (!scrubbing) return;
    e.preventDefault();
    seekFromEvent(e);
  }, { passive: false });
  window.addEventListener('touchend', endScrub);
  window.addEventListener('touchcancel', endScrub);

  track.addEventListener('keydown', (e) => {
    switch (e.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
        e.preventDefault();
        seekBySeconds(-5);
        break;
      case 'ArrowRight':
      case 'ArrowUp':
        e.preventDefault();
        seekBySeconds(5);
        break;
      case 'Home':
        e.preventDefault();
        seekToRatio(0);
        break;
      case 'End':
        e.preventDefault();
        seekToRatio(1);
        break;
      case 'PageDown':
        e.preventDefault();
        seekBySeconds(-30);
        break;
      case 'PageUp':
        e.preventDefault();
        seekBySeconds(30);
        break;
      default:
        break;
    }
  });

  // Volume
  if (volume) {
    audio.volume = parseFloat(volume.value);
    volume.addEventListener('input', () => {
      audio.volume = parseFloat(volume.value);
    });
  }

  // Sync & reset hooks used by audio seeking / setMeetingAudioSource()
  window.__syncCustomAudioPlayer = () => {
    updateDuration();
    updateProgress();
  };

  window.__resetCustomAudioPlayer = () => {
    setIcon(PLAY_PATH);
    fill.style.width = '0%';
    thumb.style.left = '0%';
    lastFormattedCurrent = '0:00';
    lastAriaValueNow = '0';
    currentEl.textContent = '0:00';
    durationEl.textContent = '0:00';
    track.setAttribute('aria-valuenow', '0');
  };
}

// Import runs in main; the renderer only keeps the display name and per-file draft.
let triggerAudioImportFromUi = null;
function setupAudioImport() {
  const byId = (id) => document.getElementById(`import-audio-${id}`);
  const modal = byId('modal');
  const form = byId('form');
  const language = byId('language');
  const languageDetails = byId('language-details');
  const tagSelect = byId('tag');
  const cancel = byId('cancel');
  const another = byId('another');
  const submit = byId('submit');
  const retry = byId('retry');
  const open = byId('open');
  const closeBtn = byId('close');
  const spinner = byId('spinner');
  const successIcon = byId('success-icon');
  const status = byId('status');
  const nameEl = byId('name');
  let phase = 'closed';
  let resultId = null;
  let invoker = null;
  let background = [];

  function setSuccessIconHidden(hidden) {
    if (!successIcon) return;
    if (typeof successIcon.toggleAttribute === 'function') {
      successIcon.toggleAttribute('hidden', Boolean(hidden));
    } else if (hidden) {
      successIcon.setAttribute('hidden', '');
    } else {
      successIcon.removeAttribute('hidden');
    }
  }
  function setSpinnerVisible(visible) {
    if (spinner) spinner.hidden = !visible;
  }
  function setDismissDisabled(disabled) {
    if (closeBtn) closeBtn.disabled = Boolean(disabled);
  }
  function setBackgroundInert(inert) {
    if (inert) {
      if (background.length) return;
      background = [...document.body.children].filter((element) => element !== modal && !element.inert);
      background.forEach((element) => { element.inert = true; });
    } else {
      background.forEach((element) => { element.inert = false; });
      background = [];
    }
  }
  function close() {
    if (phase === 'saving' || phase === 'cancelling') return;
    if (phase === 'preparing') {
      phase = 'cancelling';
      setSpinnerVisible(true);
      setDismissDisabled(true);
      status.classList.remove('is-error');
      status.textContent = 'Cancelling import…';
      cancel.disabled = true;
      void window.electronAPI.cancelImportAudio();
      return;
    }
    if (phase === 'confirm' || phase === 'error') void window.electronAPI.cancelImportAudio();
    phase = 'closed';
    setSpinnerVisible(false);
    setSuccessIconHidden(true);
    setDismissDisabled(false);
    modal.classList.add('hidden');
    setBackgroundInert(false);
    if (invoker?.isConnected) invoker.focus();
  }
  function updateFields() {
    const activeEngine = transcriptionEnginePreferences?.activeEngine || 'parakeet';
    const isQwen = activeEngine === 'qwen3-asr';
    let checking = false;
    let ready = false;
    if (isQwen) {
      checking = qwenEngineStatus == null;
      const modelId = transcriptionEnginePreferences?.qwen3Asr?.modelId || 'qwen3-asr-0.6b';
      const activeModel = Array.isArray(qwenEngineStatus?.models)
        ? qwenEngineStatus.models.find((entry) => entry && entry.id === modelId)
        : null;
      ready = Boolean(activeModel && activeModel.ready);
    } else {
      checking = parakeetEngineStatus == null;
      ready = parakeetEngineStatus?.status === 'ready';
    }
    const languageOk = isSupportedTranscriptionLanguage(language.value, activeEngine);
    byId('guidance').textContent = checking
      ? (isQwen ? 'Checking Qwen3-ASR setup…' : 'Checking Parakeet setup…')
      : (!ready
        ? (isQwen
          ? 'Qwen3-ASR needs setup in Settings > Transcription. Cancel to set it up, then import again.'
          : 'Parakeet needs setup in Settings > Transcription. Cancel to set it up, then import again.')
        : (!languageOk
          ? (isQwen
            ? 'Choose Auto-detect or a language supported by Qwen3-ASR.'
            : 'Choose Auto-detect or one of the 25 supported languages.')
          : ''));
    submit.disabled = checking || !ready || !languageOk;
  }
  async function chooseFile() {
    const previousDraft = phase === 'error'
      ? { language: language.value, tag: tagSelect ? tagSelect.value : '' }
      : null;
    let selected;
    try {
      selected = await window.electronAPI.selectImportAudio();
    } catch (error) {
      selected = { success: false, error: 'Could not choose a file. Try again.' };
    }
    if (!selected || selected.canceled) { if (phase === 'closed') invoker?.focus(); return; }
    if (!selected.success) {
      const errorMessage = selected.error || 'Could not choose a file.';
      if (phase === 'closed') {
        invoker?.focus();
        showAppToast(errorMessage, 'error');
      } else {
        setSpinnerVisible(false);
        status.classList.add('is-error');
        status.textContent = errorMessage;
      }
      return;
    }
    if (nameEl) {
      nameEl.textContent = selected.name;
      nameEl.title = selected.name;
    }
    byId('title').textContent = 'Import audio';
    setSuccessIconHidden(true);
    setSpinnerVisible(false);
    setDismissDisabled(false);
    byId('description').hidden = false;
    byId('fields').hidden = false;
    const initialLanguage = previousDraft?.language ?? transcriptionEnginePreferences.transcriptionLanguage;
    populateTranscriptionLanguageSelect(language, initialLanguage);
    if (languageDetails) {
      languageDetails.open = Boolean(previousDraft && previousDraft.language && previousDraft.language !== 'auto');
    }
    if (tagSelect) {
      const noneOption = document.createElement('option');
      noneOption.value = '';
      noneOption.textContent = 'None (untagged)';
      const tagOptions = RECORDING_TAGS.map((entry) => {
        const opt = document.createElement('option');
        opt.value = entry.slug;
        opt.textContent = entry.label;
        return opt;
      });
      tagSelect.replaceChildren(noneOption, ...tagOptions);
      tagSelect.value = previousDraft?.tag ?? '';
    }
    status.classList.remove('is-error');
    status.textContent = '';
    cancel.textContent = 'Cancel'; cancel.disabled = false;
    submit.hidden = false; retry.hidden = true; open.hidden = true;
    if (another) another.hidden = true;
    phase = 'confirm';
    if (typeof closeChatMobileSidebar === 'function') {
      closeChatMobileSidebar({ restoreFocus: false, animate: false });
    }
    modal.classList.remove('hidden'); setBackgroundInert(true);
    updateFields();
    (tagSelect || language).focus();
    if (typeof window.electronAPI.getTranscriptionEngineStatus === 'function') {
      await refreshTranscriptionEngineStatus();
      if (phase === 'confirm') updateFields();
    }
  }
  async function start() {
    if (phase !== 'confirm' && phase !== 'error') return;
    if (submit.disabled) return;
    // The language chosen here applies to this import only; Settings keeps
    // the default.
    const selection = snapshotEngineSelection({
      ...transcriptionEnginePreferences,
      transcriptionLanguage: language.value,
    });
    phase = 'preparing';
    byId('fields').hidden = true;
    submit.hidden = true;
    retry.hidden = true;
    if (another) another.hidden = true;
    setSuccessIconHidden(true);
    setSpinnerVisible(true);
    setDismissDisabled(false);
    status.classList.remove('is-error');
    cancel.textContent = 'Cancel'; cancel.disabled = false;
    status.textContent = 'Preparing audio…'; cancel.focus();
    const selectedImportTag = tagSelect && tagSelect.value ? normalizeTag(tagSelect.value) : null;
    let result;
    try {
      result = await window.electronAPI.startImportAudio({
        language: selection.language,
        ...(selectedImportTag ? { tag: selectedImportTag } : {}),
        transcriptionSelection: selection,
      });
    }
    catch (error) { result = { success: false, error: error.message }; }
    if (result?.code === 'IMPORT_CANCELLED') { phase = 'confirm'; close(); return; }
    if (!result?.success && !result?.meeting && !result?.pendingMeeting) {
      phase = 'error';
      setSpinnerVisible(false);
      setSuccessIconHidden(true);
      setDismissDisabled(false);
      cancel.disabled = false; cancel.textContent = 'Cancel';
      const invalidAudio = result?.code === 'IMPORT_INVALID_AUDIO';
      const setupRequired = result?.code === 'IMPORT_SETUP_REQUIRED';
      status.classList.add('is-error');
      status.textContent = result?.code === 'ENOSPC' ? 'There isn’t enough space to save this recording. Free up space, then try again.'
        : invalidAudio ? 'AvaNevis couldn’t read audio from this file. Choose another MP3, WAV or Opus file.'
          : setupRequired ? (result.error || 'Check transcription setup in Settings before importing.')
            : result?.code === 'IMPORT_DECODER_UNAVAILABLE' ? 'The audio decoder could not start. Check your installation, then try again.'
              : (result?.error || 'Could not import this audio. Try again.');
      retry.textContent = invalidAudio ? 'Choose another file' : 'Try again';
      retry.dataset.choose = String(invalidAudio); retry.hidden = setupRequired;
      if (another) another.hidden = true;
      (retry.hidden ? cancel : retry).focus(); return;
    }
    const meeting = result.meeting || result.pendingMeeting;
    resultId = meeting?.id || result.meetingId;
    if (meeting && resultId && !meetings.some((item) => String(item.id) === String(resultId))) {
      meetings.unshift(meeting);
      renderMeetingList();
    }
    if (typeof invalidateMeetingDetailCache === 'function') {
      invalidateMeetingDetailCache(resultId);
    }
    if (typeof clearInFlightQueueHistoryRefresh === 'function') {
      clearInFlightQueueHistoryRefresh();
    }
    resultQueueSeq = 0;
    phase = 'result';
    setSpinnerVisible(false);
    setSuccessIconHidden(false);
    setDismissDisabled(false);
    byId('title').textContent = 'Imported into History';
    byId('description').hidden = true;
    status.classList.remove('is-error');
    status.textContent = result.success ? 'Transcription queued. You can play the audio now.' : 'Saved in History. Transcription hasn’t started.';
    cancel.textContent = 'Done'; cancel.disabled = false; open.hidden = !resultId;
    if (another) another.hidden = false;
    const savedResultId = resultId;
    await loadMeetingHistory();
    if (phase !== 'result' || resultId !== savedResultId) return;
    updateResultStatus();
    (open.hidden ? cancel : open).focus();
  }
  triggerAudioImportFromUi = (opener, { openHistory = false } = {}) => {
    if (openHistory) activateTab('history');
    invoker = opener || byId('button');
    void chooseFile();
  };
  const railButton = byId('rail-button');
  [byId('button'), railButton].forEach((button) => {
    button.addEventListener('click', () => {
      if (button === railButton) activateTab('history');
      invoker = button;
      void chooseFile();
    });
  });
  language.addEventListener('change', updateFields);
  form.addEventListener('submit', (event) => { event.preventDefault(); void start(); });
  cancel.addEventListener('click', close);
  if (closeBtn) closeBtn.addEventListener('click', close);
  if (another) another.addEventListener('click', () => { void chooseFile(); });
  retry.addEventListener('click', () => { if (retry.dataset.choose === 'true') void chooseFile(); else { phase = 'confirm'; void start(); } });
  async function openImportedMeeting(id) {
    id = String(id);
    const meeting = meetings.find((item) => String(item.id) === id);
    if (meeting && meetingSearchQueryNormalized) {
      const search = document.getElementById('meeting-search'); search.value = '';
      clearTimeout(meetingSearchDebounceTimer); meetingSearchDebounceTimer = null;
      meetingSearchEpoch += 1; meetingSearchQuery = ''; meetingSearchQueryNormalized = ''; meetingSearchResults = null; renderMeetingList();
    }
    activateHistoryDetailTab('transcript'); await selectMeeting(id);
    meetingList.querySelector(`.meeting-item[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest' });
    document.getElementById('cap-play-btn').focus();
  }
  open.addEventListener('click', () => {
    if (!resultId) return;
    const id = resultId;
    if (isHistoryTitleEditorOpen()) {
      const cancelDeferredOpen = () => {
        document.removeEventListener('history-title-edit-finished', finishDeferredOpen);
        document.removeEventListener('history-selection-changed', cancelDeferredOpen);
      };
      const finishDeferredOpen = () => {
        cancelDeferredOpen();
        void openImportedMeeting(id);
      };
      document.addEventListener('history-title-edit-finished', finishDeferredOpen, { once: true });
      document.addEventListener('history-selection-changed', cancelDeferredOpen, { once: true });
      close(); document.getElementById('meeting-title-input')?.focus(); return;
    }
    close(); void openImportedMeeting(id);
  });
  modal.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key !== 'Tab') return;
    const controls = [...modal.querySelectorAll('button, select, summary')].filter((el) => !el.disabled && !el.hidden && el.getClientRects().length);
    if (!controls.length) { event.preventDefault(); byId('title').focus(); return; }
    const index = controls.indexOf(document.activeElement);
    if (event.shiftKey && index <= 0) { event.preventDefault(); controls[controls.length - 1].focus(); }
    else if (!event.shiftKey && (index === controls.length - 1 || index < 0)) { event.preventDefault(); controls[0].focus(); }
  });
  let resultQueueSeq = 0;
  function updateResultStatus(queue = transcriptionQueueState) {
    if (phase !== 'result' || !resultId) return;
    const seq = Number(queue?.seq) || 0;
    if (seq && seq < resultQueueSeq) return;
    resultQueueSeq = Math.max(resultQueueSeq, seq);
    const job = (queue?.jobs || []).find((item) => String(item.meetingId) === String(resultId));
    if (!job) return;
    const label = getActivityChipLabel(job);
    if (label === 'Ready') status.textContent = 'Transcript ready. You can play the audio now.';
    else if (label === 'Failed' || label === 'Cancelled') status.textContent = 'Saved in History. Transcription has not completed.';
    else if (label === 'Queued') status.textContent = 'Transcription queued. You can play the audio now.';
    else if (label && label !== 'Unknown') status.textContent = `${label}. You can play the audio now.`;
  }
  if (typeof window.electronAPI.onTranscriptionQueueState === 'function') {
    registerCleanup(window.electronAPI.onTranscriptionQueueState((payload) => updateResultStatus(payload)));
  }
  if (typeof window.electronAPI.onImportAudioProgress === 'function') {
    registerCleanup(window.electronAPI.onImportAudioProgress((progress) => {
      if (phase !== 'preparing' && phase !== 'saving' && phase !== 'cancelling') return;
      if (progress.phase === 'saving') {
        phase = 'saving';
        setSpinnerVisible(true);
        setDismissDisabled(true);
        status.classList.remove('is-error');
        status.textContent = 'Saving to History…';
        cancel.disabled = true;
        byId('title').focus();
      }
    }));
  }
}

// ============================================================================
// Global Pinned Download Progress Indicator
// ============================================================================

function resolveDownloadsIndicatorModelLabel(modelId) {
  if (!modelId) return '';
  const models = aiAddonStatusSnapshot?.summaryLibrary?.models;
  if (Array.isArray(models)) {
    const found = models.find((item) => item && item.modelId === modelId);
    if (found && found.modelName) {
      return found.modelName;
    }
  }
  return '';
}

function setDownloadsIndicatorState(nextState) {
  if (!nextState) return;
  const previousSetup = getUntrackedParakeetSetup();
  downloadsIndicatorState = nextState;
  renderDownloadsIndicator();
  // Settings, the wizard and the Record banner only have this entry for an untracked setup. When it
  // ends they wait for the status check that follows, so they never show the old status in between.
  const setup = getUntrackedParakeetSetup();
  if (!setup || setup === previousSetup) return;
  renderTranscriptionEngineSettings();
  if (setup.operation !== previousSetup?.operation) {
    updateHomeAiAddonCTA(aiAddonStatusSnapshot);
    refreshCurrentMeetingAudioOnlyUI();
  }
}

function handleDownloadsIndicatorAiAddonProgress(progress) {
  if (typeof applyDownloadsIndicatorAiAddonProgress !== 'function') return;
  setDownloadsIndicatorState(applyDownloadsIndicatorAiAddonProgress(downloadsIndicatorState, progress, {
    resolveModelLabel: resolveDownloadsIndicatorModelLabel,
  }));
}

function handleDownloadsIndicatorParakeetProgress(event) {
  if (typeof applyDownloadsIndicatorParakeetProgress !== 'function') return;
  setDownloadsIndicatorState(applyDownloadsIndicatorParakeetProgress(downloadsIndicatorState, event));
}

function clearDownloadsIndicatorEntry(id) {
  if (typeof clearDownloadEntry !== 'function') return;
  downloadsIndicatorCustomCancelHandlers.delete(id);
  setDownloadsIndicatorState(clearDownloadEntry(downloadsIndicatorState, id));
}

// Call when the user starts a setup: a retry replaces its own pinned failure even if it fails
// again before the first progress event.
function beginDownloadsIndicatorAttempt(id, modelId = null) {
  if (typeof beginDownloadAttempt !== 'function') return;
  setDownloadsIndicatorState(beginDownloadAttempt(downloadsIndicatorState, id, { modelId }));
}

// Call after a removal that reports no terminal progress event of its own.
function clearResolvedDownloadFailures(source, modelId = null) {
  if (typeof clearResolvedFailures !== 'function') return;
  setDownloadsIndicatorState(clearResolvedFailures(downloadsIndicatorState, source, { modelId }));
}

function ensureDownloadsIndicatorError(id, message, modelId = null) {
  if (typeof markDownloadFailed !== 'function') return;
  const existing = downloadsIndicatorState?.entries?.[id];
  if (existing && existing.status === 'error') {
    return;
  }
  setDownloadsIndicatorState(markDownloadFailed(downloadsIndicatorState, id, {
    source: id,
    message,
    ...(modelId ? { modelId } : {}),
    resolveModelLabel: resolveDownloadsIndicatorModelLabel,
  }));
}

function upsertGlobalDownloadEntry(entry, { onCancel } = {}) {
  if (typeof upsertCustomDownloadEntry !== 'function' || !entry || !entry.id) return;
  const id = String(entry.id).trim();
  if (typeof onCancel === 'function') {
    downloadsIndicatorCustomCancelHandlers.set(id, onCancel);
  }
  const nextState = upsertCustomDownloadEntry(downloadsIndicatorState, entry);
  const nextEntry = nextState.entries[id];
  if (!nextEntry || nextEntry.status === 'error') {
    downloadsIndicatorCustomCancelHandlers.delete(id);
  }
  setDownloadsIndicatorState(nextState);
}

function removeGlobalDownloadEntry(id) {
  if (typeof removeCustomDownloadEntry !== 'function' || !id) return;
  downloadsIndicatorCustomCancelHandlers.delete(id);
  setDownloadsIndicatorState(removeCustomDownloadEntry(downloadsIndicatorState, id));
}

function navigateToDownloadSettings(target, downloadIdOrEntry = null) {
  closeDownloadsPopover({ restoreFocus: false });
  if (target === 'transcription') {
    activateTab('settings');
    const entry = downloadIdOrEntry && typeof downloadIdOrEntry === 'object'
      ? downloadIdOrEntry
      : (typeof downloadIdOrEntry === 'string' && downloadIdOrEntry
        ? downloadsIndicatorState?.entries?.[downloadIdOrEntry] || { id: downloadIdOrEntry }
        : null);
    const isQwenEntry = Boolean(
      entry && (
        entry.engine === 'qwen3-asr'
        || entry.source === 'qwen3-asr'
        || String(entry.id || '').startsWith('qwen3-asr')
      ),
    );
    if (typeof setSettingsTranscriptionTab === 'function') {
      if (isQwenEntry) {
        setSettingsTranscriptionTab('qwen3-asr');
      } else if (entry && (entry.source === 'parakeet' || entry.id === 'parakeet')) {
        setSettingsTranscriptionTab('parakeet');
      }
    }
    const section = document.getElementById('transcription-settings');
    if (section && typeof section.scrollIntoView === 'function') {
      section.scrollIntoView({ block: 'start', behavior: getPreferredScrollBehavior() });
    }
    return;
  }
  if (target === 'diarization') {
    openSettingsAtDiarizationAddon();
    return;
  }
  if (target === 'summary') {
    activateTab('settings');
    const card = document.getElementById('summary-addon-card') || document.getElementById('ai-addons-settings');
    if (card && typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({ block: 'start', behavior: getPreferredScrollBehavior() });
    }
    return;
  }
  openSettingsAtAiAddons();
}

async function cancelDownloadFromIndicator(id) {
  const entry = downloadsIndicatorState?.entries?.[id];
  if (!entry || entry.status !== 'active' || !entry.cancellable) {
    return;
  }

  if (typeof markDownloadCancelling === 'function') {
    setDownloadsIndicatorState(markDownloadCancelling(downloadsIndicatorState, id));
  }

  try {
    if (entry.source === 'parakeet') {
      if (parakeetEngineSettingsBusy && ['install', 'repair', 'validate'].includes(parakeetEngineOperation)) {
        await cancelParakeetSetup();
      } else if (entry.operationId && typeof window.electronAPI?.cancelTranscriptionEngineSetup === 'function') {
        await window.electronAPI.cancelTranscriptionEngineSetup(
          buildSetupCancellationOptions(entry.operationId),
        );
      } else {
        await hydrateActiveDownloadsIndicator();
      }
      return;
    }

    if (entry.source === 'qwen3-asr' || entry.engine === 'qwen3-asr' || String(entry.id || '').startsWith('qwen3-asr')) {
      const opId = entry.operationId || (typeof qwenSetupOperationId !== 'undefined' ? qwenSetupOperationId : null);
      if (typeof qwenSetupCancelRequested !== 'undefined') {
        qwenSetupCancelRequested = true;
      }
      if (opId && typeof window.electronAPI?.cancelTranscriptionEngineSetup === 'function') {
        if (typeof qwenSetupCancelSent !== 'undefined') {
          qwenSetupCancelSent = true;
        }
        await window.electronAPI.cancelTranscriptionEngineSetup({
          engine: 'qwen3-asr',
          operationId: opId,
        });
      } else if (typeof qwenEngineSettingsBusy !== 'undefined' && qwenEngineSettingsBusy && typeof cancelQwen3AsrSetup === 'function') {
        await cancelQwen3AsrSetup();
      } else {
        await hydrateActiveDownloadsIndicator();
      }
      return;
    }

    if (entry.source === 'diarization') {
      const previousMessage = aiAddonDownloadState.diarization?.message || '';
      if (typeof setAiAddonProgressState === 'function') {
        setAiAddonProgressState('diarization', { cancelling: true, message: 'Cancelling and cleaning up partial files…' });
      }
      const result = typeof window.electronAPI?.cancelDiarizationSetup === 'function'
        ? await window.electronAPI.cancelDiarizationSetup()
        : null;
      if (!result || !result.canceled) {
        if (typeof setAiAddonProgressState === 'function' && aiAddonDownloadState.diarization?.cancelling) {
          setAiAddonProgressState('diarization', { cancelling: false, message: previousMessage });
        }
        await hydrateActiveDownloadsIndicator();
      }
      return;
    }

    if (entry.source === 'summary') {
      const previousMessage = aiAddonDownloadState.summary?.message || '';
      if (typeof setAiAddonProgressState === 'function') {
        setAiAddonProgressState('summary', { cancelling: true, message: 'Cancelling and cleaning up partial files…' });
      }
      const result = typeof window.electronAPI?.cancelSummaryModelSetup === 'function'
        ? await window.electronAPI.cancelSummaryModelSetup()
        : null;
      if (!result || !result.canceled) {
        if (typeof setAiAddonProgressState === 'function' && aiAddonDownloadState.summary?.cancelling) {
          setAiAddonProgressState('summary', { cancelling: false, message: previousMessage });
        }
        await hydrateActiveDownloadsIndicator();
      }
      return;
    }

    const customHandler = downloadsIndicatorCustomCancelHandlers.get(id);
    if (typeof customHandler === 'function') {
      await customHandler(entry);
    }
  } catch (error) {
    addLog(`Could not cancel download: ${error.message || error}`, 'error');
    await hydrateActiveDownloadsIndicator();
  }
}

function openDownloadsPopover() {
  const trigger = document.getElementById('downloads-indicator-trigger');
  const popover = document.getElementById('downloads-indicator-popover');
  if (!trigger || !popover) return;
  downloadsIndicatorPopoverOpen = true;
  popover.hidden = false;
  trigger.setAttribute('aria-expanded', 'true');
  const firstAction = popover.querySelector('button:not([disabled])');
  if (firstAction && typeof firstAction.focus === 'function') {
    firstAction.focus();
  }
}

function closeDownloadsPopover({ restoreFocus = false } = {}) {
  const trigger = document.getElementById('downloads-indicator-trigger');
  const popover = document.getElementById('downloads-indicator-popover');
  const wasOpen = downloadsIndicatorPopoverOpen;
  downloadsIndicatorPopoverOpen = false;
  if (popover) {
    popover.hidden = true;
  }
  if (trigger) {
    trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus && wasOpen && !trigger.closest('[hidden]') && typeof trigger.focus === 'function') {
      trigger.focus();
    }
  }
}

function dismissDownloadFailure(id) {
  if (downloadsIndicatorState?.entries?.[id]?.status !== 'error') return;
  clearDownloadsIndicatorEntry(id);
  // The focused row is gone; keep keyboard users inside the popover while other rows remain.
  if (downloadsIndicatorPopoverOpen) {
    const nextFocus = document.querySelector('#downloads-popover-list [data-download-action="dismiss"]')
      || document.getElementById('downloads-popover-close');
    nextFocus?.focus?.();
  }
}

function createDownloadsItemNode(item) {
  const row = document.createElement('div');
  row.className = 'downloads-item';
  row.dataset.downloadId = item.id;

  const top = document.createElement('div');
  top.className = 'downloads-item-top';

  const labelEl = document.createElement('span');
  labelEl.className = 'downloads-item-label';
  top.appendChild(labelEl);

  const statusEl = document.createElement('span');
  statusEl.className = 'downloads-item-status';
  top.appendChild(statusEl);
  row.appendChild(top);

  const barEl = document.createElement('div');
  barEl.className = 'downloads-item-bar';
  barEl.setAttribute('aria-hidden', 'true');
  const barFillEl = document.createElement('span');
  barFillEl.className = 'downloads-item-bar-fill';
  barEl.appendChild(barFillEl);
  row.appendChild(barEl);

  const detailEl = document.createElement('div');
  detailEl.className = 'downloads-item-detail';
  detailEl.setAttribute('aria-live', 'polite');
  row.appendChild(detailEl);

  const actionsEl = document.createElement('div');
  actionsEl.className = 'downloads-item-actions';

  const settingsBtn = document.createElement('button');
  settingsBtn.type = 'button';
  settingsBtn.className = 'btn btn-small downloads-item-btn downloads-item-link-btn';
  settingsBtn.dataset.downloadAction = 'settings';
  settingsBtn.textContent = 'View in Settings';
  actionsEl.appendChild(settingsBtn);

  const primaryBtn = document.createElement('button');
  primaryBtn.type = 'button';
  primaryBtn.className = 'btn btn-secondary btn-small downloads-item-btn';
  actionsEl.appendChild(primaryBtn);

  row.appendChild(actionsEl);
  return row;
}

function updateDownloadsItemNode(row, item) {
  row.classList.toggle('is-error', Boolean(item.isError));
  row.classList.toggle('is-cancelling', Boolean(item.isCancelling));

  const labelEl = row.querySelector('.downloads-item-label');
  if (labelEl) {
    labelEl.textContent = item.label;
    labelEl.title = item.label;
  }

  const statusEl = row.querySelector('.downloads-item-status');
  if (statusEl) {
    if (item.isError) {
      statusEl.textContent = 'Failed';
    } else if (item.isCancelling) {
      statusEl.textContent = 'Cancelling…';
    } else {
      statusEl.textContent = item.percentLabel || '';
    }
  }

  const barEl = row.querySelector('.downloads-item-bar');
  const barFillEl = row.querySelector('.downloads-item-bar-fill');
  if (barEl && barFillEl) {
    barEl.hidden = Boolean(item.isError);
    barFillEl.classList.toggle('is-indeterminate', Boolean(item.indeterminate));
    barFillEl.style.width = item.indeterminate || item.percent == null ? '' : `${item.percent}%`;
  }

  const detailEl = row.querySelector('.downloads-item-detail');
  if (detailEl) {
    detailEl.textContent = item.detailText;
  }

  const settingsBtn = row.querySelector('[data-download-action="settings"]');
  if (settingsBtn) {
    settingsBtn.dataset.downloadTarget = item.settingsTarget || 'ai-addons';
    settingsBtn.dataset.downloadId = item.id;
  }

  const primaryBtn = row.querySelector('.downloads-item-actions > button:last-child');
  if (primaryBtn) {
    primaryBtn.dataset.downloadId = item.id;
    if (item.isError) {
      primaryBtn.dataset.downloadAction = 'dismiss';
      primaryBtn.textContent = 'Dismiss';
      primaryBtn.disabled = false;
      primaryBtn.hidden = false;
    } else if (item.isCancelling) {
      primaryBtn.dataset.downloadAction = 'cancel';
      primaryBtn.textContent = 'Cancelling…';
      primaryBtn.disabled = true;
      primaryBtn.hidden = false;
    } else if (item.canCancel) {
      primaryBtn.dataset.downloadAction = 'cancel';
      primaryBtn.textContent = 'Cancel';
      primaryBtn.disabled = false;
      primaryBtn.hidden = false;
    } else {
      primaryBtn.dataset.downloadAction = '';
      primaryBtn.hidden = true;
    }
  }
}

function renderDownloadsIndicator() {
  const container = document.getElementById('downloads-indicator');
  if (!container || typeof buildDownloadsIndicatorView !== 'function') return;

  const view = buildDownloadsIndicatorView(downloadsIndicatorState, {
    formatCompactBytes: typeof formatCompactBytesForProgress === 'function' ? formatCompactBytesForProgress : undefined,
    formatSpeed: typeof formatSpeedForProgress === 'function' ? formatSpeedForProgress : undefined,
    formatEta: typeof formatEtaForProgress === 'function' ? formatEtaForProgress : undefined,
  });

  const trigger = document.getElementById('downloads-indicator-trigger');
  const labelEl = document.getElementById('downloads-indicator-label');
  const barEl = document.getElementById('downloads-indicator-bar');
  const barFillEl = document.getElementById('downloads-indicator-bar-fill');
  const failedEl = document.getElementById('downloads-indicator-failed');
  const summaryEl = document.getElementById('downloads-popover-summary');
  const listEl = document.getElementById('downloads-popover-list');

  const hadFocus = container.contains(document.activeElement);
  container.hidden = !view.visible;

  if (!view.visible) {
    if (downloadsIndicatorPopoverOpen) {
      closeDownloadsPopover({ restoreFocus: false });
    }
    // The indicator is gone with its last download. The open page's rail button is always there.
    if (hadFocus) {
      document.querySelector('.icon-rail .rail-btn.active')?.focus();
    }
    if (listEl && listEl.childNodes.length > 0) {
      listEl.replaceChildren();
    }
    return;
  }

  if (trigger) {
    trigger.classList.toggle('has-errors-only', view.activeCount === 0 && view.errorCount > 0);
    trigger.setAttribute('aria-label', view.pillAriaLabel);
  }
  if (labelEl) {
    labelEl.textContent = view.pillLabel;
  }
  if (barEl && barFillEl) {
    const showBar = view.activeCount > 0;
    barEl.hidden = !showBar;
    barFillEl.classList.toggle('is-indeterminate', Boolean(view.indeterminate));
    barFillEl.style.width = view.indeterminate || view.overallPercent == null ? '' : `${view.overallPercent}%`;
  }
  if (failedEl) {
    failedEl.textContent = view.pillFailedLabel;
    failedEl.hidden = !view.pillFailedLabel;
  }
  if (summaryEl) {
    summaryEl.textContent = view.popoverSummary;
  }
  if (listEl) {
    // Reuse existing row elements by ID so keyboard focus stays intact during live updates.
    const existingById = new Map();
    for (const child of Array.from(listEl.children)) {
      const id = child.dataset?.downloadId;
      if (id) existingById.set(id, child);
    }

    const activeIds = new Set(view.items.map((item) => item.id));
    for (const [id, node] of existingById.entries()) {
      if (!activeIds.has(id)) {
        node.remove();
        existingById.delete(id);
      }
    }

    view.items.forEach((item, index) => {
      let row = existingById.get(item.id);
      if (!row) {
        row = createDownloadsItemNode(item);
      }
      updateDownloadsItemNode(row, item);
      const currentAtIndex = listEl.children[index];
      if (currentAtIndex !== row) {
        listEl.insertBefore(row, currentAtIndex || null);
      }
    });
    // A row that finished or lost its button must not drop focus out of the open popover.
    if (hadFocus && downloadsIndicatorPopoverOpen && !container.contains(document.activeElement)) {
      document.getElementById('downloads-popover-close')?.focus();
    }
  }
}

async function hydrateActiveDownloadsIndicator() {
  if (typeof window.electronAPI?.getActiveDownloadsState !== 'function'
      || typeof hydrateActiveDownloadsSnapshot !== 'function') {
    return;
  }
  try {
    const snapshot = await window.electronAPI.getActiveDownloadsState();
    const wasUntracked = Boolean(getUntrackedParakeetSetup());
    const wasHydratedQwen = Boolean(
      typeof qwenEngineSettingsBusy !== 'undefined'
      && qwenEngineSettingsBusy
      && (typeof qwenSetupOwnedByRenderer === 'undefined' || !qwenSetupOwnedByRenderer)
      && downloadsIndicatorState?.entries
      && Object.values(downloadsIndicatorState.entries).some(
        (entry) => entry && (entry.source === 'qwen3-asr' || entry.engine === 'qwen3-asr') && entry.status !== 'error',
      ),
    );
    const nextState = hydrateActiveDownloadsSnapshot(downloadsIndicatorState, snapshot, {
      resolveModelLabel: resolveDownloadsIndicatorModelLabel,
    });
    const qwenEntry = Object.values(nextState.entries || {}).find(
      (entry) => entry
        && (entry.source === 'qwen3-asr' || entry.engine === 'qwen3-asr')
        && (entry.status === 'active' || entry.status === 'cancelling'),
    ) || null;
    if (qwenEntry && typeof qwenEngineSettingsBusy !== 'undefined') {
      if (qwenEntry.operationId) qwenSetupOperationId = qwenEntry.operationId;
      if (qwenEntry.modelId) qwenEngineOperationModelId = qwenEntry.modelId;
      qwenEngineOperation = qwenEntry.operation || 'install';
      qwenEngineSettingsBusy = true;
      qwenSetupCancelRequested = qwenEntry.status === 'cancelling';
      qwenSetupProgress = {
        phase: qwenEntry.phase || 'downloading',
        percent: qwenEntry.percent,
        downloadedBytes: qwenEntry.downloadedBytes,
        totalBytes: qwenEntry.totalBytes,
        speedBytesPerSec: qwenEntry.speedBytesPerSec,
        etaSeconds: qwenEntry.etaSeconds,
        message: qwenEntry.message,
      };
    }
    setDownloadsIndicatorState(nextState);
    // The setup ended without a final event, so ask for its outcome.
    if (wasUntracked && !getUntrackedParakeetSetup()) await refreshTranscriptionEngineStatus();
    if (wasHydratedQwen && !qwenEntry && typeof qwenEngineSettingsBusy !== 'undefined') {
      qwenEngineSettingsBusy = false;
      qwenEngineOperation = null;
      qwenEngineOperationModelId = '';
      qwenSetupOperationId = null;
      qwenSetupCancelRequested = false;
      qwenSetupCancelSent = false;
      qwenSetupProgress = null;
      if (typeof refreshQwen3AsrEngineStatus === 'function') {
        await refreshQwen3AsrEngineStatus();
      }
    }
  } catch (error) {
    console.warn('Could not load active downloads state:', error);
  }
}

function setupDownloadsIndicator() {
  if (downloadsIndicatorBound) return;
  downloadsIndicatorBound = true;

  ensureParakeetSetupProgressListener();

  const trigger = document.getElementById('downloads-indicator-trigger');
  const popover = document.getElementById('downloads-indicator-popover');
  const closeBtn = document.getElementById('downloads-popover-close');
  const listEl = document.getElementById('downloads-popover-list');

  if (trigger && popover) {
    trigger.addEventListener('click', () => {
      if (downloadsIndicatorPopoverOpen) {
        closeDownloadsPopover({ restoreFocus: true });
      } else {
        openDownloadsPopover();
      }
    });

    trigger.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && downloadsIndicatorPopoverOpen) {
        event.preventDefault();
        closeDownloadsPopover({ restoreFocus: true });
      }
    });
  }

  if (closeBtn) {
    closeBtn.addEventListener('click', () => {
      closeDownloadsPopover({ restoreFocus: true });
    });
  }

  if (listEl) {
    listEl.addEventListener('click', (event) => {
      const actionBtn = event.target?.closest?.('[data-download-action]');
      if (!actionBtn || actionBtn.disabled) return;
      const action = actionBtn.dataset.downloadAction;
      const id = actionBtn.dataset.downloadId || '';
      if (action === 'cancel' && id) {
        void cancelDownloadFromIndicator(id);
      } else if (action === 'dismiss' && id) {
        dismissDownloadFailure(id);
      } else if (action === 'settings') {
        navigateToDownloadSettings(actionBtn.dataset.downloadTarget || 'ai-addons', id);
      }
    });
  }

  const handleDocumentKeydown = (event) => {
    if (event.key === 'Escape' && downloadsIndicatorPopoverOpen) {
      event.preventDefault();
      closeDownloadsPopover({ restoreFocus: true });
    }
  };

  const handleDocumentPointerDown = (event) => {
    if (!downloadsIndicatorPopoverOpen) return;
    if (popover?.contains(event.target) || trigger?.contains(event.target)) {
      return;
    }
    closeDownloadsPopover({ restoreFocus: false });
  };

  document.addEventListener('keydown', handleDocumentKeydown);
  document.addEventListener('pointerdown', handleDocumentPointerDown);
  registerCleanup(() => {
    document.removeEventListener('keydown', handleDocumentKeydown);
    document.removeEventListener('pointerdown', handleDocumentPointerDown);
  });

  // Expose clean extension hook for multi-step setup/migration flows (e.g. CUDA 12 -> 13 migration).
  window.avanevisDownloadsIndicator = {
    upsertEntry: upsertGlobalDownloadEntry,
    removeEntry: removeGlobalDownloadEntry,
    hydrate: hydrateActiveDownloadsIndicator,
  };

  renderDownloadsIndicator();
  void hydrateActiveDownloadsIndicator();
}

// ============================================================================
// Left-Rail Grounded Chat Workspace
// ============================================================================

const chatState = {
  listenersBound: false,
  threads: [],
  activeThread: null,
  pendingModelId: null,
  resettingRemovedModelThreadId: null,
  pendingScope: { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] },
  eligibility: null,
  modelState: { status: 'unloaded', modelId: null, modelName: null },
  sending: false,
  scopeUpdatePending: false,
  optimisticQuestion: null,
  streamingDraft: '',
  progress: null,
  editingThreadId: null,
  threadFilter: '',
  scopeFilter: '',
  scopeDraft: null,
  showAllScopeTags: false,
  popoverOpen: false,
  navigation: 0,
  listRequest: 0,
  draftKey: 'new:0',
  nextDraft: 0,
  newDraftKey: 'new:0',
  drafts: new Map(),
  sendingKey: null,
};

function saveChatDraft() {
  const input = document.getElementById('chat-input');
  if (input) chatState.drafts.set(chatState.draftKey, input.value);
}

function switchChatDraft(key) {
  saveChatDraft();
  chatState.draftKey = key;
  const input = document.getElementById('chat-input');
  if (input) input.value = chatState.drafts.get(key) || '';
  autoResizeChatInput();
}

function chatThreadDetailPending() {
  return chatState.draftKey.startsWith('thread:')
    && chatState.draftKey !== `thread:${chatState.activeThread?.id}`;
}

function chatSendVisible() {
  return chatState.sending && chatState.sendingKey === chatState.draftKey;
}

function syncChatProgressBanner() {
  const progressBanner = document.getElementById('chat-progress-banner');
  const progressText = document.getElementById('chat-progress-text');
  if (!progressBanner || !progressText) return;
  const showBanner = shouldShowChatProgressBanner({
    sendVisible: chatSendVisible(),
    streamingDraft: chatState.streamingDraft,
    progress: chatState.progress,
  });
  progressBanner.hidden = !showBanner;
  if (showBanner) {
    progressText.textContent = (chatState.progress && chatState.progress.message)
      || 'Searching your transcripts…';
  }
}

function getCurrentChatScope() {
  return (chatState.activeThread && chatState.activeThread.scope)
    || chatState.pendingScope
    || { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
}

function getMeetingsMapById() {
  const map = new Map();
  for (const m of Array.isArray(meetings) ? meetings : []) {
    if (m && m.id != null) {
      map.set(String(m.id), m);
    }
  }
  return map;
}

function autoResizeChatInput() {
  const input = document.getElementById('chat-input');
  if (!input) return;
  input.style.height = 'auto';
  input.style.height = `${Math.min(160, Math.max(34, input.scrollHeight))}px`;
}

function renderChatModelPill() {
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  const pill = document.getElementById('chat-model-pill');
  const label = document.getElementById('chat-model-pill-label');
  const unloadBtn = document.getElementById('chat-unload-model-btn');
  if (!pill || !label || !unloadBtn) return;

  const view = buildModelMemoryPillView(chatState.modelState);
  pill.dataset.state = view.status;
  label.textContent = view.label;
  unloadBtn.hidden = !view.showUnload;
  unloadBtn.disabled = view.busy;
}

function isChatModelEligible(library = summaryLibrary()) {
  if (chatState.resettingRemovedModelThreadId && chatState.activeThread?.id === chatState.resettingRemovedModelThreadId) return false;
  if (!library) return chatState.eligibility?.eligible !== false;
  const selectedModelId = (chatState.activeThread ? chatState.activeThread.modelId : chatState.pendingModelId) || library.defaultModelId;
  return usableSummaryModels(library).some((model) => model.modelId === selectedModelId);
}

function renderChatOnboardingAndComposer() {
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  const onboarding = document.getElementById('chat-onboarding-card');
  const onboardingTitle = document.getElementById('chat-onboarding-title');
  const reasonEl = document.getElementById('chat-onboarding-reason');
  const onboardingActions = document.getElementById('chat-onboarding-actions');
  const openSettingsBtn = document.getElementById('chat-open-ai-settings-btn');
  const dismissBtn = document.getElementById('chat-onboarding-dismiss-btn');
  const composerDock = document.getElementById('chat-composer-dock')
    || (typeof document.querySelector === 'function' ? document.querySelector('.chat-composer-dock') : null);
  const sendBtn = document.getElementById('chat-send-btn');
  const input = document.getElementById('chat-input');
  const headerTitle = document.getElementById('chat-thread-title');
  const headerScope = document.getElementById('chat-header-scope');
  const scopeBtn = document.getElementById('chat-scope-btn');
  const scopeLabel = document.getElementById('chat-scope-btn-label');
  const emptyKicker = document.getElementById('chat-empty-kicker');
  const emptyHeading = document.getElementById('chat-empty-heading');
  const emptySubtitle = document.getElementById('chat-empty-subtitle');

  renderChatModelChoice();
  const library = summaryLibrary();
  const selectedModelId = (chatState.activeThread ? chatState.activeThread.modelId : chatState.pendingModelId) || library?.defaultModelId;
  const resettingRemovedOverride = Boolean(
    library
    && chatState.resettingRemovedModelThreadId
    && chatState.activeThread?.id === chatState.resettingRemovedModelThreadId
    && usableSummaryModels(library).some((model) => model.modelId === library.defaultModelId),
  );
  const eligible = isChatModelEligible(library);
  const currentScope = getCurrentChatScope();
  const isGeneralMode = currentScope.type === 'none';

  const hardwareContext = typeof getSummaryHardwareContext === 'function'
    ? getSummaryHardwareContext(typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null)
    : { summary: null, summaryLibrary: library };
  const dismissed = typeof isSummarySetupPromptsDismissed === 'function' && isSummarySetupPromptsDismissed();
  const emptyStateView = typeof buildChatEmptyStateView === 'function'
    ? buildChatEmptyStateView({
      eligible,
      resettingRemovedOverride,
      ...hardwareContext,
      summaryLibrary: library || hardwareContext.summaryLibrary,
      selectedModelId,
      eligibilityReason: chatState.eligibility?.reason || '',
      dismissed,
    })
    : {
      showCard: typeof shouldShowChatOnboardingPrompt === 'function'
        ? shouldShowChatOnboardingPrompt({
          eligible,
          resettingRemovedOverride,
          ...hardwareContext,
          summaryLibrary: library || hardwareContext.summaryLibrary,
          dismissed,
        })
        : (!eligible && !resettingRemovedOverride),
      composerDisabled: !eligible || resettingRemovedOverride,
      hardwareSupported: true,
      isUnsupportedHardware: false,
      isBrokenInstall: false,
      showSetupButton: !eligible && !resettingRemovedOverride,
      showSearchButton: false,
      title: 'Set up Summaries & Chat',
      reason: `${chatState.eligibility?.reason || 'Choose a Summaries & Chat model in Settings > AI Add-ons.'} You can still search transcripts in History.`,
      buttonLabel: 'Set up Summaries & Chat',
      inputPlaceholder: 'Set up Summaries & Chat first',
    };

  if (onboarding) {
    onboarding.hidden = !emptyStateView.showCard;
    onboarding.classList?.toggle('is-unsupported', Boolean(emptyStateView.showCard && emptyStateView.isUnsupportedHardware));
    onboarding.classList?.toggle('is-error', Boolean(emptyStateView.showCard && emptyStateView.isBrokenInstall));
  }
  if (onboardingTitle && emptyStateView.title) {
    onboardingTitle.textContent = emptyStateView.title;
  }
  if (reasonEl && emptyStateView.reason) {
    reasonEl.textContent = emptyStateView.reason;
  }
  if (openSettingsBtn) {
    openSettingsBtn.hidden = !emptyStateView.showSetupButton;
    if (emptyStateView.buttonLabel) {
      openSettingsBtn.textContent = emptyStateView.buttonLabel;
    }
  }
  const searchHistoryBtn = document.getElementById('chat-search-history-btn');
  if (searchHistoryBtn) {
    searchHistoryBtn.hidden = !emptyStateView.showSearchButton;
  }
  const newChatBtn = document.getElementById('chat-new-thread-btn');
  if (newChatBtn) {
    const unsupported = Boolean(emptyStateView.isUnsupportedHardware);
    newChatBtn.disabled = unsupported;
    newChatBtn.title = unsupported ? emptyStateView.title : '';
    newChatBtn.classList.toggle('btn-primary', !unsupported);
    newChatBtn.classList.toggle('btn-secondary', unsupported);
  }
  if (dismissBtn) {
    dismissBtn.hidden = true;
  }
  if (onboardingActions) {
    onboardingActions.hidden = !emptyStateView.showSetupButton && !emptyStateView.showSearchButton;
  }

  const composerDisabled = Boolean(!chatState.sending && emptyStateView.composerDisabled);
  if (composerDock) {
    composerDock.classList?.toggle('is-disabled', composerDisabled);
    if (typeof composerDock.setAttribute === 'function') {
      composerDock.setAttribute('aria-disabled', composerDisabled ? 'true' : 'false');
    }
  }
  if (composerDisabled && chatState.popoverOpen && typeof toggleChatScopePopover === 'function') {
    toggleChatScopePopover(false);
  }

  const hasRecordings = typeof meetings !== 'undefined' && Array.isArray(meetings) && meetings.length > 0;
  for (const starter of document.getElementById('chat-starter-prompts')?.children || []) {
    const emptyAction = starter.dataset?.emptyAction;
    if (emptyAction === 'import' || emptyAction === 'record') {
      starter.disabled = false;
    } else if (emptyAction === 'general') {
      starter.disabled = !eligible || chatState.scopeUpdatePending || chatThreadDetailPending();
    } else {
      starter.disabled = !eligible || (!isGeneralMode && !hasRecordings)
        || chatState.scopeUpdatePending || chatThreadDetailPending();
    }
  }

  const scopeText = formatChatScopeLabel(
    currentScope,
    getMeetingsMapById(),
    (slug) => getTagMeta(slug)?.label || slug,
  );
  if (headerTitle) {
    headerTitle.textContent = chatState.activeThread
      ? chatState.activeThread.title
      : (isGeneralMode ? 'New chat' : 'Ask your recordings');
  }
  if (headerScope) {
    headerScope.hidden = !isGeneralMode;
    headerScope.textContent = isGeneralMode ? 'General chat' : scopeText;
    headerScope.classList.toggle('is-general-mode', isGeneralMode);
  }
  if (scopeBtn) {
    scopeBtn.classList.toggle('is-general-mode', isGeneralMode);
    scopeBtn.disabled = composerDisabled || chatState.sending || chatState.scopeUpdatePending || chatThreadDetailPending();
  }
  if (scopeLabel) {
    scopeLabel.textContent = scopeText;
  }
  if (emptyKicker) {
    emptyKicker.textContent = isGeneralMode
      ? 'Local only · No recordings attached'
      : 'Local only · Linked to timestamps';
  }
  if (emptyHeading) {
    emptyHeading.textContent = isGeneralMode
      ? 'General chat'
      : (hasRecordings ? 'Ask about your recordings' : 'No recordings yet');
  }
  if (emptySubtitle) {
    emptySubtitle.textContent = isGeneralMode
      ? 'Answers come from the model on this device, without your recordings or citations. Change the scope to ask about your transcripts.'
      : (hasRecordings
        ? 'Answers use only your saved transcripts and link to timestamps. The model runs on this device, and you can unload it to free memory.'
        : 'Record or import audio to ask questions about it.');
  }

  if (sendBtn) {
    if (chatState.sending) {
      sendBtn.textContent = 'Stop';
      sendBtn.classList.remove('btn-primary');
      sendBtn.classList.add('btn-danger');
      sendBtn.disabled = false;
    } else {
      const hasInput = !input || (typeof canSendChatInput === 'function'
        ? canSendChatInput(input.value)
        : String(input.value || '').trim().length > 0);
      sendBtn.textContent = 'Send';
      sendBtn.classList.remove('btn-danger');
      sendBtn.classList.add('btn-primary');
      sendBtn.disabled = composerDisabled || !eligible || !hasInput || chatState.scopeUpdatePending || chatThreadDetailPending();
    }
  }
  if (input) {
    input.disabled = composerDisabled;
    input.placeholder = composerDisabled
      ? (emptyStateView.inputPlaceholder || 'Set up Summaries & Chat first')
      : (isGeneralMode ? 'Ask anything (no recordings attached)…' : 'Ask a question…');
    input.setAttribute(
      'aria-label',
      composerDisabled
        ? (emptyStateView.inputPlaceholder || 'Set up Summaries & Chat first')
        : (isGeneralMode ? 'Ask a general question without recordings' : 'Ask a question about your recordings'),
    );
  }
}

function createChatSvgIcon(kind, size = 14) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', kind === 'chevron-right' ? '0 0 16 16' : '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const add = (tag, attrs) => {
    const el = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    svg.appendChild(el);
  };
  if (kind === 'pencil') {
    add('path', { d: 'M12 20h9' });
    add('path', { d: 'M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z' });
  } else if (kind === 'trash') {
    add('polyline', { points: '3 6 5 6 21 6' });
    add('path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' });
    add('path', { d: 'M10 11v6' });
    add('path', { d: 'M14 11v6' });
    add('path', { d: 'M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2' });
  } else if (kind === 'copy') {
    add('rect', { x: '9', y: '9', width: '13', height: '13', rx: '2', ry: '2' });
    add('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' });
  } else if (kind === 'check') {
    add('polyline', { points: '20 6 9 17 4 12' });
  } else if (kind === 'chevron-right') {
    svg.setAttribute('class', 'chat-sources-chevron');
    add('path', { d: 'M6 4l4 4-4 4' });
  }
  return svg;
}

function extractChatAnswerCopyText(proseEl, msg) {
  const formatted = typeof formatAssistantAnswerCopyText === 'function'
    ? formatAssistantAnswerCopyText(msg?.content || '', msg?.citations || [])
    : String(msg?.content || '').trim();
  if (formatted) return formatted;
  if (proseEl && typeof proseEl.cloneNode === 'function') {
    const clone = proseEl.cloneNode(true);
    for (const el of clone.querySelectorAll('.chat-code-header, .chat-code-copy-btn')) {
      el.remove();
    }
    for (const pill of clone.querySelectorAll('.chat-citation-pill')) {
      const label = String(pill.textContent || '').trim();
      pill.replaceWith(document.createTextNode(label ? ` [${label}]` : ''));
    }
    const blockTags = new Set(['P', 'LI', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'TR', 'DIV']);
    const parts = [];
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        parts.push(String(node.nodeValue || ''));
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'BR') {
        parts.push('\n');
        return;
      }
      const isBlock = blockTags.has(tag);
      if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
        parts.push('\n');
      }
      for (const child of node.childNodes || []) {
        walk(child);
      }
      if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith('\n')) {
        parts.push('\n');
      }
    };
    walk(clone);
    const text = parts.join('').replace(/\n{3,}/g, '\n\n').trim();
    if (text) return text;
  }
  return '';
}

function renderChatThreadSidebar() {
  const container = document.getElementById('chat-thread-list');
  if (!container) return;
  const hadFocusInsideList = Boolean(document.activeElement && container.contains(document.activeElement));
  const restoreDrawerFocusIfNeeded = () => {
    if (!hadFocusInsideList || chatState.editingThreadId) return;
    const sidebar = document.getElementById('chat-sidebar');
    if (!sidebar || sidebar.contains(document.activeElement)) return;
    const tab = document.getElementById('chat-tab');
    const drawerOpen = Boolean(tab && tab.classList.contains('is-sidebar-drawer-open'));
    if (!drawerOpen && document.activeElement && document.activeElement !== document.body) return;
    const target = container.querySelector('.chat-thread-item.is-active .chat-thread-select-btn')
      || container.querySelector('.chat-thread-select-btn')
      || document.querySelector('#chat-new-thread-btn:not(:disabled)')
      || document.getElementById('chat-thread-search');
    target?.focus();
  };
  clearElement(container);

  const filtered = filterChatThreads(chatState.threads, chatState.threadFilter);
  if (filtered.length === 0) {
    setPlaceholder(
      container,
      chatState.threads.length === 0 ? 'No conversations yet' : 'No matching conversations',
    );
    restoreDrawerFocusIfNeeded();
    return;
  }

  const meetingsById = getMeetingsMapById();
  const groups = groupThreadsByRecency(filtered);
  for (const group of groups) {
    const groupEl = document.createElement('div');
    groupEl.className = 'chat-thread-group';

    const labelEl = document.createElement('div');
    labelEl.className = 'chat-thread-group-label';
    labelEl.textContent = group.label;
    groupEl.appendChild(labelEl);

    const itemsWrap = document.createElement('div');
    itemsWrap.className = 'chat-thread-group-items';

    for (const thread of group.threads) {
      const row = document.createElement('div');
      row.className = 'chat-thread-item';
      row.setAttribute('role', 'listitem');
      if (chatState.activeThread && chatState.activeThread.id === thread.id) {
        row.classList.add('is-active');
      }

      if (chatState.editingThreadId === thread.id) {
        const form = document.createElement('form');
        form.className = 'chat-thread-rename-form';
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'chat-thread-rename-input';
        input.maxLength = 120;
        input.value = thread.title || '';
        input.setAttribute('aria-label', 'Rename chat thread');

        let cancelled = false;
        let submitted = false;
        const commitRename = async () => {
          if (cancelled || submitted) return;
          const nextTitle = input.value.trim();
          chatState.editingThreadId = null;
          if (!nextTitle || nextTitle === thread.title) {
            renderChatThreadSidebar();
            return;
          }
          submitted = true;
          try {
            const navigation = chatState.navigation;
            await window.electronAPI.renameChatThread(thread.id, nextTitle);
            await refreshChatThreadList({ selectThreadId: navigation === chatState.navigation && chatState.activeThread?.id === thread.id ? thread.id : null });
          } catch (error) {
            showAppToast(`Could not rename chat: ${error.message}`, 'error');
            renderChatThreadSidebar();
          }
        };

        form.addEventListener('submit', (e) => {
          e.preventDefault();
          void commitRename();
        });
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            cancelled = true;
            chatState.editingThreadId = null;
            renderChatThreadSidebar();
          }
        });
        input.addEventListener('blur', () => {
          void commitRename();
        });

        form.appendChild(input);
        row.appendChild(form);
        itemsWrap.appendChild(row);
        requestAnimationFrame(() => {
          input.focus();
          input.select();
        });
        continue;
      }

      const selectBtn = document.createElement('button');
      selectBtn.type = 'button';
      selectBtn.className = 'chat-thread-select-btn';
      selectBtn.addEventListener('click', () => {
        void selectChatThread(thread.id);
      });

      const titleEl = document.createElement('span');
      titleEl.className = 'chat-thread-item-title';
      titleEl.textContent = thread.title || 'New chat';

      const scopeEl = document.createElement('span');
      scopeEl.className = 'chat-thread-item-scope';
      scopeEl.textContent = formatChatScopeLabel(
        thread.scope,
        meetingsById,
        (slug) => getTagMeta(slug)?.label || slug,
      );

      selectBtn.append(titleEl, scopeEl);

      const actions = document.createElement('div');
      actions.className = 'chat-thread-item-actions';

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'chat-thread-action-btn';
      renameBtn.title = 'Rename chat';
      renameBtn.setAttribute('aria-label', `Rename ${thread.title || 'chat'}`);
      renameBtn.appendChild(createChatSvgIcon('pencil', 14));
      renameBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        chatState.editingThreadId = thread.id;
        renderChatThreadSidebar();
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'chat-thread-action-btn is-danger';
      delBtn.title = 'Delete chat';
      delBtn.setAttribute('aria-label', `Delete ${thread.title || 'chat'}`);
      delBtn.appendChild(createChatSvgIcon('trash', 14));
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void deleteChatThreadWithConfirm(thread.id, thread.title);
      });

      actions.append(renameBtn, delBtn);
      row.append(selectBtn, actions);
      itemsWrap.appendChild(row);
    }

    groupEl.appendChild(itemsWrap);
    container.appendChild(groupEl);
  }
  restoreDrawerFocusIfNeeded();
}

function handleChatCitationClick(citation) {
  if (!citation || !citation.meetingId) {
    return;
  }
  if (isUntimedSummaryCitation(citation)) {
    void openMeetingAtTimestamp(citation.meetingId, null, 'summary');
  } else {
    void openMeetingAtTimestamp(citation.meetingId, citation.startSec);
  }
}

function renderChatStream() {
  const emptyState = document.getElementById('chat-empty-state');
  const starterGrid = document.getElementById('chat-starter-prompts');
  const messagesEl = document.getElementById('chat-messages');
  const scrollContainer = document.getElementById('chat-stream-scroll');
  if (!messagesEl) return;

  clearElement(messagesEl);

  const threadMessages = chatState.activeThread && Array.isArray(chatState.activeThread.messages)
    ? chatState.activeThread.messages
    : [];
  const hasMessages = threadMessages.length > 0 || Boolean(chatSendVisible() && chatState.optimisticQuestion);

  if (emptyState) {
    emptyState.hidden = hasMessages;
  }

  if (!hasMessages && starterGrid) {
    clearElement(starterGrid);
    const eligible = isChatModelEligible();
    const currentScope = getCurrentChatScope();
    const isGeneralMode = currentScope.type === 'none';
    if (!isGeneralMode && meetings.length === 0) {
      starterGrid.classList.add('chat-empty-actions');
      const importBtn = document.createElement('button');
      importBtn.type = 'button';
      importBtn.className = 'btn btn-primary btn-small';
      importBtn.dataset.emptyAction = 'import';
      importBtn.textContent = 'Import audio';
      importBtn.addEventListener('click', () => {
        if (typeof triggerAudioImportFromUi === 'function') {
          triggerAudioImportFromUi(importBtn, { openHistory: true });
        } else {
          activateTab('history');
          document.getElementById('import-audio-button')?.click();
        }
      });

      const recordBtnEl = document.createElement('button');
      recordBtnEl.type = 'button';
      recordBtnEl.className = 'btn btn-secondary btn-small';
      recordBtnEl.dataset.emptyAction = 'record';
      recordBtnEl.textContent = 'Record audio';
      recordBtnEl.addEventListener('click', () => {
        activateTab('record');
        document.getElementById('record-btn')?.focus();
      });

      const generalBtn = document.createElement('button');
      generalBtn.type = 'button';
      generalBtn.className = 'btn btn-small btn-link-subtle';
      generalBtn.dataset.emptyAction = 'general';
      generalBtn.textContent = 'Use General chat';
      generalBtn.disabled = !eligible || chatState.scopeUpdatePending || chatThreadDetailPending();
      generalBtn.addEventListener('click', () => {
        void applyChatScope({ type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] });
      });

      starterGrid.append(importBtn, recordBtnEl, generalBtn);
    } else {
      starterGrid.classList.remove('chat-empty-actions');
      const prompts = buildStarterPrompts(meetings, currentScope);
      for (const promptText of prompts) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chat-starter-btn';
        btn.textContent = promptText;
        btn.disabled = !eligible || (!isGeneralMode && meetings.length === 0) || chatThreadDetailPending();
        btn.addEventListener('click', () => {
          if (!isChatModelEligible()) return;
          const input = document.getElementById('chat-input');
          if (!input) return;
          input.value = promptText;
          autoResizeChatInput();
          renderChatOnboardingAndComposer();
          void sendCurrentChatQuestion();
        });
        starterGrid.appendChild(btn);
      }
    }
  }

  const renderUserTurn = (text) => {
    const wrap = document.createElement('div');
    wrap.className = 'chat-turn-user';
    const bubble = document.createElement('div');
    bubble.className = 'chat-user-bubble';
    bubble.textContent = text;
    wrap.appendChild(bubble);
    messagesEl.appendChild(wrap);
  };

  const findPrecedingUserQuestion = (idx) => {
    for (let j = idx - 1; j >= 0; j -= 1) {
      if (threadMessages[j]?.role === 'user' && threadMessages[j]?.content) {
        return String(threadMessages[j].content);
      }
    }
    return '';
  };

  const handleNoticeAction = async (actionId, precedingQuestion) => {
    if (!precedingQuestion || !isChatModelEligible() || chatState.sending || chatState.scopeUpdatePending || chatThreadDetailPending()) {
      return;
    }
    const navigation = chatState.navigation;
    const nextScope = resolveNoticeActionScope(actionId, getCurrentChatScope());
    if (nextScope && !(await applyChatScope(nextScope))) return;
    if (navigation !== chatState.navigation) return;
    if (chatState.popoverOpen) toggleChatScopePopover(false);
    await sendChatQuestionText(precedingQuestion, { overrideScope: nextScope });
  };

  for (let msgIdx = 0; msgIdx < threadMessages.length; msgIdx += 1) {
    const msg = threadMessages[msgIdx];
    if (msg.role === 'user') {
      renderUserTurn(msg.content);
      continue;
    }

    const wrap = document.createElement('article');
    wrap.className = 'chat-turn-assistant';

    let answerProseEl = null;
    const notice = buildAssistantNoticeView(msg, getCurrentChatScope());
    if (notice) {
      const callout = document.createElement('div');
      callout.className = `chat-status-callout is-${notice.variant}`;

      const titleEl = document.createElement('p');
      titleEl.className = 'chat-callout-title';
      titleEl.textContent = notice.title;
      callout.appendChild(titleEl);

      if (notice.explanation) {
        const explanationEl = document.createElement('p');
        explanationEl.className = 'chat-callout-explanation';
        explanationEl.textContent = notice.explanation;
        callout.appendChild(explanationEl);
      }

      if (notice.detail) {
        const detailEl = document.createElement('p');
        detailEl.className = 'chat-callout-detail';
        detailEl.textContent = notice.detail;
        callout.appendChild(detailEl);
      }

      const precedingQuestion = findPrecedingUserQuestion(msgIdx);
      if (precedingQuestion && Array.isArray(notice.actions) && notice.actions.length > 0) {
        const actionsRow = document.createElement('div');
        actionsRow.className = 'chat-callout-actions';
        const noticeActionEligible = isChatModelEligible();
        for (const action of notice.actions) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'btn btn-small btn-secondary chat-callout-action-btn';
          btn.textContent = action.label;
          btn.disabled = !noticeActionEligible || chatState.sending || chatState.scopeUpdatePending || chatThreadDetailPending();
          btn.addEventListener('click', () => {
            void handleNoticeAction(action.id, precedingQuestion);
          });
          actionsRow.appendChild(btn);
        }
        callout.appendChild(actionsRow);
      }

      wrap.appendChild(callout);
    } else {
      const prose = document.createElement('div');
      prose.className = 'chat-markdown';
      renderGroundedMarkdown(prose, msg.content || '', msg.citations || [], {
        markedLib: window.marked,
        domPurifyLib: window.DOMPurify,
        documentObj: document,
        onCitationClick: handleChatCitationClick,
      });
      answerProseEl = prose;
      wrap.appendChild(prose);
    }

    const citations = Array.isArray(msg.citations) ? msg.citations : [];
    const inspectedSources = citations.length === 0
      && notice?.showInspectedSources
      && Array.isArray(msg.inspectedSources)
      ? msg.inspectedSources
      : [];
    const drawerSources = citations.length > 0 ? citations : inspectedSources;
    if (drawerSources.length > 0) {
      const details = document.createElement('details');
      details.className = 'chat-sources-drawer';

      const summary = document.createElement('summary');
      summary.appendChild(createChatSvgIcon('chevron-right', 14));
      const summaryLabel = document.createElement('span');
      summaryLabel.textContent = citations.length > 0
        ? `Sources (${citations.length})`
        : `Sources inspected (${inspectedSources.length})`;
      summary.appendChild(summaryLabel);
      details.appendChild(summary);

      const list = document.createElement('div');
      list.className = 'chat-sources-list';
      for (const citation of drawerSources) {
        const item = document.createElement('div');
        item.className = 'chat-source-item';

        const head = document.createElement('div');
        head.className = 'chat-source-item-head';

        const jumpPill = document.createElement('button');
        jumpPill.type = 'button';
        jumpPill.className = 'chat-citation-pill';
        const tsLabel = formatCitationSeconds(citation.startSec);
        const isSummaryCitation = isUntimedSummaryCitation(citation);
        jumpPill.textContent = tsLabel
          ? `${citation.meetingTitle || 'Recording'} · ${tsLabel}`
          : (isSummaryCitation
            ? `${citation.meetingTitle || 'Recording'} · Summary`
            : (citation.meetingTitle || 'Recording'));
        jumpPill.addEventListener('click', () => handleChatCitationClick(citation));
        head.appendChild(jumpPill);

        const metaSpan = document.createElement('span');
        metaSpan.className = 'chat-turn-meta-row';
        if (citation.tag) {
          const tagMeta = getTagMeta(citation.tag);
          const tagChip = document.createElement('span');
          tagChip.className = 'chat-source-tag-chip';
          if (tagMeta) {
            tagChip.dataset.tag = tagMeta.slug;
          }
          tagChip.textContent = tagMeta ? tagMeta.label : citation.tag;
          metaSpan.appendChild(tagChip);
        }
        const parts = [];
        if (citation.speaker) parts.push(citation.speaker);
        if (citation.meetingDate) parts.push(formatDate(citation.meetingDate));
        if (parts.length > 0) {
          metaSpan.appendChild(document.createTextNode(parts.join(' · ')));
        }
        head.appendChild(metaSpan);

        const excerpt = document.createElement('p');
        excerpt.className = 'chat-source-excerpt';
        excerpt.textContent = citation.excerpt || '';

        item.append(head, excerpt);
        list.appendChild(item);
      }
      details.appendChild(list);
      wrap.appendChild(details);
    }

    const metaText = formatAssistantTurnMeta(msg, summaryModelName);
    const showCopyBtn = Boolean(answerProseEl && !notice);
    if (metaText || showCopyBtn) {
      const meta = document.createElement('div');
      meta.className = 'chat-turn-meta-row';
      if (msg.chatMode === 'general') {
        meta.classList.add('is-general-mode');
      }
      if (metaText) {
        const metaSpan = document.createElement('span');
        metaSpan.className = 'chat-turn-meta-text';
        metaSpan.textContent = metaText;
        meta.appendChild(metaSpan);
      }
      if (showCopyBtn) {
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'chat-copy-answer-btn';
        copyBtn.setAttribute('aria-label', 'Copy answer');
        const setCopyVisual = (copied) => {
          clearElement(copyBtn);
          copyBtn.appendChild(createChatSvgIcon(copied ? 'check' : 'copy', 14));
          const labelSpan = document.createElement('span');
          labelSpan.textContent = copied ? 'Copied' : 'Copy';
          copyBtn.appendChild(labelSpan);
          copyBtn.classList.toggle('is-copied', copied);
        };
        setCopyVisual(false);
        let resetTimer = null;
        copyBtn.addEventListener('click', async () => {
          const textToCopy = extractChatAnswerCopyText(answerProseEl, msg);
          try {
            if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
              throw new Error('Clipboard unavailable');
            }
            await navigator.clipboard.writeText(textToCopy);
            setCopyVisual(true);
            if (resetTimer) clearTimeout(resetTimer);
            resetTimer = setTimeout(() => {
              resetTimer = null;
              setCopyVisual(false);
            }, 1500);
          } catch (_err) {
            showAppToast('Couldn’t copy the answer.', 'error');
          }
        });
        meta.appendChild(copyBtn);
      }
      wrap.appendChild(meta);
    }

    messagesEl.appendChild(wrap);
  }

  if (chatSendVisible() && chatState.optimisticQuestion) {
    renderUserTurn(chatState.optimisticQuestion);
    if (chatState.streamingDraft) {
      const streamWrap = document.createElement('article');
      streamWrap.className = 'chat-turn-assistant is-streaming';
      const streamBody = document.createElement('div');
      streamBody.id = 'chat-streaming-draft-body';
      streamBody.className = 'chat-markdown';
      renderGroundedMarkdown(streamBody, chatState.streamingDraft, [], {
        markedLib: window.marked,
        domPurifyLib: window.DOMPurify,
        documentObj: document,
      });
      streamWrap.appendChild(streamBody);
      messagesEl.appendChild(streamWrap);
    }
  }

  syncChatProgressBanner();

  if (scrollContainer && hasMessages) {
    requestAnimationFrame(() => {
      scrollContainer.scrollTop = scrollContainer.scrollHeight;
    });
  }
}

async function refreshChatThreadList({ selectThreadId = null } = {}) {
  if (!window.electronAPI || typeof window.electronAPI.listChatThreads !== 'function') return;
  const navigation = chatState.navigation;
  const request = ++chatState.listRequest;
  const res = await window.electronAPI.listChatThreads();
  if (request !== chatState.listRequest) return;
  chatState.threads = Array.isArray(res && res.threads) ? res.threads : [];
  renderChatThreadSidebar();
  if (navigation !== chatState.navigation) return;
  const targetId = selectThreadId || chatState.activeThread?.id;
  if (targetId && chatState.threads.some((t) => t.id === targetId)) {
    const detail = await window.electronAPI.getChatThread(targetId);
    if (navigation !== chatState.navigation || request !== chatState.listRequest) return;
    chatState.activeThread = detail && detail.thread ? detail.thread : null;
  } else if (chatState.activeThread && !chatState.threads.some((t) => t.id === chatState.activeThread.id)) {
    chatState.activeThread = null;
  }
  renderChatThreadSidebar();
  renderChatOnboardingAndComposer();
  renderChatStream();
}

async function selectChatThread(threadId) {
  const navigation = ++chatState.navigation;
  switchChatDraft(threadId ? `thread:${threadId}` : `new:${++chatState.nextDraft}`);
  chatState.activeThread = null;
  renderChatThreadSidebar();
  renderChatOnboardingAndComposer();
  renderChatStream();
  if (!threadId) return;
  try {
    const res = await window.electronAPI.getChatThread(threadId);
    if (navigation !== chatState.navigation) return;
    chatState.activeThread = res && res.thread ? res.thread : null;
    closeChatMobileSidebar();
    renderChatThreadSidebar();
    renderChatOnboardingAndComposer();
    renderChatStream();
  } catch (error) {
    if (navigation === chatState.navigation) showAppToast(`Could not load chat: ${error.message}`, 'error');
  }
}

async function startNewChatThread(scope = null) {
  ++chatState.navigation;
  const wasNew = chatState.draftKey.startsWith('new:');
  if (wasNew) chatState.newDraftKey = `new:${++chatState.nextDraft}`;
  switchChatDraft(chatState.newDraftKey);
  chatState.activeThread = null;
  if (scope && typeof scope === 'object') {
    const normalizedType = scope.type === 'selected_meetings'
      ? 'selected_meetings'
      : (scope.type === 'none' ? 'none' : 'all');
    chatState.pendingScope = normalizedType === 'none'
      ? { type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] }
      : {
        type: normalizedType,
        meetingIds: Array.isArray(scope.meetingIds) ? [...scope.meetingIds] : [],
        dateFrom: scope.dateFrom || null,
        dateTo: scope.dateTo || null,
        tags: Array.isArray(scope.tags) ? [...scope.tags] : [],
      };
  }
  closeChatMobileSidebar();
  renderChatThreadSidebar();
  renderChatOnboardingAndComposer();
  renderChatStream();
  document.getElementById('chat-input')?.focus();
}

async function deleteChatThreadWithConfirm(threadId, title) {
  if (!confirm(`Delete "${title || 'New chat'}"? This cannot be undone.`)) return;
  try {
    await window.electronAPI.deleteChatThread(threadId);
    if (chatState.draftKey === `thread:${threadId}`) {
      await startNewChatThread();
    }
    chatState.drafts.delete(`thread:${threadId}`);
    await refreshChatThreadList();
  } catch (error) {
    showAppToast(`Could not delete chat: ${error.message}`, 'error');
  }
}

function renderScopePopover(focusedTag) {
  const allBtn = document.getElementById('chat-scope-all-btn');
  const selBtn = document.getElementById('chat-scope-selected-btn');
  const noneBtn = document.getElementById('chat-scope-none-btn');
  const noneNote = document.getElementById('chat-scope-none-note');
  const selPanel = document.getElementById('chat-scope-selected-panel');
  const tagsSection = document.getElementById('chat-scope-tags-section');
  const datesRow = document.getElementById('chat-scope-dates-row');
  const clearContextBtn = document.getElementById('chat-scope-clear-context-btn');
  const listEl = document.getElementById('chat-scope-meetings-list');
  const tagsRow = document.getElementById('chat-scope-tags-row');
  const tagsToggleBtn = document.getElementById('chat-scope-tags-toggle-btn');
  const fromEl = document.getElementById('chat-scope-date-from');
  const toEl = document.getElementById('chat-scope-date-to');
  const draft = chatState.scopeDraft || getCurrentChatScope();
  const isNone = draft.type === 'none';

  if (allBtn) allBtn.classList.toggle('is-selected', draft.type === 'all');
  if (selBtn) selBtn.classList.toggle('is-selected', draft.type === 'selected_meetings');
  if (noneBtn) noneBtn.classList.toggle('is-selected', isNone);
  if (noneNote) noneNote.hidden = !isNone;
  if (selPanel) selPanel.hidden = draft.type !== 'selected_meetings';
  if (tagsSection) tagsSection.hidden = isNone;
  if (datesRow) datesRow.hidden = isNone;
  if (clearContextBtn) clearContextBtn.hidden = true;
  if (fromEl) fromEl.value = draft.dateFrom ? String(draft.dateFrom).slice(0, 10) : '';
  if (toEl) toEl.value = draft.dateTo ? String(draft.dateTo).slice(0, 10) : '';

  if (tagsRow) {
    if (focusedTag === undefined && tagsRow.contains(document.activeElement)) {
      focusedTag = document.activeElement.dataset.tag;
    }
    clearElement(tagsRow);
    const usedEntries = getUsedRecordingTags(meetings);
    const usedSlugs = new Set(usedEntries.map((entry) => entry.slug));
    const selectedTags = new Set(
      (Array.isArray(draft.tags) ? draft.tags : [])
        .map((t) => normalizeTag(t))
        .filter(Boolean),
    );
    const showAll = usedEntries.length === 0 || chatState.showAllScopeTags;
    const entriesToShow = showAll
      ? RECORDING_TAGS
      : RECORDING_TAGS.filter((entry) => usedSlugs.has(entry.slug) || selectedTags.has(entry.slug));

    if (tagsToggleBtn) {
      tagsToggleBtn.hidden = usedEntries.length === 0 || usedEntries.length >= RECORDING_TAGS.length;
      tagsToggleBtn.textContent = chatState.showAllScopeTags ? 'Used tags' : 'All 11 types';
    }

    let focusTarget = tagsToggleBtn;
    for (const entry of entriesToShow) {
      const selected = selectedTags.has(entry.slug);
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'chat-scope-tag-pill';
      pill.dataset.tag = entry.slug;
      pill.setAttribute('aria-pressed', String(selected));
      if (selected) {
        pill.classList.add('is-selected');
      }

      const dot = document.createElement('span');
      dot.className = 'recording-tag-dot';
      dot.setAttribute('aria-hidden', 'true');
      pill.appendChild(dot);
      pill.appendChild(document.createTextNode(entry.shortLabel || entry.label));

      pill.addEventListener('click', () => {
        if (!chatState.scopeDraft) {
          chatState.scopeDraft = {
            type: draft.type === 'selected_meetings' ? 'selected_meetings' : 'all',
            meetingIds: Array.isArray(draft.meetingIds) ? [...draft.meetingIds] : [],
            dateFrom: draft.dateFrom || null,
            dateTo: draft.dateTo || null,
            tags: [...selectedTags],
          };
        }
        const nextSet = new Set(
          (Array.isArray(chatState.scopeDraft.tags) ? chatState.scopeDraft.tags : [])
            .map((t) => normalizeTag(t))
            .filter(Boolean),
        );
        if (nextSet.has(entry.slug)) {
          nextSet.delete(entry.slug);
        } else {
          nextSet.add(entry.slug);
        }
        chatState.scopeDraft.tags = [...nextSet];
        renderScopePopover(entry.slug);
      });

      tagsRow.appendChild(pill);
      if (focusedTag === entry.slug) focusTarget = pill;
    }
    if (focusedTag !== undefined) focusTarget?.focus({ preventScroll: true });
  }

  if (listEl) {
    clearElement(listEl);
    const filterTerm = chatState.scopeFilter.trim().toLowerCase();
    const visible = filterTerm
      ? meetings.filter((m) => String(m.title || '').toLowerCase().includes(filterTerm))
      : meetings;
    if (!visible.length) {
      setPlaceholder(listEl, 'No matching recordings');
    } else {
      const selectedSet = new Set(Array.isArray(draft.meetingIds) ? draft.meetingIds.map(String) : []);
      for (const m of visible) {
        const label = document.createElement('label');
        label.className = 'chat-scope-meeting-option';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = selectedSet.has(String(m.id));
        cb.addEventListener('change', () => {
          const nextIds = new Set(Array.isArray(chatState.scopeDraft.meetingIds) ? chatState.scopeDraft.meetingIds : []);
          if (cb.checked) nextIds.add(String(m.id));
          else nextIds.delete(String(m.id));
          chatState.scopeDraft.meetingIds = [...nextIds];
        });
        const titleText = m.title || 'Untitled recording';
        const span = document.createElement('span');
        span.className = 'chat-scope-meeting-title';
        span.textContent = titleText;
        span.title = titleText;
        label.append(cb, span);
        const shortDate = formatScopeMeetingDate(m.date);
        if (shortDate) {
          const dateEl = document.createElement('span');
          dateEl.className = 'chat-scope-meeting-date';
          dateEl.textContent = shortDate;
          const fullDate = formatScopeMeetingDateTooltip(m.date);
          if (fullDate) {
            dateEl.title = fullDate;
          }
          label.appendChild(dateEl);
        }
        listEl.appendChild(label);
      }
    }
  }
}

async function applyChatScope(nextScope) {
  if (chatState.sending || chatState.scopeUpdatePending || chatThreadDetailPending()) return false;

  const navigation = chatState.navigation;
  toggleChatScopePopover(false);
  if (!chatState.activeThread) {
    chatState.pendingScope = nextScope;
    renderChatOnboardingAndComposer();
    renderChatStream();
    return true;
  }

  chatState.scopeUpdatePending = true;
  renderChatOnboardingAndComposer();
  renderChatStream();
  try {
    const { thread } = await window.electronAPI.updateChatThreadScope(chatState.activeThread.id, nextScope);
    if (navigation === chatState.navigation) chatState.activeThread = thread;
    try {
      await refreshChatThreadList();
    } catch (error) {
      showAppToast(`Could not refresh chats: ${error.message}`, 'error');
    }
    return navigation === chatState.navigation;
  } catch (error) {
    if (navigation === chatState.navigation) showAppToast(`Could not update scope: ${error.message}`, 'error');
    return false;
  } finally {
    chatState.scopeUpdatePending = false;
    renderChatOnboardingAndComposer();
    renderChatStream();
  }
}

function toggleChatScopePopover(forceOpen = null) {
  const popover = document.getElementById('chat-scope-popover');
  const btn = document.getElementById('chat-scope-btn');
  if (!popover || !btn) return;
  const open = forceOpen !== null ? forceOpen : !chatState.popoverOpen;
  if (open && typeof isChatModelEligible === 'function' && !isChatModelEligible()) {
    return;
  }
  chatState.popoverOpen = open;
  popover.hidden = !open;
  btn.setAttribute('aria-expanded', String(open));
  if (open) {
    const cur = getCurrentChatScope();
    const curType = cur.type === 'selected_meetings'
      ? 'selected_meetings'
      : (cur.type === 'none' ? 'none' : 'all');
    chatState.showAllScopeTags = false;
    chatState.scopeDraft = curType === 'none'
      ? { type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] }
      : {
        type: curType,
        meetingIds: Array.isArray(cur.meetingIds) ? [...cur.meetingIds] : [],
        dateFrom: cur.dateFrom || null,
        dateTo: cur.dateTo || null,
        tags: Array.isArray(cur.tags) ? [...cur.tags] : [],
      };
    renderScopePopover();
  }
}

let chatMobileDrawerOpener = null;
let chatMobileDrawerAnimTimer = null;

function openChatMobileSidebar(opener = null) {
  const tab = document.getElementById('chat-tab');
  const scrim = document.getElementById('chat-sidebar-scrim');
  const main = tab?.querySelector('.chat-main');
  const sidebar = document.getElementById('chat-sidebar');
  if (!tab) return;
  toggleChatScopePopover(false);
  chatMobileDrawerOpener = opener || document.activeElement || document.getElementById('chat-sidebar-open-btn');
  if (chatMobileDrawerAnimTimer) {
    clearTimeout(chatMobileDrawerAnimTimer);
    chatMobileDrawerAnimTimer = null;
  }
  tab.classList.add('is-sidebar-drawer-animating');
  tab.classList.add('is-sidebar-drawer-open');
  if (scrim) scrim.hidden = false;
  if (main) main.inert = true;
  chatMobileDrawerAnimTimer = setTimeout(() => {
    chatMobileDrawerAnimTimer = null;
    tab.classList.remove('is-sidebar-drawer-animating');
  }, 180);
  const firstFocusable = sidebar?.querySelector('button:not([disabled]):not([hidden]), input:not([disabled]):not([hidden])');
  firstFocusable?.focus();
}

function closeChatMobileSidebar({ restoreFocus = false, animate = true } = {}) {
  const tab = document.getElementById('chat-tab');
  const scrim = document.getElementById('chat-sidebar-scrim');
  const main = tab?.querySelector('.chat-main');
  if (!tab) return;
  const wasOpen = tab.classList.contains('is-sidebar-drawer-open');
  if (chatMobileDrawerAnimTimer) {
    clearTimeout(chatMobileDrawerAnimTimer);
    chatMobileDrawerAnimTimer = null;
  }
  if (animate && wasOpen) {
    tab.classList.add('is-sidebar-drawer-animating');
    chatMobileDrawerAnimTimer = setTimeout(() => {
      chatMobileDrawerAnimTimer = null;
      tab.classList.remove('is-sidebar-drawer-animating');
    }, 180);
  } else {
    tab.classList.remove('is-sidebar-drawer-animating');
  }
  tab.classList.remove('is-sidebar-drawer-open');
  if (scrim) scrim.hidden = true;
  if (main) main.inert = false;
  const openerTarget = chatMobileDrawerOpener;
  chatMobileDrawerOpener = null;
  if (restoreFocus && wasOpen) {
    const target = openerTarget?.isConnected
      ? openerTarget
      : document.getElementById('chat-sidebar-open-btn');
    target?.focus();
  }
}

async function sendChatQuestionText(rawQuestion, { overrideScope = null, restoreInputOnError = false } = {}) {
  if (chatState.sending || chatState.scopeUpdatePending || chatThreadDetailPending()) {
    return;
  }
  const question = String(rawQuestion || '').replace(/\s+/g, ' ').trim();
  if (!question) {
    return;
  }

  const input = document.getElementById('chat-input');
  const navigation = chatState.navigation;
  const originKey = chatState.draftKey;
  const originThreadId = chatState.activeThread?.id || null;
  const library = summaryLibrary();
  const newThreadOverride = chatState.activeThread ? null : chatState.pendingModelId;
  const effectiveModelId = (chatState.activeThread ? chatState.activeThread.modelId : newThreadOverride) || library?.defaultModelId;
  if (library ? !usableSummaryModels(library).some((model) => model.modelId === effectiveModelId) : (chatState.eligibility && chatState.eligibility.eligible === false)) {
    if (restoreInputOnError && input) {
      const currentDraft = chatState.draftKey === originKey ? input.value : (chatState.drafts.get(originKey) || '');
      const restored = currentDraft ? `${question}\n${currentDraft}` : question;
      chatState.drafts.set(originKey, restored);
      if (chatState.draftKey === originKey) {
        input.value = restored;
        if (typeof autoResizeChatInput === 'function') autoResizeChatInput();
      }
    }
    return;
  }

  const scope = overrideScope || getCurrentChatScope();
  chatState.sending = true;
  chatState.sendingKey = originKey;
  chatState.optimisticQuestion = question;
  chatState.streamingDraft = '';
  chatState.progress = scope.type === 'none'
    ? { phase: 'generating', message: 'Thinking locally…' }
    : { phase: 'retrieving', message: 'Searching your transcripts…' };
  renderChatOnboardingAndComposer();
  renderChatStream();

  lastHistoryQaErrorEvent = null;
  try {
    const res = await window.electronAPI.askHistory({
      threadId: originThreadId,
      question,
      scope,
      ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
      ...(!originThreadId && newThreadOverride ? { threadModelId: newThreadOverride } : {}),
    });
    if (res && res.thread) {
      const threadKey = `thread:${res.thread.id}`;
      if (originKey !== threadKey) {
        const draft = chatState.draftKey === originKey && input ? input.value : chatState.drafts.get(originKey);
        if (draft) chatState.drafts.set(threadKey, draft);
        if (chatState.draftKey === originKey) chatState.draftKey = threadKey;
        if (chatState.newDraftKey === originKey) chatState.newDraftKey = `new:${++chatState.nextDraft}`;
      }
      if (navigation === chatState.navigation) { chatState.activeThread = res.thread; chatState.pendingModelId = null; }
    }
    chatState.optimisticQuestion = null;
    chatState.streamingDraft = '';
    try {
      await refreshChatThreadList();
    } catch (error) {
      showAppToast(`Could not refresh chats: ${error.message}`, 'error');
    }
  } catch (error) {
    chatState.optimisticQuestion = null;
    chatState.streamingDraft = '';
    if (restoreInputOnError && input) {
      const currentDraft = chatState.draftKey === originKey ? input.value : (chatState.drafts.get(originKey) || '');
      const restored = currentDraft ? `${question}\n${currentDraft}` : question;
      chatState.drafts.set(originKey, restored);
      if (chatState.draftKey === originKey) {
        input.value = restored;
        autoResizeChatInput();
      }
    }
    const isCancelled = error && (error.code === 'HISTORY_QA_CANCELLED' || /stopped|cancell?ed/i.test(error.message || ''));
    const qaErrorEvent = lastHistoryQaErrorEvent;
    lastHistoryQaErrorEvent = null;
    if (isCancelled) {
      showAppToast('Response generation stopped.', 'info');
    } else {
      // Only the Repair refusal has wording that fits Chat. The other codes
      // describe a summary of a recording, so Chat shows its own message.
      const chatErrorCode = qaErrorEvent?.errorCode || error?.code;
      const isRepairRefusal = chatErrorCode === 'SUMMARY_RUNTIME_REPAIR_REQUIRED';
      const failureView = formatSummaryFailureView({
        errorCode: isRepairRefusal ? chatErrorCode : null,
        errorDetails: isRepairRefusal ? (qaErrorEvent?.errorDetails || error?.details) : null,
        fallbackMessage: error?.message || 'Could not generate local answer.',
      });
      const toastText = failureView.coded && failureView.detailsLine
        ? `${failureView.message} (Details: ${failureView.detailsLine})`
        : (failureView.message || 'Could not generate local answer.');
      showAppToast(toastText, 'error');
      if (failureView.code === 'SUMMARY_RUNTIME_REPAIR_REQUIRED') {
        void refreshChatEligibility();
      }
    }
  } finally {
    lastHistoryQaErrorEvent = null;
    chatState.sending = false;
    chatState.sendingKey = null;
    chatState.streamingDraft = '';
    chatState.progress = null;
    renderChatOnboardingAndComposer();
    renderChatStream();
    if (navigation === chatState.navigation && input) input.focus();
  }
}

async function sendCurrentChatQuestion() {
  if (chatState.sending) {
    try {
      await window.electronAPI.cancelHistoryQa();
    } catch (_error) {
      // Ignore cancel errors.
    }
    return;
  }

  if (chatState.scopeUpdatePending || chatThreadDetailPending()) return;
  const input = document.getElementById('chat-input');
  if (!input || input.disabled || (typeof isChatModelEligible === 'function' && !isChatModelEligible())) return;
  const question = input.value.replace(/\s+/g, ' ').trim();
  if (!question) {
    return;
  }

  const originKey = chatState.draftKey;
  input.value = '';
  chatState.drafts.set(originKey, '');
  autoResizeChatInput();
  await sendChatQuestionText(question, { restoreInputOnError: true });
}

async function openHistoryMeetingInChat(meetingId) {
  const targetId = String(meetingId || '').trim();
  if (!targetId) return;
  const meeting = meetings.find((m) => String(m.id) === targetId);
  const scope = { type: 'selected_meetings', meetingIds: [targetId], dateFrom: null, dateTo: null, tags: [] };

  activateTab('chat');
  const navigation = ++chatState.navigation;
  await initChatTab();
  if (navigation !== chatState.navigation) return;
  // Chat cannot run on this hardware: its empty state says why, so do not add a chat nobody can use.
  if (
    chatState.eligibility?.eligible === false
    && typeof isSummaryHardwareEligible === 'function'
    && !isSummaryHardwareEligible(getSummaryHardwareContext())
  ) return;

  // Reuse an empty thread already scoped solely to this meeting if present, else create one.
  const reusable = chatState.threads.find((t) => (
    t.messageCount === 0
    && t.scope?.type === 'selected_meetings'
    && Array.isArray(t.scope.meetingIds)
    && t.scope.meetingIds.length === 1
    && String(t.scope.meetingIds[0]) === targetId
    && (!Array.isArray(t.scope?.tags) || t.scope.tags.length === 0)
  ));

  if (reusable) {
    await selectChatThread(reusable.id);
  } else if (window.electronAPI && typeof window.electronAPI.createChatThread === 'function') {
    const title = meeting?.title ? `Ask: ${meeting.title.slice(0, 60)}` : 'New chat';
    const created = await window.electronAPI.createChatThread({ title, scope });
    if (navigation !== chatState.navigation) { void refreshChatThreadList(); return; }
    if (created && created.thread) {
      switchChatDraft(`thread:${created.thread.id}`);
      chatState.activeThread = created.thread;
      await refreshChatThreadList({ selectThreadId: created.thread.id });
    }
  } else {
    await startNewChatThread(scope);
  }
  closeChatMobileSidebar({ restoreFocus: false, animate: false });
  document.getElementById('chat-input')?.focus();
}

async function initChatTab() {
  if (!window.electronAPI || typeof window.electronAPI.getHistoryQaEligibility !== 'function') {
    return;
  }
  try {
    if (typeof summaryLibrary === 'function' && !summaryLibrary() && typeof refreshHomeAiAddonPrompt === 'function') {
      await refreshHomeAiAddonPrompt();
      if (typeof openOnboardingWizardAfterDeviceCheck === 'function') {
        void openOnboardingWizardAfterDeviceCheck();
      }
    }
    const [elig, mState] = await Promise.all([
      window.electronAPI.getHistoryQaEligibility(),
      window.electronAPI.getHistoryQaModelState(),
    ]);
    chatState.eligibility = elig;
    if (mState) {
      chatState.modelState = mState;
    }
  } catch (error) {
    console.warn('Could not refresh Chat eligibility/model state:', error);
  }
  renderChatModelPill();
  await refreshChatThreadList({
    selectThreadId: chatState.activeThread ? chatState.activeThread.id : undefined,
  });
}

function setupChatWorkspace() {
  if (chatState.listenersBound) {
    return;
  }
  chatState.listenersBound = true;

  if (window.electronAPI && typeof window.electronAPI.onHistoryQaModelState === 'function') {
    registerCleanup(window.electronAPI.onHistoryQaModelState((state) => {
      if (state) {
        const prevStatus = chatState.modelState?.status;
        const unloadedFromResident = (prevStatus === 'loaded' || prevStatus === 'unloading' || prevStatus === 'release_error')
          && state.status === 'unloaded';
        chatState.modelState = state;
        if (unloadedFromResident) onSummaryModelUnloaded();
        renderChatModelPill();
        if (unloadedFromResident) {
          void refreshAiAddonSettings();
        } else {
          renderSummaryModelLibrary(summaryLibrary());
        }
        if (chatState.sending && state.status === 'unloading') {
          chatState.progress = { phase: 'releasing', message: `Releasing ${state.modelName || 'model'}…` };
          syncChatProgressBanner();
        }
      }
    }));
  }

  if (window.electronAPI && typeof window.electronAPI.onHistoryQaProgress === 'function') {
    registerCleanup(window.electronAPI.onHistoryQaProgress((progress) => {
      if (!progress || !chatState.sending) {
        return;
      }
      if (progress.threadId && chatState.activeThread?.id && progress.threadId !== chatState.activeThread.id) {
        return;
      }
      if (progress.phase === 'error' && progress.errorCode) {
        lastHistoryQaErrorEvent = {
          errorCode: progress.errorCode,
          errorDetails: progress.errorDetails || null,
        };
      }
      const selectedId = (chatState.activeThread ? chatState.activeThread.modelId : chatState.pendingModelId) || summaryLibrary()?.defaultModelId;
      chatState.progress = progress.phase === 'loading_model'
        ? { ...progress, message: `Loading ${summaryModelName(selectedId)}…` }
        : progress.phase === 'queued' ? { ...progress, message: 'Waiting for current work…' } : progress;
      if (typeof progress.draftMarkdown === 'string' && progress.draftMarkdown) {
        const hadDraft = Boolean(chatState.streamingDraft);
        chatState.streamingDraft = progress.draftMarkdown;
        if (!chatSendVisible()) {
          return;
        }
        if (!hadDraft) {
          renderChatStream();
        } else {
          const draftEl = document.getElementById('chat-streaming-draft-body');
          if (draftEl) {
            renderGroundedMarkdown(draftEl, chatState.streamingDraft, [], {
              markedLib: window.marked,
              domPurifyLib: window.DOMPurify,
              documentObj: document,
            });
            syncChatProgressBanner();
            const scrollContainer = document.getElementById('chat-stream-scroll');
            if (scrollContainer) {
              scrollContainer.scrollTop = scrollContainer.scrollHeight;
            }
          } else {
            renderChatStream();
          }
        }
      } else if (chatSendVisible()) {
        syncChatProgressBanner();
      }
    }));
  }

  document.getElementById('chat-new-thread-btn')?.addEventListener('click', () => {
    void startNewChatThread({ type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] });
  });

  document.getElementById('chat-sidebar-toggle')?.addEventListener('click', () => {
    const tab = document.getElementById('chat-tab');
    if (!tab) return;
    if (window.innerWidth <= 900) {
      closeChatMobileSidebar({ restoreFocus: true });
    } else {
      tab.classList.toggle('is-sidebar-collapsed', true);
    }
  });

  document.getElementById('chat-sidebar-open-btn')?.addEventListener('click', (event) => {
    const tab = document.getElementById('chat-tab');
    if (!tab) return;
    if (window.innerWidth <= 900) {
      if (tab.classList.contains('is-sidebar-drawer-open')) {
        closeChatMobileSidebar({ restoreFocus: true });
      } else {
        openChatMobileSidebar(event.currentTarget);
      }
    } else {
      tab.classList.remove('is-sidebar-collapsed');
    }
  });

  document.getElementById('chat-sidebar-scrim')?.addEventListener('click', () => {
    closeChatMobileSidebar({ restoreFocus: true });
  });

  document.addEventListener('keydown', (event) => {
    const tab = document.getElementById('chat-tab');
    if (!tab || !tab.classList.contains('active') || !tab.classList.contains('is-sidebar-drawer-open')) return;
    if (document.querySelector('.modal-overlay:not(.hidden)')) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeChatMobileSidebar({ restoreFocus: true });
      return;
    }
    if (event.key !== 'Tab') return;
    const sidebar = document.getElementById('chat-sidebar');
    if (!sidebar) return;
    const focusables = [...sidebar.querySelectorAll('button, input, select, textarea, [tabindex]:not([tabindex="-1"])')]
      .filter((el) => !el.disabled && !el.hidden && el.getClientRects().length);
    if (!focusables.length) return;
    const index = focusables.indexOf(document.activeElement);
    if (event.shiftKey && index <= 0) {
      event.preventDefault();
      focusables[focusables.length - 1].focus();
    } else if (!event.shiftKey && (index === focusables.length - 1 || index < 0)) {
      event.preventDefault();
      focusables[0].focus();
    }
  });

  if (typeof window.matchMedia === 'function') {
    const chatNarrowMq = window.matchMedia('(max-width: 900px)');
    const onChatBreakpointChange = (e) => {
      if (!e.matches) {
        closeChatMobileSidebar({ restoreFocus: false, animate: false });
      }
    };
    if (typeof chatNarrowMq.addEventListener === 'function') {
      chatNarrowMq.addEventListener('change', onChatBreakpointChange);
    }
  }

  document.getElementById('chat-thread-search')?.addEventListener('input', (e) => {
    chatState.threadFilter = e.target.value || '';
    renderChatThreadSidebar();
  });

  document.getElementById('chat-unload-model-btn')?.addEventListener('click', async () => {
    try {
      const needsRefresh = await unloadSummaryModelFromUi();
      if (needsRefresh) {
        renderChatModelPill();
        void refreshAiAddonSettings();
      }
      showAppToast('Local model unloaded from memory.', 'success');
    } catch (error) {
      showAppToast(`Could not unload model: ${error.message}`, 'error');
    }
  });

  document.getElementById('chat-open-ai-settings-btn')?.addEventListener('click', () => {
    openSettingsAtAiAddons();
  });

  document.getElementById('chat-search-history-btn')?.addEventListener('click', () => {
    activateTab('history');
    document.getElementById('meeting-search')?.focus();
  });

  document.getElementById('chat-onboarding-dismiss-btn')?.addEventListener('click', () => {
    dismissSummarySetupPrompts();
  });

  document.getElementById('ask-meeting-in-chat-btn')?.addEventListener('click', () => {
    if (currentMeetingId) {
      void openHistoryMeetingInChat(currentMeetingId);
    }
  });

  const chatInput = document.getElementById('chat-input');
  if (chatInput) {
    chatInput.addEventListener('input', () => {
      autoResizeChatInput();
      renderChatOnboardingAndComposer();
    });
    chatInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        void sendCurrentChatQuestion();
      }
    });
  }

  document.getElementById('chat-send-btn')?.addEventListener('click', () => {
    void sendCurrentChatQuestion();
  });

  document.getElementById('chat-scope-btn')?.addEventListener('click', () => {
    toggleChatScopePopover();
  });

  document.getElementById('chat-scope-all-btn')?.addEventListener('click', () => {
    if (!chatState.scopeDraft) return;
    chatState.scopeDraft.type = 'all';
    chatState.scopeDraft.meetingIds = [];
    renderScopePopover();
  });

  document.getElementById('chat-scope-selected-btn')?.addEventListener('click', () => {
    if (!chatState.scopeDraft) return;
    chatState.scopeDraft.type = 'selected_meetings';
    renderScopePopover();
  });

  document.getElementById('chat-scope-none-btn')?.addEventListener('click', () => {
    if (!chatState.scopeDraft) return;
    chatState.scopeDraft = { type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
    renderScopePopover();
  });

  document.getElementById('chat-scope-clear-context-btn')?.addEventListener('click', async () => {
    await applyChatScope({ type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] });
  });

  document.getElementById('chat-scope-meeting-filter')?.addEventListener('input', (e) => {
    chatState.scopeFilter = e.target.value || '';
    renderScopePopover();
  });

  for (const [id, field] of [['chat-scope-date-from', 'dateFrom'], ['chat-scope-date-to', 'dateTo']]) {
    const input = document.getElementById(id);
    const syncDraft = () => { if (chatState.scopeDraft) chatState.scopeDraft[field] = input.value || null; };
    input?.addEventListener('input', syncDraft);
    input?.addEventListener('change', syncDraft);
  }

  document.getElementById('chat-scope-tags-toggle-btn')?.addEventListener('click', () => {
    chatState.showAllScopeTags = !chatState.showAllScopeTags;
    renderScopePopover();
  });

  document.getElementById('chat-scope-clear-btn')?.addEventListener('click', () => {
    chatState.scopeDraft = { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] };
    chatState.scopeFilter = '';
    chatState.showAllScopeTags = false;
    const filterEl = document.getElementById('chat-scope-meeting-filter');
    if (filterEl) filterEl.value = '';
    renderScopePopover();
  });

  document.getElementById('chat-scope-apply-btn')?.addEventListener('click', async () => {
    const draftType = chatState.scopeDraft?.type;
    if (draftType === 'none') {
      await applyChatScope({ type: 'none', meetingIds: [], dateFrom: null, dateTo: null, tags: [] });
      return;
    }
    const fromVal = document.getElementById('chat-scope-date-from')?.value || null;
    const toVal = document.getElementById('chat-scope-date-to')?.value || null;
    const nextScope = {
      type: draftType === 'selected_meetings' ? 'selected_meetings' : 'all',
      meetingIds: Array.isArray(chatState.scopeDraft?.meetingIds) ? [...chatState.scopeDraft.meetingIds] : [],
      dateFrom: fromVal || null,
      dateTo: toVal || null,
      tags: Array.isArray(chatState.scopeDraft?.tags) ? [...chatState.scopeDraft.tags] : [],
    };
    await applyChatScope(nextScope);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !chatState.popoverOpen) return;
    event.preventDefault();
    toggleChatScopePopover(false);
    document.getElementById('chat-scope-btn')?.focus();
  });

  document.addEventListener('pointerdown', (e) => {
    if (!chatState.popoverOpen) return;
    const popover = document.getElementById('chat-scope-popover');
    const btn = document.getElementById('chat-scope-btn');
    if (popover?.contains(e.target) || btn?.contains(e.target)) {
      return;
    }
    toggleChatScopePopover(false);
  });
}

setupChatWorkspace();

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

function getDefaultCaptureMode() {
  if (typeof normalizeSettingsPreferences === 'function') {
    return normalizeSettingsPreferences(loadSettings()).defaultCaptureMode;
  }
  return 'mic-and-desktop';
}

// ---- Record-page "Test mic" preflight check ----

let micPreflightController = null;
let micPreflightSnapshot = { state: 'idle', active: false, level: 0, meterRatio: 0, message: '', detailMessage: '', deviceMatch: null, testedDeviceName: '' };
let micPreflightMeterSmoothed = 0;
let micPreflightLastAnnouncedKey = '';

function isMicPreflightActiveState(snapshotOrState) {
  if (snapshotOrState && typeof snapshotOrState === 'object') {
    if (typeof snapshotOrState.active === 'boolean') {
      return snapshotOrState.active;
    }
    return snapshotOrState.state === 'requesting' || snapshotOrState.state === 'listening';
  }
  return snapshotOrState === 'requesting' || snapshotOrState === 'listening';
}

function renderMicPreflightState(snapshot) {
  micPreflightSnapshot = snapshot || { state: 'idle', active: false, level: 0, meterRatio: 0, message: '', detailMessage: '', deviceMatch: null, testedDeviceName: '' };
  renderMicPreflightState.activeSnapshot = micPreflightSnapshot;
  const btn = document.getElementById('mic-preflight-btn');
  const statusEl = document.getElementById('mic-preflight-status');
  const meterFill = document.getElementById('mic-preflight-meter-fill');
  const textEl = document.getElementById('mic-preflight-text');

  const active = isMicPreflightActiveState(micPreflightSnapshot);
  const state = micPreflightSnapshot.state || 'idle';
  const isFallback = micPreflightSnapshot.deviceMatch === 'fallback';
  if (btn) {
    btn.textContent = active ? 'Stop test' : 'Test mic';
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  if (!statusEl) return;

  const isDesktopOnly = typeof getDefaultCaptureMode === 'function' && getDefaultCaptureMode() === 'desktop-only';
  statusEl.hidden = isDesktopOnly;
  statusEl.dataset.state = state;
  if (isFallback && state !== 'idle' && state !== 'error' && state !== 'requesting') {
    statusEl.dataset.fallback = 'true';
  } else {
    delete statusEl.dataset.fallback;
  }

  if (meterFill) {
    let ratio = 0;
    if (active && state !== 'requesting' && state !== 'idle' && state !== 'error') {
      if (typeof micPreflightSnapshot.meterRatio === 'number' && Number.isFinite(micPreflightSnapshot.meterRatio)) {
        ratio = Math.max(0, Math.min(1, micPreflightSnapshot.meterRatio));
        micPreflightMeterSmoothed = ratio;
      } else {
        const rawRatio = typeof mapRmsToMeterRatio === 'function'
          ? mapRmsToMeterRatio(micPreflightSnapshot.level)
          : Math.max(0, Math.min(1, (Number(micPreflightSnapshot.level) || 0) * 4.5));
        ratio = typeof smoothMeterRatio === 'function'
          ? smoothMeterRatio(micPreflightMeterSmoothed, rawRatio)
          : rawRatio;
        micPreflightMeterSmoothed = ratio;
      }
    } else {
      micPreflightMeterSmoothed = 0;
    }
    if (meterFill.style) {
      meterFill.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }
  }

  const nextMessage = state === 'idle' ? '' : (micPreflightSnapshot.message || '');
  const nextDetail = state === 'idle' ? '' : (micPreflightSnapshot.detailMessage || nextMessage);
  statusEl.title = nextDetail;
  if (typeof statusEl.setAttribute === 'function') {
    if (nextDetail) {
      statusEl.setAttribute('aria-label', nextDetail);
    } else if (typeof statusEl.removeAttribute === 'function') {
      statusEl.removeAttribute('aria-label');
    }
  }

  if (textEl) {
    // Update the live region only when state, device identity, or visible copy changes.
    const announceKey = `${state}|${micPreflightSnapshot.deviceMatch || ''}|${micPreflightSnapshot.testedDeviceName || ''}|${nextMessage}`;
    if (announceKey !== micPreflightLastAnnouncedKey || textEl.textContent !== nextMessage) {
      micPreflightLastAnnouncedKey = announceKey;
      textEl.textContent = nextMessage;
    }
  }
  if (typeof syncOnboardingMicPreflightState === 'function') {
    syncOnboardingMicPreflightState(micPreflightSnapshot);
  }
}

async function stopMicPreflight({ retainResult = false } = {}) {
  if (micPreflightController && typeof micPreflightController.stop === 'function') {
    return micPreflightController.stop({ retainResult });
  }
  renderMicPreflightState({ state: 'idle', active: false, level: 0, meterRatio: 0, message: '', detailMessage: '', deviceMatch: null, testedDeviceName: '' });
  return undefined;
}

function updateMicPreflightControlsVisibility() {
  const btn = document.getElementById('mic-preflight-btn');
  const statusEl = document.getElementById('mic-preflight-status');
  if (!btn) return;
  const captureMode = getDefaultCaptureMode();
  const isDesktopOnly = captureMode === 'desktop-only';
  const available = typeof isMicPreflightAvailable === 'function'
    ? isMicPreflightAvailable({
      captureMode,
      isRecording: recordingState !== 'idle' && recordingState !== 'initializing',
      isRecordingStopping: recordingState === 'stopping',
      isRecordingCancelling: recordingState === 'cancelling',
    })
    : !isDesktopOnly && recordingState === 'idle';
  const micEl = typeof micSelect !== 'undefined' && micSelect ? micSelect : document.getElementById('mic-select');
  const noMicSelected = Boolean(micEl && String(micEl.value || '').trim() === '');

  btn.hidden = isDesktopOnly;
  btn.disabled = !available || noMicSelected || isInitializing || !recordingHydrated || rendererQuitCommitted;
  if (noMicSelected && !isDesktopOnly) {
    btn.title = 'Select a microphone first';
    if (typeof btn.setAttribute === 'function') {
      btn.setAttribute('aria-description', 'Select a microphone first');
    }
  } else {
    btn.title = 'Check microphone signal before recording';
    if (typeof btn.removeAttribute === 'function') {
      btn.removeAttribute('aria-description');
    }
  }
  if (statusEl) {
    statusEl.hidden = isDesktopOnly;
  }
  if (isDesktopOnly || !available || noMicSelected) {
    const activeSnap = renderMicPreflightState.activeSnapshot;
    if (activeSnap && activeSnap.state && activeSnap.state !== 'idle') {
      void stopMicPreflight({ retainResult: false });
    }
  }
}

function setupMicPreflightControls() {
  const btn = document.getElementById('mic-preflight-btn');
  if (!btn || btn.dataset.bound === 'true') return;
  btn.dataset.bound = 'true';

  btn.addEventListener('click', async () => {
    if (isMicPreflightActiveState(micPreflightSnapshot)) {
      await stopMicPreflight({ retainResult: true });
      return;
    }
    if (typeof createMicPreflightController !== 'function') {
      return;
    }
    const selectedId = micSelect ? String(micSelect.value || '').trim() : '';
    if (!selectedId) {
      updateMicPreflightControlsVisibility();
      return;
    }
    if (!micPreflightController) {
      micPreflightController = createMicPreflightController({
        getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
        enumerateDevices: () => (
          navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function'
            ? navigator.mediaDevices.enumerateDevices()
            : Promise.resolve([])
        ),
        createAudioContext: () => {
          const AudioCtx = window.AudioContext || window.webkitAudioContext;
          return new AudioCtx();
        },
        onStateChange: renderMicPreflightState,
      });
    }
    const selectedOption = micSelect && micSelect.options && micSelect.selectedIndex >= 0
      ? micSelect.options[micSelect.selectedIndex]
      : null;
    const rawDeviceName = selectedOption?.dataset?.deviceName
      || (selectedOption ? String(selectedOption.textContent || '').replace(/\s*\(\d+\s*Hz\)\s*$/i, '').trim() : '');
    const isDefault = Boolean(
      selectedOption?.dataset?.isDefault === 'true'
      || (lastDefaultInputId !== null && selectedId === lastDefaultInputId),
    );
    await micPreflightController.start({
      captureMode: getDefaultCaptureMode(),
      isRecording: recordingState !== 'idle',
      isRecordingStopping: recordingState === 'stopping',
      isRecordingCancelling: recordingState === 'cancelling',
      selectedMicId: selectedId,
      selectedMicLabel: rawDeviceName,
      isSystemDefault: isDefault,
    });
  });

  if (typeof registerCleanup === 'function') {
    registerCleanup(() => {
      void stopMicPreflight();
    });
  }
  updateMicPreflightControlsVisibility();
}

// ---- Settings: Recording, Transcription, and Export Preferences Sync ----

function syncRecordingAndExportSettingsControls() {
  const prefs = typeof normalizeSettingsPreferences === 'function'
    ? normalizeSettingsPreferences(loadSettings())
    : {
      defaultCaptureMode: 'mic-and-desktop',
      language: 'en',
      model: 'small',
      defaultExportFormat: 'md',
      exportIncludeTimestamps: true,
      exportIncludeSpeakers: true,
    };

  const captureModeSelect = document.getElementById('settings-default-capture-mode');
  if (captureModeSelect) captureModeSelect.value = prefs.defaultCaptureMode;

  const exportFormatSelect = document.getElementById('settings-default-export-format');
  if (exportFormatSelect) exportFormatSelect.value = prefs.defaultExportFormat;

  const timestampsCheckbox = document.getElementById('settings-export-include-timestamps');
  if (timestampsCheckbox) timestampsCheckbox.checked = prefs.exportIncludeTimestamps !== false;

  const speakersCheckbox = document.getElementById('settings-export-include-speakers');
  if (speakersCheckbox) speakersCheckbox.checked = prefs.exportIncludeSpeakers !== false;

  syncTranscriptionLanguageControls();
  updateMicPreflightControlsVisibility();
}

function setupRecordingAndExportSettings() {
  const captureModeSelect = document.getElementById('settings-default-capture-mode');
  if (captureModeSelect && captureModeSelect.dataset.bound !== 'true') {
    captureModeSelect.dataset.bound = 'true';
    captureModeSelect.addEventListener('change', () => {
      const nextMode = captureModeSelect.value;
      saveSettings({ defaultCaptureMode: nextMode });
      if (nextMode === 'desktop-only') {
        void stopMicPreflight();
      }
      updateMicPreflightControlsVisibility();
    });
  }

  const settingsLangSelect = document.getElementById('settings-default-language');
  if (settingsLangSelect && settingsLangSelect.dataset.bound !== 'true') {
    settingsLangSelect.dataset.bound = 'true';
    settingsLangSelect.addEventListener('change', () => {
      persistTranscriptionEnginePreferences({ transcriptionLanguage: settingsLangSelect.value });
    });
  }

  const exportFormatSelect = document.getElementById('settings-default-export-format');
  if (exportFormatSelect && exportFormatSelect.dataset.bound !== 'true') {
    exportFormatSelect.dataset.bound = 'true';
    exportFormatSelect.addEventListener('change', () => {
      saveSettings({ defaultExportFormat: exportFormatSelect.value });
    });
  }

  const timestampsCheckbox = document.getElementById('settings-export-include-timestamps');
  if (timestampsCheckbox && timestampsCheckbox.dataset.bound !== 'true') {
    timestampsCheckbox.dataset.bound = 'true';
    timestampsCheckbox.addEventListener('change', () => {
      saveSettings({ exportIncludeTimestamps: Boolean(timestampsCheckbox.checked) });
    });
  }

  const speakersCheckbox = document.getElementById('settings-export-include-speakers');
  if (speakersCheckbox && speakersCheckbox.dataset.bound !== 'true') {
    speakersCheckbox.dataset.bound = 'true';
    speakersCheckbox.addEventListener('change', () => {
      saveSettings({ exportIncludeSpeakers: Boolean(speakersCheckbox.checked) });
    });
  }

  syncRecordingAndExportSettingsControls();
}

// ---- Settings: Storage & Data + ZIP64 Export Privacy Modal ----

let dataExportInProgress = false;
let dataExportTriggerElement = null;

function setStorageActionStatus(message, isError = false) {
  const el = document.getElementById('storage-action-status');
  if (!el) return;
  if (!message) {
    el.textContent = '';
    el.hidden = true;
    el.classList.remove('error');
    return;
  }
  el.textContent = message;
  el.hidden = false;
  el.classList.toggle('error', Boolean(isError));
}

async function refreshStorageUsage() {
  if (!window.electronAPI || typeof window.electronAPI.getStorageUsage !== 'function') {
    return;
  }
  const refreshBtn = document.getElementById('storage-refresh-btn');
  if (refreshBtn) refreshBtn.disabled = true;
  try {
    const usage = await window.electronAPI.getStorageUsage();
    const rows = typeof buildStorageBreakdownRows === 'function'
      ? buildStorageBreakdownRows(usage)
      : [];
    for (const row of rows) {
      const valueEl = document.querySelector(`[data-storage-category="${row.id}"]`);
      if (valueEl) {
        valueEl.textContent = row.formattedBytes;
      }
    }
    const totalEl = document.getElementById('storage-usage-total');
    if (totalEl) {
      const totalBytes = usage && usage.totalBytes != null
        ? usage.totalBytes
        : rows.reduce((sum, r) => sum + (r.bytes || 0), 0);
      totalEl.textContent = typeof formatStorageBytes === 'function'
        ? formatStorageBytes(totalBytes)
        : String(totalBytes);
    }
    renderRetiredWhisperCaches(usage);
  } catch (error) {
    console.error('Failed to get storage usage:', error);
    setStorageActionStatus(`Could not calculate storage usage: ${error.message || error}`, true);
  } finally {
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

function renderRetiredWhisperCaches(usage) {
  const section = document.getElementById('storage-retired-whisper');
  const list = document.getElementById('storage-retired-whisper-list');
  if (!section || !list) return;
  const rows = typeof buildRetiredWhisperCacheRows === 'function'
    ? buildRetiredWhisperCacheRows(usage)
    : [];
  list.replaceChildren();
  section.hidden = rows.length === 0;
  for (const row of rows) {
    const item = document.createElement('div');
    item.className = 'info-row';
    const label = document.createElement('span');
    label.className = 'info-label';
    label.textContent = row.label;
    if (row.path) label.title = row.path;
    const value = document.createElement('span');
    value.className = 'info-value';
    value.textContent = row.formattedBytes;
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'btn btn-secondary btn-small';
    removeBtn.textContent = 'Remove';
    removeBtn.setAttribute('aria-label', `Remove ${row.label} (${row.formattedBytes})`);
    removeBtn.addEventListener('click', () => {
      void removeRetiredWhisperCacheRow(row, removeBtn);
    });
    item.append(label, value, removeBtn);
    list.appendChild(item);
  }
}

async function removeRetiredWhisperCacheRow(row, button) {
  if (!window.electronAPI || typeof window.electronAPI.removeRetiredWhisperCache !== 'function') return;
  const confirmed = confirm(
    `Remove ${row.label} (${row.formattedBytes})?\n\n`
    + `This deletes ${row.path || 'the model folder'} from the shared Hugging Face cache. `
    + 'AvaNevis no longer uses it. If another app on this computer uses this Whisper model, it will need to download it again.\n\n'
    + 'Recordings, transcripts, summaries, and other models are not affected.',
  );
  if (!confirmed) return;
  if (button) button.disabled = true;
  setStorageActionStatus(`Removing ${row.label}…`);
  try {
    const result = await window.electronAPI.removeRetiredWhisperCache(row.id);
    if (result && result.success) {
      const freed = typeof formatStorageBytes === 'function'
        ? formatStorageBytes(result.freedBytes)
        : `${result.freedBytes || 0} B`;
      setStorageActionStatus(result.removed ? `Removed ${row.label} (${freed} freed).` : `${row.label} was already removed.`);
      await refreshStorageUsage();
    } else {
      setStorageActionStatus((result && result.error) || `Could not remove ${row.label} right now.`, true);
      if (button) button.disabled = false;
    }
  } catch (error) {
    setStorageActionStatus(`Could not remove ${row.label}: ${error.message || error}`, true);
    if (button) button.disabled = false;
  }
}

function updateDataExportProgressUi(progress) {
  const progressBar = document.getElementById('data-export-zip-progress-bar');
  const progressTrack = document.getElementById('data-export-zip-progress-track');
  const progressText = document.getElementById('data-export-zip-progress-text');
  if (!progress || typeof progress !== 'object') return;
  const pct = Number.isFinite(Number(progress.percent))
    ? Math.max(0, Math.min(100, Math.round(Number(progress.percent))))
    : 0;
  if (progressBar) progressBar.style.width = `${pct}%`;
  if (progressTrack) progressTrack.setAttribute('aria-valuenow', String(pct));
  if (progressText) {
    const completed = Number(progress.completedFiles) || 0;
    const total = Number(progress.totalFiles) || 0;
    const phaseLabel = progress.phase === 'finalizing'
      ? 'Finalizing archive…'
      : progress.phase === 'scanning'
        ? 'Scanning local data…'
        : total > 0
          ? `Archiving (${completed}/${total}) — ${progress.currentFile || ''}`.trim()
          : `Exporting… ${pct}%`;
    progressText.textContent = phaseLabel;
  }
}

function openDataExportZipModal(triggerElement = null) {
  const modal = document.getElementById('data-export-zip-modal');
  const progressEl = document.getElementById('data-export-zip-progress');
  const errorEl = document.getElementById('data-export-zip-error');
  const cancelBtn = document.getElementById('data-export-zip-cancel-btn');
  const cancelExportBtn = document.getElementById('data-export-zip-cancel-export-btn');
  const confirmBtn = document.getElementById('data-export-zip-confirm-btn');
  if (!modal) return;

  dataExportTriggerElement = triggerElement || document.activeElement;
  dataExportInProgress = false;
  if (progressEl) progressEl.hidden = true;
  if (errorEl) {
    errorEl.textContent = '';
    errorEl.hidden = true;
  }
  if (cancelBtn) {
    cancelBtn.hidden = false;
    cancelBtn.disabled = false;
  }
  if (cancelExportBtn) {
    cancelExportBtn.hidden = true;
    cancelExportBtn.disabled = false;
  }
  if (confirmBtn) {
    confirmBtn.hidden = false;
    confirmBtn.disabled = false;
  }
  modal.classList.remove('hidden');
  document.getElementById('data-export-zip-title')?.focus();
}

function closeDataExportZipModal({ restoreFocus = true } = {}) {
  if (dataExportInProgress) return;
  const modal = document.getElementById('data-export-zip-modal');
  if (!modal) return;
  modal.classList.add('hidden');
  const trigger = dataExportTriggerElement;
  dataExportTriggerElement = null;
  if (restoreFocus && trigger && typeof trigger.focus === 'function' && !trigger.disabled) {
    trigger.focus();
  }
}

function setupStorageAndZipExportSettings() {
  const refreshBtn = document.getElementById('storage-refresh-btn');
  if (refreshBtn && refreshBtn.dataset.bound !== 'true') {
    refreshBtn.dataset.bound = 'true';
    refreshBtn.addEventListener('click', () => {
      setStorageActionStatus('');
      void refreshStorageUsage();
    });
  }

  const openFolderBtn = document.getElementById('storage-open-folder-btn');
  if (openFolderBtn && openFolderBtn.dataset.bound !== 'true') {
    openFolderBtn.dataset.bound = 'true';
    openFolderBtn.addEventListener('click', async () => {
      if (!window.electronAPI || typeof window.electronAPI.openDataFolder !== 'function') return;
      try {
        const result = await window.electronAPI.openDataFolder();
        if (result && result.success === false) {
          setStorageActionStatus(`Could not open data folder: ${result.error || 'unknown error'}`, true);
        }
      } catch (error) {
        setStorageActionStatus(`Could not open data folder: ${error.message || error}`, true);
      }
    });
  }

  const clearCachesBtn = document.getElementById('storage-clear-caches-btn');
  if (clearCachesBtn && clearCachesBtn.dataset.bound !== 'true') {
    clearCachesBtn.dataset.bound = 'true';
    clearCachesBtn.addEventListener('click', async () => {
      if (!window.electronAPI || typeof window.electronAPI.clearTransientCaches !== 'function') return;
      const confirmed = confirm(
        'Clear transient caches?\n\nThis removes leftover temporary download files. Any AI model download that was interrupted will start again from the beginning.\n\nRecordings, transcripts, summaries, chat history, and installed AI models will not be affected.',
      );
      if (!confirmed) return;
      clearCachesBtn.disabled = true;
      setStorageActionStatus('Clearing transient caches…');
      try {
        const result = await window.electronAPI.clearTransientCaches();
        if (result && result.success) {
          const freed = typeof formatStorageBytes === 'function'
            ? formatStorageBytes(result.freedBytes)
            : `${result.freedBytes || 0} B`;
          const count = Number(result.removedCount) || 0;
          setStorageActionStatus(
            count > 0
              ? `Cleared ${count} cached item${count === 1 ? '' : 's'} (${freed} freed).`
              : 'Transient caches are already clean.',
          );
          await refreshStorageUsage();
        } else {
          setStorageActionStatus((result && result.error) || 'Could not clear transient caches right now.', true);
        }
      } catch (error) {
        setStorageActionStatus(`Could not clear transient caches: ${error.message || error}`, true);
      } finally {
        clearCachesBtn.disabled = false;
      }
    });
  }

  const exportZipBtn = document.getElementById('storage-export-zip-btn');
  if (exportZipBtn && exportZipBtn.dataset.bound !== 'true') {
    exportZipBtn.dataset.bound = 'true';
    exportZipBtn.addEventListener('click', () => {
      openDataExportZipModal(exportZipBtn);
    });
  }

  const modal = document.getElementById('data-export-zip-modal');
  if (modal && modal.dataset.bound !== 'true') {
    modal.dataset.bound = 'true';

    const cancelBtn = document.getElementById('data-export-zip-cancel-btn');
    const cancelExportBtn = document.getElementById('data-export-zip-cancel-export-btn');
    const confirmBtn = document.getElementById('data-export-zip-confirm-btn');
    const progressEl = document.getElementById('data-export-zip-progress');
    const errorEl = document.getElementById('data-export-zip-error');

    if (window.electronAPI && typeof window.electronAPI.onDataExportProgress === 'function') {
      registerCleanup(window.electronAPI.onDataExportProgress((progress) => {
        if (dataExportInProgress) {
          updateDataExportProgressUi(progress);
        }
      }));
    }

    cancelBtn?.addEventListener('click', () => closeDataExportZipModal());

    cancelExportBtn?.addEventListener('click', async () => {
      if (!dataExportInProgress || !window.electronAPI || typeof window.electronAPI.cancelDataExport !== 'function') {
        return;
      }
      cancelExportBtn.disabled = true;
      cancelExportBtn.textContent = 'Cancelling…';
      try {
        await window.electronAPI.cancelDataExport();
      } catch (_err) {
        // Handled by export promise resolution.
      }
    });

    confirmBtn?.addEventListener('click', async () => {
      if (dataExportInProgress || !window.electronAPI || typeof window.electronAPI.exportUserDataZip !== 'function') {
        return;
      }
      dataExportInProgress = true;
      if (errorEl) {
        errorEl.textContent = '';
        errorEl.hidden = true;
      }
      if (progressEl) progressEl.hidden = false;
      updateDataExportProgressUi({ phase: 'scanning', percent: 0, completedFiles: 0, totalFiles: 0 });
      if (cancelBtn) cancelBtn.hidden = true;
      if (confirmBtn) confirmBtn.hidden = true;
      if (cancelExportBtn) {
        cancelExportBtn.hidden = false;
        cancelExportBtn.disabled = false;
        cancelExportBtn.textContent = 'Cancel export';
      }

      const settingsSnapshot = typeof buildPortableSettingsSnapshot === 'function'
        ? buildPortableSettingsSnapshot(loadSettings())
        : {};

      try {
        const result = await window.electronAPI.exportUserDataZip({ settingsSnapshot });
        dataExportInProgress = false;
        if (result && result.cancelled) {
          closeDataExportZipModal();
          setStorageActionStatus('Data export cancelled.');
          return;
        }
        if (result && result.success) {
          closeDataExportZipModal();
          const count = Number(result.fileCount) || 0;
          const totalBytes = result.totalBytes != null ? result.totalBytes : result.totalUncompressedBytes;
          const size = typeof formatStorageBytes === 'function' && totalBytes != null
            ? ` (${formatStorageBytes(totalBytes)})`
            : '';
          const destination = result.filePath || result.path || 'ZIP archive';
          setStorageActionStatus(`Exported ${count} files${size} to ${destination}.`);
          return;
        }
        const message = (result && result.error) || 'Data export failed.';
        if (errorEl) {
          errorEl.textContent = message;
          errorEl.hidden = false;
        }
      } catch (error) {
        dataExportInProgress = false;
        if (errorEl) {
          errorEl.textContent = `Data export failed: ${error.message || error}`;
          errorEl.hidden = false;
        }
      } finally {
        dataExportInProgress = false;
        if (progressEl) progressEl.hidden = true;
        if (cancelBtn) cancelBtn.hidden = false;
        if (confirmBtn) confirmBtn.hidden = false;
        if (cancelExportBtn) {
          cancelExportBtn.hidden = true;
          cancelExportBtn.disabled = false;
          cancelExportBtn.textContent = 'Cancel export';
        }
      }
    });

    modal.addEventListener('click', (event) => {
      if (event.target === modal && !dataExportInProgress) {
        closeDataExportZipModal({ restoreFocus: false });
      }
    });

    modal.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !dataExportInProgress) {
        event.preventDefault();
        closeDataExportZipModal();
      }
    });
  }
}


// ============================================================================
// Guided First-Launch Onboarding Wizard (Explicit Downloads, Store-Safe)
// ============================================================================

let onboardingWizardOpen = false;
let onboardingWizardMode = 'first-launch';
let onboardingWizardSteps = [];
let onboardingWizardStepIndex = 0;
let onboardingWizardTriggerEl = null;
let onboardingWizardInertEls = [];
let onboardingSelectedParakeetAdapterId = '';
let onboardingSelectedEngineId = '';
let onboardingExpandedEngineId = null;
let onboardingSelectedQwenModelId = '';
let onboardingSelectedSummaryModelId = '';
let onboardingCudaRechecking = false;
let onboardingCudaRecheckError = '';
let onboardingWizardListenersBound = false;

function getOnboardingHardwareContext() {
  const hasPromptCtx = typeof homePromptContext !== 'undefined' && homePromptContext;
  const isStoreBuild = Boolean(
    typeof cachedDistributionMode !== 'undefined'
    && cachedDistributionMode
    && cachedDistributionMode.isStoreBuild,
  );
  return {
    platform: typeof getRendererPlatform === 'function' ? getRendererPlatform() : '',
    arch: hasPromptCtx && homePromptContext.arch ? homePromptContext.arch : '',
    isStoreBuild,
    hasNvidiaGpu: Boolean(hasPromptCtx && homePromptContext.hasNvidiaGpu),
    gpuInfo: typeof lastGpuCheckInfo !== 'undefined' ? lastGpuCheckInfo : null,
    cudaInfo: typeof lastCudaCheckInfo !== 'undefined' ? lastCudaCheckInfo : null,
    systemCuda: typeof lastStoreSystemCudaStatus !== 'undefined' ? lastStoreSystemCudaStatus : null,
    parakeetStatus: typeof parakeetEngineStatus !== 'undefined' ? parakeetEngineStatus : null,
    parakeetCudaStatus: typeof parakeetCudaMigrationStatus !== 'undefined' ? parakeetCudaMigrationStatus : null,
    qwenStatus: typeof qwenEngineStatus !== 'undefined' ? qwenEngineStatus : null,
    aiStatus: typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null,
  };
}

function getOnboardingModalFocusableElements(modal) {
  if (!modal || typeof modal.querySelectorAll !== 'function') return [];
  const root = modal.querySelector('.onboarding-wizard-content') || modal;
  const selector = 'button:not([disabled]), select:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
  return Array.from(root.querySelectorAll(selector)).filter((el) => {
    if (!el || el.hidden) return false;
    let node = el;
    while (node && node !== root) {
      if (node.hidden) return false;
      if (node.inert || (typeof node.hasAttribute === 'function' && node.hasAttribute('inert'))) return false;
      if (node.classList && node.classList.contains('hidden')) return false;
      node = node.parentElement;
    }
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      if (style && (style.display === 'none' || style.visibility === 'hidden')) {
        return false;
      }
    }
    return true;
  });
}

function setOnboardingBadge(el, label, tone) {
  if (!el) return;
  el.textContent = label || '';
  el.classList.remove('enabled', 'disabled', 'installing');
  if (tone === 'ready') el.classList.add('enabled');
  else if (tone === 'active') el.classList.add('installing');
  // 'disabled' is the amber warning style. Optional and unavailable items keep the neutral badge.
  else if (tone === 'warning') el.classList.add('disabled');
}

function announceOnboardingStep(steps, index) {
  const liveEl = document.getElementById('onboarding-wizard-live');
  if (!liveEl) return;
  const text = typeof buildOnboardingStepAnnouncement === 'function'
    ? buildOnboardingStepAnnouncement(steps, index)
    : '';
  liveEl.textContent = '';
  if (text) {
    setTimeout(() => {
      if (onboardingWizardOpen && liveEl) {
        liveEl.textContent = text;
      }
    }, 20);
  }
}

function syncOnboardingAudioDevices() {
  const modalSelect = document.getElementById('onboarding-mic-select');
  const mainMic = typeof micSelect !== 'undefined' && micSelect ? micSelect : document.getElementById('mic-select');
  if (!modalSelect || !mainMic || !mainMic.options) return;

  const fragment = document.createDocumentFragment();
  for (const opt of Array.from(mainMic.options)) {
    const clone = document.createElement('option');
    clone.value = String(opt.value);
    clone.textContent = opt.textContent;
    if (opt.dataset?.deviceName) clone.dataset.deviceName = opt.dataset.deviceName;
    if (opt.dataset?.isDefault) clone.dataset.isDefault = opt.dataset.isDefault;
    fragment.appendChild(clone);
  }
  modalSelect.replaceChildren(fragment);
  modalSelect.value = String(mainMic.value || '');
}

function syncOnboardingMicPreflightState(snapshot) {
  const btn = document.getElementById('onboarding-mic-preflight-btn');
  const statusEl = document.getElementById('onboarding-mic-preflight-status');
  const meterFill = document.getElementById('onboarding-mic-preflight-meter-fill');
  const textEl = document.getElementById('onboarding-mic-preflight-text');
  if (!btn || !statusEl) return;

  const snap = snapshot || { state: 'idle', active: false, meterRatio: 0, message: '', detailMessage: '' };
  const active = typeof isMicPreflightActiveState === 'function'
    ? isMicPreflightActiveState(snap)
    : Boolean(snap.active);
  const state = snap.state || 'idle';
  const captureMode = typeof getDefaultCaptureMode === 'function' ? getDefaultCaptureMode() : 'mic-and-desktop';
  const isDesktopOnly = captureMode === 'desktop-only';
  const modalMic = document.getElementById('onboarding-mic-select');
  const hasMic = Boolean(modalMic && String(modalMic.value || '').trim() !== '');

  btn.textContent = active ? 'Stop test' : 'Test mic';
  btn.classList.toggle('is-active', active);
  btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  btn.disabled = isDesktopOnly || !hasMic || recordingState !== 'idle';

  const showStatus = !isDesktopOnly && state !== 'idle';
  statusEl.hidden = !showStatus;
  statusEl.dataset.state = state;
  if (meterFill && meterFill.style) {
    const ratio = active && typeof snap.meterRatio === 'number' && Number.isFinite(snap.meterRatio)
      ? Math.max(0, Math.min(1, snap.meterRatio))
      : 0;
    meterFill.style.transform = `scaleX(${ratio.toFixed(4)})`;
  }
  if (textEl) {
    textEl.textContent = state === 'idle' ? '' : (snap.message || '');
  }
}

function renderOnboardingCudaStep(ctx) {
  if (typeof buildOnboardingCudaStepView !== 'function') return;
  const view = buildOnboardingCudaStepView({
    ...ctx,
    isRechecking: onboardingCudaRechecking,
    recheckError: onboardingCudaRecheckError,
  });

  setOnboardingBadge(document.getElementById('onboarding-cuda-badge'), view.badgeText, view.badgeTone);
  const summaryEl = document.getElementById('onboarding-cuda-summary');
  if (summaryEl) summaryEl.textContent = view.summary || '';

  const compEl = document.getElementById('onboarding-cuda-components');
  if (compEl) {
    const frag = document.createDocumentFragment();
    for (const item of view.components || []) {
      const row = document.createElement('div');
      row.className = 'onboarding-kv-row';
      const label = document.createElement('span');
      label.className = 'onboarding-kv-label';
      label.textContent = item.label;
      const value = document.createElement('span');
      value.className = `onboarding-kv-value${item.tone === 'success' ? ' is-success' : (item.tone === 'warning' ? ' is-warning' : '')}`;
      value.textContent = item.detail ? `${item.value} (${item.detail})` : item.value;
      row.appendChild(label);
      row.appendChild(value);
      frag.appendChild(row);
    }
    compEl.replaceChildren(frag);
  }

  const titleEl = document.getElementById('onboarding-cuda-guidance-title');
  const bodyEl = document.getElementById('onboarding-cuda-guidance-body');
  if (titleEl) titleEl.textContent = view.guidanceTitle || '';
  if (bodyEl) bodyEl.textContent = view.guidanceBody || '';

  const linksEl = document.getElementById('onboarding-cuda-links');
  if (linksEl) {
    if (typeof renderOfficialGuidanceLinks === 'function') {
      renderOfficialGuidanceLinks(linksEl, view.links || []);
    } else {
      linksEl.replaceChildren();
    }
    linksEl.hidden = !view.links || view.links.length === 0;
  }

  const legacyEl = document.getElementById('onboarding-cuda-legacy-note');
  if (legacyEl) {
    legacyEl.textContent = view.legacyCudaNote || '';
    legacyEl.hidden = !view.legacyCudaNote;
  }

  const recheckBtn = document.getElementById('onboarding-cuda-recheck-btn');
  if (recheckBtn) {
    recheckBtn.hidden = !view.showRecheckButton;
    recheckBtn.disabled = Boolean(view.recheckDisabled);
    recheckBtn.textContent = view.recheckButtonLabel || 'Re-check system CUDA';
  }

  const openSettingsBtn = document.getElementById('onboarding-cuda-open-settings-btn');
  if (openSettingsBtn) {
    openSettingsBtn.hidden = !view.showOpenSettingsLink;
  }
}

function getOnboardingTranscriptionView(ctx) {
  if (typeof buildOnboardingTranscriptionStepView !== 'function') return null;
  return buildOnboardingTranscriptionStepView({
    ...ctx,
    selectedAdapterId: onboardingSelectedParakeetAdapterId,
    savedAdapterId: transcriptionEnginePreferences?.parakeet?.adapterId || '',
    setupBlocked: cudaMigrationUiState.busy,
    ...getParakeetSetupActivity(),
    error: typeof parakeetEngineOperationError !== 'undefined' ? parakeetEngineOperationError : '',
    formatBytes,
  });
}

function getOnboardingQwenView(ctx) {
  if (typeof buildOnboardingQwenStepView !== 'function') return null;
  return buildOnboardingQwenStepView({
    qwenStatus: ctx?.qwenStatus ?? (typeof qwenEngineStatus !== 'undefined' ? qwenEngineStatus : null),
    selectedModelId: onboardingSelectedQwenModelId,
    savedModelId: transcriptionEnginePreferences?.qwen3Asr?.modelId || '',
    operation: typeof qwenEngineOperation !== 'undefined' ? qwenEngineOperation : null,
    operationModelId: typeof qwenEngineOperationModelId !== 'undefined' ? qwenEngineOperationModelId : '',
    progress: typeof qwenSetupProgress !== 'undefined' ? qwenSetupProgress : null,
    error: typeof qwenEngineOperationError !== 'undefined' ? qwenEngineOperationError : '',
    cancelRequested: Boolean(typeof qwenSetupCancelRequested !== 'undefined' && qwenSetupCancelRequested),
    setupBlocked: Boolean(typeof cudaMigrationUiState !== 'undefined' && cudaMigrationUiState && cudaMigrationUiState.busy),
    formatBytes,
  });
}

function setOnboardingEngineDrawerState(card, trigger, drawer, { selected, expanded, disabled }) {
  if (!card || !trigger || !drawer) return;
  if (!expanded && typeof document !== 'undefined' && drawer.contains && drawer.contains(document.activeElement)) {
    trigger.focus?.({ preventScroll: true });
  }
  card.classList.toggle('is-selected', Boolean(selected));
  card.classList.toggle('is-expanded', Boolean(expanded));
  trigger.setAttribute('aria-pressed', selected ? 'true' : 'false');
  trigger.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  trigger.disabled = Boolean(disabled);
  drawer.inert = !expanded;
  if (expanded) {
    drawer.removeAttribute?.('inert');
  } else {
    drawer.setAttribute?.('inert', '');
  }
}

function toggleOnboardingEngineCard(engineId) {
  const normalized = engineId === 'qwen3-asr' ? 'qwen3-asr' : 'parakeet';
  const parakeetBusy = Boolean(getParakeetSetupActivity()?.operation);
  const qwenBusy = Boolean(typeof qwenEngineOperation !== 'undefined' && qwenEngineOperation);
  if (parakeetBusy || qwenBusy) return;

  if (onboardingExpandedEngineId === normalized) {
    onboardingExpandedEngineId = null;
  } else {
    onboardingSelectedEngineId = normalized;
    onboardingExpandedEngineId = normalized;
    if (normalized === 'qwen3-asr' && qwenEngineStatus === null && typeof refreshQwen3AsrEngineStatus === 'function') {
      void refreshQwen3AsrEngineStatus();
    }
  }
  renderOnboardingWizard();
}

function renderOnboardingTranscriptionStep(view, qwenView = null) {
  if (!view) return;
  const effectiveQwen = qwenView
    || (typeof getOnboardingQwenView === 'function' && typeof getOnboardingHardwareContext === 'function'
      ? getOnboardingQwenView(getOnboardingHardwareContext())
      : null);
  const anyEngineBusy = Boolean(view.isBusy || (effectiveQwen && effectiveQwen.isBusy));
  if (typeof onboardingSelectedEngineId !== 'undefined' && typeof onboardingExpandedEngineId !== 'undefined') {
    if (view.isBusy) {
      onboardingSelectedEngineId = 'parakeet';
      onboardingExpandedEngineId = 'parakeet';
    } else if (effectiveQwen && effectiveQwen.isBusy) {
      onboardingSelectedEngineId = 'qwen3-asr';
      onboardingExpandedEngineId = 'qwen3-asr';
    }
  }

  const hasQuerySelector = typeof document !== 'undefined' && typeof document.querySelector === 'function';
  if (hasQuerySelector && typeof setOnboardingEngineDrawerState === 'function') {
    const parakeetCard = document.querySelector('#onboarding-step-transcription .onboarding-engine-card[data-engine="parakeet-v3"]');
    const parakeetTrigger = document.getElementById('onboarding-parakeet-trigger');
    const parakeetDrawer = document.getElementById('onboarding-parakeet-drawer');
    const qwenCard = document.querySelector('#onboarding-step-transcription .onboarding-engine-card[data-engine="qwen3-asr"]');
    const qwenTrigger = document.getElementById('onboarding-qwen-trigger');
    const qwenDrawer = document.getElementById('onboarding-qwen-drawer');
    const selectedEngine = typeof onboardingSelectedEngineId !== 'undefined' ? onboardingSelectedEngineId : '';
    const expandedEngine = typeof onboardingExpandedEngineId !== 'undefined' ? onboardingExpandedEngineId : null;

    setOnboardingEngineDrawerState(parakeetCard, parakeetTrigger, parakeetDrawer, {
      selected: selectedEngine === 'parakeet',
      expanded: expandedEngine === 'parakeet',
      disabled: anyEngineBusy,
    });
    setOnboardingEngineDrawerState(qwenCard, qwenTrigger, qwenDrawer, {
      selected: selectedEngine === 'qwen3-asr',
      expanded: expandedEngine === 'qwen3-asr',
      disabled: anyEngineBusy,
    });
  }

  const parakeetBadge = document.getElementById('onboarding-parakeet-badge');
  if (parakeetBadge) {
    parakeetBadge.hidden = !view.isReady;
    if (view.isReady) setOnboardingBadge(parakeetBadge, 'Ready', 'ready');
  }
  const qwenBadge = document.getElementById('onboarding-qwen-badge');
  if (qwenBadge) {
    const qwenReady = Boolean(effectiveQwen && effectiveQwen.anyReady);
    qwenBadge.hidden = !qwenReady;
    if (qwenReady) setOnboardingBadge(qwenBadge, 'Ready', 'ready');
  }

  const parakeetReadyNote = document.getElementById('onboarding-parakeet-ready-note');
  if (parakeetReadyNote) {
    parakeetReadyNote.hidden = !view.isReady;
  }

  const variantTitleEl = document.getElementById('onboarding-parakeet-variant-title');
  if (variantTitleEl) {
    variantTitleEl.textContent = view.variantTitle || '';
    variantTitleEl.hidden = view.isReady || !view.variantTitle;
  }

  const variantDetailEl = document.getElementById('onboarding-parakeet-variant-detail');
  if (variantDetailEl) {
    variantDetailEl.textContent = view.variantDetail || '';
    variantDetailEl.hidden = !view.variantDetail || view.showVariantPicker;
  }

  const variantsEl = document.getElementById('onboarding-parakeet-variants');
  if (variantsEl) {
    if (view.showVariantPicker && view.variants.length > 0) {
      const frag = document.createDocumentFragment();
      for (const variant of view.variants) {
        const label = document.createElement('label');
        label.className = `onboarding-radio-option${variant.selected ? ' is-selected' : ''}${view.isBusy ? ' is-disabled' : ''}`;
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'onboarding-parakeet-variant';
        radio.value = variant.adapterId;
        radio.checked = Boolean(variant.selected);
        radio.disabled = Boolean(view.isBusy || view.setupDisabled);
        radio.addEventListener('change', () => {
          if (!radio.checked) return;
          onboardingSelectedParakeetAdapterId = variant.adapterId;
          renderOnboardingWizard();
        });

        const copy = document.createElement('div');
        copy.className = 'onboarding-radio-copy';
        const head = document.createElement('div');
        head.className = 'onboarding-radio-head';
        const title = document.createElement('span');
        title.className = 'onboarding-radio-title';
        title.textContent = variant.label;
        const meta = document.createElement('span');
        meta.className = 'onboarding-radio-meta';
        const sizeSpan = document.createElement('span');
        sizeSpan.className = 'onboarding-pill';
        sizeSpan.textContent = variant.sizeLabel;
        meta.appendChild(sizeSpan);
        head.appendChild(title);
        head.appendChild(meta);

        const detail = document.createElement('span');
        detail.className = 'onboarding-radio-detail';
        detail.textContent = variant.detail;

        copy.appendChild(head);
        copy.appendChild(detail);
        label.appendChild(radio);
        label.appendChild(copy);
        frag.appendChild(label);
      }
      variantsEl.replaceChildren(frag);
      variantsEl.hidden = false;
    } else {
      variantsEl.replaceChildren();
      variantsEl.hidden = true;
    }
  }

  const unsupportedEl = document.getElementById('onboarding-parakeet-unsupported');
  if (unsupportedEl) {
    unsupportedEl.textContent = view.unsupportedMessage || '';
    unsupportedEl.hidden = !view.isUnsupported;
  }

  const downloadSummaryEl = document.getElementById('onboarding-parakeet-download-summary');
  if (downloadSummaryEl) {
    downloadSummaryEl.textContent = view.downloadSummary || '';
    downloadSummaryEl.hidden = view.isUnsupported || view.isReady || !view.downloadSummary;
  }

  const gpuNoteEl = document.getElementById('onboarding-parakeet-gpu-note');
  if (gpuNoteEl) {
    gpuNoteEl.textContent = view.gpuNote || '';
    gpuNoteEl.hidden = !view.gpuNote;
  }

  const consentEl = document.getElementById('onboarding-parakeet-consent-note');
  if (consentEl) {
    consentEl.textContent = view.consentNote || '';
    consentEl.hidden = view.isUnsupported || view.isReady || !view.consentNote;
  }

  const errorEl = document.getElementById('onboarding-parakeet-error');
  if (errorEl) {
    errorEl.textContent = view.errorText || '';
    errorEl.hidden = !view.errorText;
  }

  const progressWrap = document.getElementById('onboarding-parakeet-progress');
  const progressTrack = document.getElementById('onboarding-parakeet-progress-track');
  const progressBar = document.getElementById('onboarding-parakeet-progress-bar');
  const progressText = document.getElementById('onboarding-parakeet-progress-text');
  if (progressWrap) progressWrap.hidden = !view.progress.visible;
  if (progressBar) {
    progressBar.classList.toggle('is-indeterminate', Boolean(view.progress.indeterminate));
    progressBar.style.width = view.progress.percent == null ? '28%' : `${view.progress.percent}%`;
  }
  if (progressTrack) {
    if (view.progress.percent == null) progressTrack.removeAttribute('aria-valuenow');
    else progressTrack.setAttribute('aria-valuenow', String(view.progress.percent));
  }
  if (progressText) progressText.textContent = view.progress.text || '';

  const setupBtn = document.getElementById('onboarding-parakeet-setup-btn');
  if (setupBtn) {
    setupBtn.hidden = !view.canSetup;
    setupBtn.disabled = Boolean(view.isBusy || view.setupDisabled);
    setupBtn.textContent = view.setupButtonLabel || 'Set up Parakeet';
    setupBtn.dataset.operation = view.setupOperation || 'install';
    // Setup runs on exactly the adapter whose size and device are shown next to this button.
    setupBtn.dataset.adapterId = view.selectedAdapterId || '';
    setupBtn.dataset.device = view.selectedDevice || '';
  }

  const cancelBtn = document.getElementById('onboarding-parakeet-cancel-btn');
  if (cancelBtn) {
    cancelBtn.hidden = !view.isBusy;
    cancelBtn.disabled = !view.canCancel;
    cancelBtn.textContent = view.cancelButtonLabel || 'Cancel';
  }

  // ---- Qwen3-ASR drawer ----
  if (!effectiveQwen) return;
  onboardingSelectedQwenModelId = effectiveQwen.selectedModelId || onboardingSelectedQwenModelId;

  const qwenVariantsEl = document.getElementById('onboarding-qwen-variants');
  if (qwenVariantsEl) {
    const signature = effectiveQwen.variants
      .map((v) => `${v.modelId}:${v.selected ? 1 : 0}:${v.disabled ? 1 : 0}:${v.fitBadge}:${v.detail}`)
      .join('|');
    if (qwenVariantsEl.dataset.variantsSignature !== signature) {
      const frag = document.createDocumentFragment();
      for (const variant of effectiveQwen.variants) {
        const label = document.createElement('label');
        label.className = `onboarding-radio-option${variant.selected ? ' is-selected' : ''}${variant.disabled ? ' is-disabled' : ''}`;
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'onboarding-qwen-variant';
        radio.value = variant.modelId;
        radio.checked = Boolean(variant.selected);
        radio.disabled = Boolean(variant.disabled);
        radio.addEventListener('change', () => {
          if (!radio.checked) return;
          onboardingSelectedQwenModelId = variant.modelId;
          renderOnboardingWizard();
        });

        const copy = document.createElement('span');
        copy.className = 'onboarding-radio-copy';
        const head = document.createElement('span');
        head.className = 'onboarding-radio-head';
        const title = document.createElement('span');
        title.className = 'onboarding-radio-title';
        title.textContent = variant.title;
        head.appendChild(title);
        if (variant.fitBadge) {
          const pill = document.createElement('span');
          pill.className = `onboarding-pill${variant.fitBadgeTone === 'accent' ? ' is-accent' : (variant.fitBadgeTone === 'warn' ? ' is-warn' : '')}`;
          pill.textContent = variant.fitBadge;
          head.appendChild(pill);
        }
        const detail = document.createElement('span');
        detail.className = 'onboarding-radio-detail';
        detail.textContent = variant.detail;
        copy.append(head, detail);
        label.append(radio, copy);
        frag.appendChild(label);
      }
      qwenVariantsEl.replaceChildren(frag);
      qwenVariantsEl.dataset.variantsSignature = signature;
    }
  }

  const qwenFitNoteEl = document.getElementById('onboarding-qwen-fit-note');
  if (qwenFitNoteEl) {
    qwenFitNoteEl.textContent = effectiveQwen.fitNote || '';
    qwenFitNoteEl.hidden = !effectiveQwen.fitNote;
  }

  const qwenDownloadEl = document.getElementById('onboarding-qwen-download-summary');
  if (qwenDownloadEl) {
    qwenDownloadEl.textContent = effectiveQwen.downloadSummary || '';
    qwenDownloadEl.hidden = !effectiveQwen.downloadSummary;
  }

  const qwenErrorEl = document.getElementById('onboarding-qwen-error');
  if (qwenErrorEl) {
    qwenErrorEl.textContent = effectiveQwen.errorText || '';
    qwenErrorEl.hidden = !effectiveQwen.errorText;
  }

  const qwenProgWrap = document.getElementById('onboarding-qwen-progress');
  const qwenProgTrack = document.getElementById('onboarding-qwen-progress-track');
  const qwenProgBar = document.getElementById('onboarding-qwen-progress-bar');
  const qwenProgText = document.getElementById('onboarding-qwen-progress-text');
  if (qwenProgWrap) qwenProgWrap.hidden = !effectiveQwen.progress.visible;
  if (qwenProgBar) {
    qwenProgBar.classList.toggle('is-indeterminate', Boolean(effectiveQwen.progress.indeterminate));
    qwenProgBar.style.width = effectiveQwen.progress.percent == null ? '28%' : `${effectiveQwen.progress.percent}%`;
  }
  if (qwenProgTrack) {
    if (effectiveQwen.progress.percent == null) qwenProgTrack.removeAttribute('aria-valuenow');
    else qwenProgTrack.setAttribute('aria-valuenow', String(effectiveQwen.progress.percent));
  }
  if (qwenProgText) qwenProgText.textContent = effectiveQwen.progress.text || '';

  const qwenSetupBtn = document.getElementById('onboarding-qwen-setup-btn');
  if (qwenSetupBtn) {
    qwenSetupBtn.hidden = !effectiveQwen.canSetup;
    qwenSetupBtn.disabled = Boolean(effectiveQwen.isBusy || effectiveQwen.setupDisabled);
    qwenSetupBtn.textContent = effectiveQwen.setupButtonLabel || 'Set up Qwen3-ASR';
    qwenSetupBtn.dataset.operation = effectiveQwen.setupOperation || 'install';
    qwenSetupBtn.dataset.modelId = effectiveQwen.selectedModelId || 'qwen3-asr-0.6b';
  }

  const qwenCancelBtn = document.getElementById('onboarding-qwen-cancel-btn');
  if (qwenCancelBtn) {
    qwenCancelBtn.hidden = !effectiveQwen.isBusy;
    qwenCancelBtn.disabled = !effectiveQwen.canCancel;
    qwenCancelBtn.textContent = effectiveQwen.cancelButtonLabel || 'Cancel';
  }
}

function renderOnboardingSettingsStep() {
  syncOnboardingAudioDevices();
  const prefs = typeof normalizeSettingsPreferences === 'function'
    ? normalizeSettingsPreferences(loadSettings())
    : { defaultCaptureMode: 'mic-and-desktop' };
  const captureEl = document.getElementById('onboarding-capture-mode');
  if (captureEl) {
    captureEl.value = prefs.defaultCaptureMode || 'mic-and-desktop';
  }
  const chosenEngine = onboardingSelectedEngineId || transcriptionEnginePreferences?.activeEngine || 'parakeet';
  const langEl = document.getElementById('onboarding-language-select');
  if (langEl && typeof populateTranscriptionLanguageSelect === 'function') {
    populateTranscriptionLanguageSelect(langEl, transcriptionEnginePreferences?.transcriptionLanguage || 'auto', chosenEngine);
  }
  const view = typeof buildOnboardingSettingsStepView === 'function'
    ? buildOnboardingSettingsStepView({
      selectedMicId: document.getElementById('onboarding-mic-select')?.value || '',
      defaultCaptureMode: prefs.defaultCaptureMode,
      language: transcriptionEnginePreferences?.transcriptionLanguage || 'auto',
      activeEngine: chosenEngine,
    })
    : null;
  const noteEl = document.getElementById('onboarding-language-note');
  if (noteEl && view && view.languageNote) {
    noteEl.textContent = view.languageNote;
  }
  syncOnboardingMicPreflightState(typeof micPreflightSnapshot !== 'undefined' ? micPreflightSnapshot : null);
}

function getOnboardingAddonsView(ctx) {
  if (typeof buildOnboardingAddonsStepView !== 'function') return null;
  return buildOnboardingAddonsStepView({
    ...ctx,
    diarizationProgress: typeof aiAddonDownloadState !== 'undefined' ? aiAddonDownloadState.diarization : null,
    summaryProgress: typeof aiAddonDownloadState !== 'undefined' ? aiAddonDownloadState.summary : null,
    selectedSummaryModelId: onboardingSelectedSummaryModelId,
    formatBytes,
  });
}

function renderOnboardingAddonsStep(view) {
  if (!view) return;
  // ---- Speaker Identification ----
  const d = view.diarization;
  setOnboardingBadge(document.getElementById('onboarding-diarization-badge'), d.statusBadge, d.statusTone);
  const dNote = document.getElementById('onboarding-diarization-download-note');
  if (dNote) {
    dNote.textContent = d.downloadNote || '';
    dNote.hidden = !d.isEligible || d.isReady || !d.downloadNote;
  }
  const dReq = document.getElementById('onboarding-diarization-requirement');
  if (dReq) {
    dReq.textContent = d.requirementText || '';
    dReq.hidden = d.isEligible || !d.requirementText;
  }
  const dErr = document.getElementById('onboarding-diarization-error');
  if (dErr) {
    dErr.textContent = d.errorText || '';
    dErr.hidden = !d.errorText;
  }
  const dProg = document.getElementById('onboarding-diarization-progress');
  const dTrack = document.getElementById('onboarding-diarization-progress-track');
  const dBar = document.getElementById('onboarding-diarization-progress-bar');
  const dProgText = document.getElementById('onboarding-diarization-progress-text');
  if (dProg) dProg.hidden = !d.progress.visible;
  if (dBar) {
    dBar.classList.toggle('is-indeterminate', d.progress.percent == null);
    dBar.style.width = d.progress.percent == null ? '28%' : `${d.progress.percent}%`;
  }
  if (dTrack) {
    if (d.progress.percent == null) dTrack.removeAttribute('aria-valuenow');
    else dTrack.setAttribute('aria-valuenow', String(d.progress.percent));
  }
  if (dProgText) dProgText.textContent = d.progress.text || '';

  const dSetupBtn = document.getElementById('onboarding-diarization-setup-btn');
  if (dSetupBtn) {
    dSetupBtn.hidden = !d.showSetupButton;
    dSetupBtn.disabled = Boolean(d.setupDisabled);
    dSetupBtn.textContent = d.buttonLabel || 'Set up Speaker Identification';
  }
  const dCancelBtn = document.getElementById('onboarding-diarization-cancel-btn');
  if (dCancelBtn) {
    dCancelBtn.hidden = !d.showCancelButton;
    dCancelBtn.disabled = Boolean(d.cancelDisabled);
    dCancelBtn.textContent = d.cancelButtonLabel || 'Cancel';
  }

  // ---- Summaries & Chat + Inline Model Picker ----
  const s = view.summary;
  onboardingSelectedSummaryModelId = s.selectedModelId || '';
  setOnboardingBadge(document.getElementById('onboarding-summary-badge'), s.statusBadge, s.statusTone);

  const sInstalled = document.getElementById('onboarding-summary-installed-note');
  if (sInstalled) {
    sInstalled.textContent = s.isReady && s.installedModelName
      ? `Installed model: ${s.installedModelName}. Manage models in Settings > AI Add-ons.`
      : '';
    sInstalled.hidden = !(s.isReady && s.installedModelName);
  }

  const sReq = document.getElementById('onboarding-summary-requirement');
  if (sReq) {
    sReq.textContent = s.requirementText || '';
    sReq.hidden = (s.isEligible && !s.memoryInsufficient && !s.storageInsufficient) || !s.requirementText;
  }

  const pickerEl = document.getElementById('onboarding-summary-model-picker');
  if (pickerEl) {
    if (s.showModelPicker && s.modelOptions.length > 0) {
      const frag = document.createDocumentFragment();
      for (const opt of s.modelOptions) {
        const isSelected = opt.modelId === s.selectedModelId;
        const label = document.createElement('label');
        label.className = `onboarding-radio-option${isSelected ? ' is-selected' : ''}${opt.disabled || s.isBusy ? ' is-disabled' : ''}`;
        const radio = document.createElement('input');
        radio.type = 'radio';
        radio.name = 'onboarding-summary-model';
        radio.value = opt.modelId;
        radio.checked = isSelected;
        radio.disabled = Boolean(opt.disabled || s.isBusy);
        radio.addEventListener('change', () => {
          if (!radio.checked) return;
          onboardingSelectedSummaryModelId = opt.modelId;
          renderOnboardingWizard();
        });

        const copy = document.createElement('div');
        copy.className = 'onboarding-radio-copy';
        const head = document.createElement('div');
        head.className = 'onboarding-radio-head';

        const title = document.createElement('span');
        title.className = 'onboarding-radio-title';
        title.textContent = opt.modelName;

        const meta = document.createElement('span');
        meta.className = 'onboarding-radio-meta';
        if (opt.tierLabel) {
          const tierPill = document.createElement('span');
          tierPill.className = 'onboarding-pill';
          tierPill.textContent = opt.tierLabel;
          meta.appendChild(tierPill);
        }
        if (opt.recommended && !opt.disabled && !opt.ready) {
          const recPill = document.createElement('span');
          recPill.className = 'onboarding-pill is-accent';
          recPill.textContent = 'Recommended';
          meta.appendChild(recPill);
        }
        if (opt.sizeLabel) {
          const sizePill = document.createElement('span');
          sizePill.className = `onboarding-pill${opt.ready ? ' is-ready' : ''}`;
          sizePill.textContent = opt.sizeLabel;
          meta.appendChild(sizePill);
        }
        head.appendChild(title);
        head.appendChild(meta);

        const detail = document.createElement('span');
        detail.className = 'onboarding-radio-detail';
        detail.textContent = opt.disabled
          ? opt.disabledReason
          : (opt.ready ? 'Ready to use in Summaries & Chat' : (opt.fitLabel || 'Available to download'));

        copy.appendChild(head);
        copy.appendChild(detail);
        label.appendChild(radio);
        label.appendChild(copy);
        frag.appendChild(label);
      }
      pickerEl.replaceChildren(frag);
      pickerEl.hidden = false;
    } else {
      pickerEl.replaceChildren();
      pickerEl.hidden = true;
    }
  }

  const sSelected = document.getElementById('onboarding-summary-selected-model');
  if (sSelected) {
    sSelected.textContent = s.selectedModelName || '';
    sSelected.hidden = !(s.showSetupButton || s.isBusy) || !s.selectedModelName;
  }
  const sNote = document.getElementById('onboarding-summary-download-note');
  if (sNote) {
    sNote.textContent = s.downloadNote || '';
    sNote.hidden = !s.showSetupButton || !s.downloadNote;
  }

  const sActionRow = document.getElementById('onboarding-summary-action-row');
  if (sActionRow) sActionRow.hidden = !s.showSetupButton && !s.isBusy && !s.errorText;

  const sErr = document.getElementById('onboarding-summary-error');
  if (sErr) {
    sErr.textContent = s.errorText || '';
    sErr.hidden = !s.errorText;
  }

  const sProg = document.getElementById('onboarding-summary-progress');
  const sTrack = document.getElementById('onboarding-summary-progress-track');
  const sBar = document.getElementById('onboarding-summary-progress-bar');
  const sProgText = document.getElementById('onboarding-summary-progress-text');
  if (sProg) sProg.hidden = !s.progress.visible;
  if (sBar) {
    sBar.classList.toggle('is-indeterminate', s.progress.percent == null);
    sBar.style.width = s.progress.percent == null ? '28%' : `${s.progress.percent}%`;
  }
  if (sTrack) {
    if (s.progress.percent == null) sTrack.removeAttribute('aria-valuenow');
    else sTrack.setAttribute('aria-valuenow', String(s.progress.percent));
  }
  if (sProgText) sProgText.textContent = s.progress.text || '';

  const sSetupBtn = document.getElementById('onboarding-summary-setup-btn');
  if (sSetupBtn) {
    sSetupBtn.hidden = !s.showSetupButton;
    sSetupBtn.disabled = Boolean(s.setupDisabled);
    sSetupBtn.textContent = s.buttonLabel || 'Set up Summaries & Chat';
  }
  const sCancelBtn = document.getElementById('onboarding-summary-cancel-btn');
  if (sCancelBtn) {
    sCancelBtn.hidden = !s.showCancelButton;
    sCancelBtn.disabled = Boolean(s.cancelDisabled);
    sCancelBtn.textContent = s.cancelButtonLabel || 'Cancel';
  }
}

function renderOnboardingFinishStep(ctx) {
  if (typeof buildOnboardingFinishStepView !== 'function') return;
  const mainMic = typeof micSelect !== 'undefined' && micSelect ? micSelect : document.getElementById('mic-select');
  const selectedOpt = mainMic && mainMic.options && mainMic.selectedIndex >= 0 ? mainMic.options[mainMic.selectedIndex] : null;
  const selectedMicName = selectedOpt ? String(selectedOpt.textContent || '').trim() : '';
  const prefs = typeof normalizeSettingsPreferences === 'function'
    ? normalizeSettingsPreferences(loadSettings())
    : { defaultCaptureMode: 'mic-and-desktop' };

  const chosenEngine = onboardingSelectedEngineId || transcriptionEnginePreferences?.activeEngine || 'parakeet';
  const view = buildOnboardingFinishStepView({
    transcriptionView: getOnboardingTranscriptionView(ctx),
    qwenView: getOnboardingQwenView(ctx),
    selectedEngine: chosenEngine,
    addonsView: getOnboardingAddonsView(ctx),
    selectedMicName,
    defaultCaptureMode: prefs.defaultCaptureMode,
    language: transcriptionEnginePreferences?.transcriptionLanguage || 'auto',
  });

  const bgNote = document.getElementById('onboarding-finish-downloads-note');
  if (bgNote) {
    bgNote.textContent = view.backgroundDownloadsNote || '';
    bgNote.hidden = !view.hasBackgroundDownloads;
  }

  const listEl = document.getElementById('onboarding-finish-summary-list');
  if (listEl) {
    const frag = document.createDocumentFragment();
    for (const item of view.items || []) {
      const row = document.createElement('div');
      row.className = 'onboarding-finish-item';
      row.setAttribute('role', 'listitem');
      const copy = document.createElement('div');
      copy.className = 'onboarding-finish-copy';
      const label = document.createElement('span');
      label.className = 'onboarding-finish-label';
      label.textContent = item.label;
      const detail = document.createElement('span');
      detail.className = 'onboarding-finish-detail';
      detail.textContent = item.detail;
      copy.appendChild(label);
      copy.appendChild(detail);

      const badge = document.createElement('span');
      badge.className = 'setting-badge';
      setOnboardingBadge(badge, item.status, item.tone);

      row.appendChild(copy);
      row.appendChild(badge);
      frag.appendChild(row);
    }
    listEl.replaceChildren(frag);
  }

  const finishBtn = document.getElementById('onboarding-wizard-finish-btn');
  if (finishBtn) {
    finishBtn.textContent = view.finishButtonLabel || 'Start using AvaNevis';
  }
}

function renderOnboardingStepper(view) {
  const countEl = document.getElementById('onboarding-wizard-count');
  if (countEl) countEl.textContent = view.countText;
  const stepperEl = document.getElementById('onboarding-wizard-stepper');
  if (!stepperEl) return;
  stepperEl.replaceChildren(...view.items.map((step) => {
    const li = document.createElement('li');
    if (step.isCurrent) li.setAttribute('aria-current', 'step');
    if (step.isDone) li.className = 'is-done';
    const label = document.createElement('span');
    label.className = 'sr-only';
    label.textContent = step.label;
    li.appendChild(label);
    return li;
  }));
}

function renderOnboardingWizard() {
  const modal = document.getElementById('onboarding-wizard-modal');
  if (!modal || !onboardingWizardOpen) return;
  if (!Array.isArray(onboardingWizardSteps) || onboardingWizardSteps.length === 0) return;

  const idx = Math.max(0, Math.min(onboardingWizardSteps.length - 1, onboardingWizardStepIndex));
  onboardingWizardStepIndex = idx;
  const activeStep = onboardingWizardSteps[idx];
  const ctx = getOnboardingHardwareContext();
  const focusedEl = modal.contains(document.activeElement) ? document.activeElement : null;

  renderOnboardingStepper(buildOnboardingStepperView(onboardingWizardSteps, idx));

  // Header title & description
  const titleEl = document.getElementById('onboarding-wizard-step-title');
  const descEl = document.getElementById('onboarding-wizard-step-desc');
  if (titleEl) titleEl.textContent = activeStep.title;
  if (descEl) descEl.textContent = activeStep.description;

  // Show only the active panel
  for (const panel of modal.querySelectorAll('.onboarding-step-panel')) {
    panel.hidden = panel.dataset.onboardingStep !== activeStep.id;
  }

  // Render active step content
  const transcriptionView = activeStep.id === 'transcription' ? getOnboardingTranscriptionView(ctx) : null;
  const qwenView = activeStep.id === 'transcription' ? getOnboardingQwenView(ctx) : null;
  if (activeStep.id === 'cuda') renderOnboardingCudaStep(ctx);
  else if (activeStep.id === 'transcription') renderOnboardingTranscriptionStep(transcriptionView, qwenView);
  else if (activeStep.id === 'settings') renderOnboardingSettingsStep();
  else if (activeStep.id === 'addons') renderOnboardingAddonsStep(getOnboardingAddonsView(ctx));
  else if (activeStep.id === 'finish') renderOnboardingFinishStep(ctx);

  // Footer navigation controls
  const isFirst = idx === 0;
  const isLast = idx === onboardingWizardSteps.length - 1;
  const skipBtn = document.getElementById('onboarding-wizard-skip-btn');
  const backBtn = document.getElementById('onboarding-wizard-back-btn');
  const nextBtn = document.getElementById('onboarding-wizard-next-btn');
  const finishBtn = document.getElementById('onboarding-wizard-finish-btn');
  if (skipBtn) skipBtn.hidden = isLast;
  if (backBtn) backBtn.hidden = isFirst;
  if (nextBtn) {
    const setupIsPrimary = isOnboardingSetupPrimary(activeStep.id, transcriptionView, {
      expandedEngineId: onboardingExpandedEngineId,
      qwenView,
    });
    nextBtn.hidden = isLast;
    nextBtn.classList.toggle('btn-primary', !setupIsPrimary);
    nextBtn.classList.toggle('btn-secondary', setupIsPrimary);
  }
  if (finishBtn) finishBtn.hidden = !isLast;
  restoreOnboardingFocus(modal, focusedEl);
}

// Re-rendering replaces radio rows and swaps Set up for Cancel. Keep focus on the
// same radio. Otherwise use the step title, not the new button: a held Enter on
// Set up must not press Cancel.
function restoreOnboardingFocus(modal, focusedEl) {
  if (!focusedEl) return;
  const focusables = getOnboardingModalFocusableElements(modal);
  if (focusables.includes(focusedEl) || (focusedEl.isConnected && focusedEl.tabIndex < 0)) return;
  const target = (focusedEl.type === 'radio'
    && focusables.find((el) => el.type === 'radio' && el.name === focusedEl.name && el.value === focusedEl.value))
    || document.getElementById('onboarding-wizard-step-title');
  target?.focus({ preventScroll: true });
}

function renderOnboardingWizardIfOpen() {
  if (onboardingWizardOpen) {
    renderOnboardingWizard();
  }
}

function handleOnboardingWizardKeydown(event) {
  if (!onboardingWizardOpen) return;
  const modal = document.getElementById('onboarding-wizard-modal');
  const focusables = getOnboardingModalFocusableElements(modal);
  const activeIndex = focusables.indexOf(document.activeElement);
  const action = typeof resolveOnboardingFocusTrapAction === 'function'
    ? resolveOnboardingFocusTrapAction({
      key: event.key,
      shiftKey: Boolean(event.shiftKey),
      activeIndex,
      focusableCount: focusables.length,
    })
    : { action: event.key === 'Escape' ? 'skip' : 'none' };

  if (action.action === 'skip') {
    event.preventDefault();
    event.stopPropagation();
    closeOnboardingWizard({ markComplete: true, restoreFocus: true });
    return;
  }
  if (action.action === 'focus' && focusables[action.targetIndex]) {
    event.preventDefault();
    focusables[action.targetIndex].focus();
  }
}

function handleOnboardingWizardBackdropClick(event) {
  const modal = document.getElementById('onboarding-wizard-modal');
  if (modal && event.target === modal) {
    closeOnboardingWizard({ markComplete: true, restoreFocus: true });
  }
}

function goToOnboardingStep(nextIndex) {
  if (!onboardingWizardOpen) return;
  const prevStep = onboardingWizardSteps[onboardingWizardStepIndex];
  const clamped = Math.max(0, Math.min(onboardingWizardSteps.length - 1, nextIndex));
  if (clamped === onboardingWizardStepIndex) return;
  if (prevStep && prevStep.id === 'settings' && typeof stopMicPreflight === 'function') {
    void stopMicPreflight({ retainResult: false });
  }
  onboardingWizardStepIndex = clamped;
  renderOnboardingWizard();
  announceOnboardingStep(onboardingWizardSteps, onboardingWizardStepIndex);
  const titleEl = document.getElementById('onboarding-wizard-step-title');
  if (titleEl && typeof titleEl.focus === 'function') {
    titleEl.focus();
  }
}

function openOnboardingWizard({ mode = 'first-launch', triggerElement = null } = {}) {
  const modal = document.getElementById('onboarding-wizard-modal');
  if (!modal) return false;
  if (typeof computeOnboardingSteps !== 'function') return false;

  const ctx = getOnboardingHardwareContext();
  onboardingWizardMode = mode === 'rerun' ? 'rerun' : 'first-launch';
  onboardingWizardSteps = computeOnboardingSteps({ ...ctx, mode: onboardingWizardMode });
  onboardingWizardStepIndex = 0;
  onboardingSelectedParakeetAdapterId = '';
  onboardingSelectedEngineId = onboardingWizardMode === 'rerun'
    ? (transcriptionEnginePreferences?.activeEngine || 'parakeet')
    : '';
  onboardingExpandedEngineId = null;
  onboardingSelectedQwenModelId = transcriptionEnginePreferences?.qwen3Asr?.modelId || '';
  onboardingSelectedSummaryModelId = '';
  onboardingCudaRecheckError = '';
  if (qwenEngineStatus === null && typeof refreshQwen3AsrEngineStatus === 'function') {
    void refreshQwen3AsrEngineStatus({ includeStorage: false });
  }

  if (!onboardingWizardOpen) {
    onboardingWizardTriggerEl = triggerElement || document.activeElement || null;
    onboardingWizardInertEls = Array.from(document.body.children).filter((el) => el !== modal && !el.inert);
    onboardingWizardInertEls.forEach((el) => { el.inert = true; });
    onboardingWizardOpen = true;
    modal.classList.remove('hidden');
    // On document: clicking plain text or removing a focused control moves focus
    // to <body>, where a listener on the modal would miss Escape and Tab.
    document.addEventListener('keydown', handleOnboardingWizardKeydown);
    modal.addEventListener('click', handleOnboardingWizardBackdropClick);
  }

  renderOnboardingWizard();
  announceOnboardingStep(onboardingWizardSteps, onboardingWizardStepIndex);
  const titleEl = document.getElementById('onboarding-wizard-step-title');
  if (titleEl && typeof titleEl.focus === 'function') {
    titleEl.focus();
  }
  return true;
}

function closeOnboardingWizard({ markComplete = true, restoreFocus = true } = {}) {
  const modal = document.getElementById('onboarding-wizard-modal');
  if (!onboardingWizardOpen) return;

  onboardingWizardOpen = false;
  document.removeEventListener('keydown', handleOnboardingWizardKeydown);
  if (modal) {
    modal.classList.add('hidden');
    modal.removeEventListener('click', handleOnboardingWizardBackdropClick);
  }
  onboardingWizardInertEls.forEach((el) => { el.inert = false; });
  onboardingWizardInertEls = [];

  if (typeof stopMicPreflight === 'function') {
    void stopMicPreflight({ retainResult: false });
  }

  if (markComplete && typeof saveSettings === 'function') {
    const patch = typeof buildOnboardingCompletionPatch === 'function'
      ? buildOnboardingCompletionPatch(ONBOARDING_VERSION)
      : { onboardingCompleted: true, onboardingVersion: ONBOARDING_VERSION };
    saveSettings(patch);
  }

  const trigger = onboardingWizardTriggerEl;
  onboardingWizardTriggerEl = null;
  if (restoreFocus && trigger && trigger.isConnected && typeof trigger.focus === 'function' && !trigger.disabled) {
    trigger.focus();
  }
}

// The first status reply reports Summaries & Chat as unsupported while the CUDA
// probe is still running. The steps are fixed when the wizard opens, so wait for
// the probe (syncSummaryRuntimeCheckingPoll refreshes the snapshot) first.
async function openOnboardingWizardAfterDeviceCheck({ attempts = 60, delayMs = 200 } = {}) {
  const startupSettings = typeof loadSettings === 'function' ? loadSettings() : {};
  const recordingCount = typeof meetings !== 'undefined' && Array.isArray(meetings) ? meetings.length : 0;
  if (
    (startupSettings && startupSettings.onboardingCompleted === true)
    || recordingCount > 0
    || (
      typeof evaluateOnboardingStartup === 'function'
      && evaluateOnboardingStartup({
        settings: startupSettings,
        parakeetStatus: typeof parakeetEngineStatus !== 'undefined' ? parakeetEngineStatus : null,
        aiStatus: typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null,
        recordingCount,
        currentVersion: ONBOARDING_VERSION,
      }).action !== 'show-wizard'
    )
  ) {
    return maybeOpenOnboardingWizard();
  }
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!isSummaryDeviceCheckPending(aiAddonStatusSnapshot)) break;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return maybeOpenOnboardingWizard();
}

function maybeOpenOnboardingWizard() {
  if (onboardingWizardOpen) return false;
  if (typeof recoveryPromptOpen !== 'undefined' && recoveryPromptOpen) return false;
  // Never cover a capture that started during startup (its Stop button would be
  // inert) or stack on another dialog. The next launch evaluates again.
  if (typeof recordingState !== 'undefined' && recordingState !== 'idle') return false;
  if (typeof isKeyboardShortcutDialogOpen === 'function' && isKeyboardShortcutDialogOpen()) return false;
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return false;
  if (!document.getElementById('onboarding-wizard-modal')) return false;
  if (typeof evaluateOnboardingStartup !== 'function') return false;

  const hasActiveDownload = Boolean(
    (typeof parakeetEngineOperation !== 'undefined' && parakeetEngineOperation)
    || (typeof getParakeetOperation === 'function' && getParakeetOperation())
    || (
      typeof aiAddonDownloadState !== 'undefined'
      && aiAddonDownloadState
      && (
        (aiAddonDownloadState.diarization && aiAddonDownloadState.diarization.active && !aiAddonDownloadState.diarization.terminal)
        || (aiAddonDownloadState.summary && aiAddonDownloadState.summary.active && !aiAddonDownloadState.summary.terminal)
      )
    )
    || (
      typeof downloadsIndicatorState !== 'undefined'
      && downloadsIndicatorState
      && downloadsIndicatorState.entries
      && Object.values(downloadsIndicatorState.entries).some(
        (entry) => entry && (entry.status === 'active' || entry.status === 'cancelling'),
      )
    )
    || (typeof cudaMigrationUiState !== 'undefined' && cudaMigrationUiState && cudaMigrationUiState.busy),
  );

  let activeTab = 'record';
  const activePane = typeof document.querySelector === 'function'
    ? document.querySelector('.tab-pane.active')
    : null;
  if (activePane && typeof activePane.id === 'string' && activePane.id.endsWith('-tab')) {
    activeTab = activePane.id.slice(0, -4);
  } else {
    const recordPane = document.getElementById('record-tab');
    if (recordPane && recordPane.classList && typeof recordPane.classList.contains === 'function') {
      activeTab = recordPane.classList.contains('active') ? 'record' : 'other';
    }
  }

  const decision = evaluateOnboardingStartup({
    settings: typeof loadSettings === 'function' ? loadSettings() : {},
    parakeetStatus: typeof parakeetEngineStatus !== 'undefined' ? parakeetEngineStatus : null,
    qwenStatus: typeof qwenEngineStatus !== 'undefined' ? qwenEngineStatus : null,
    aiStatus: typeof aiAddonStatusSnapshot !== 'undefined' ? aiAddonStatusSnapshot : null,
    recordingCount: typeof meetings !== 'undefined' && Array.isArray(meetings) ? meetings.length : 0,
    currentVersion: ONBOARDING_VERSION,
    hasActiveDownload,
    activeTab,
  });

  if (decision.action === 'mark-complete-silently') {
    if (typeof saveSettings === 'function') {
      const patch = typeof buildOnboardingCompletionPatch === 'function'
        ? buildOnboardingCompletionPatch(decision.version)
        : { onboardingCompleted: true, onboardingVersion: decision.version };
      saveSettings(patch);
    }
    return false;
  }

  if (decision.action === 'show-wizard') {
    return openOnboardingWizard({ mode: 'first-launch' });
  }
  return false;
}

async function startOnboardingParakeetSetup() {
  if (isParakeetActionBlocked()) return;
  const setupBtn = document.getElementById('onboarding-parakeet-setup-btn');
  const operation = setupBtn?.dataset?.operation === 'repair' ? 'repair' : 'install';

  const adapterId = setupBtn?.dataset?.adapterId || '';
  const device = setupBtn?.dataset?.device || '';
  if (adapterId && typeof persistTranscriptionEnginePreferences === 'function') {
    persistTranscriptionEnginePreferences({
      parakeet: { adapterId, ...(device ? { device } : {}) },
    });
  }

  if (typeof ensureParakeetSetupProgressListener === 'function') {
    ensureParakeetSetupProgressListener();
  }
  await setupParakeetEngine(operation, { skipConfirm: true });
}

async function startOnboardingQwenSetup() {
  if (isQwenActionBlocked()) return;
  const setupBtn = document.getElementById('onboarding-qwen-setup-btn');
  const repair = setupBtn?.dataset?.operation === 'repair';
  const modelId = setupBtn?.dataset?.modelId || onboardingSelectedQwenModelId || 'qwen3-asr-0.6b';
  onboardingSelectedEngineId = 'qwen3-asr';
  onboardingExpandedEngineId = 'qwen3-asr';
  await setupQwen3AsrModel(modelId, { repair, activateOnSuccess: true });
}

async function startOnboardingDiarizationSetup() {
  const btn = document.getElementById('onboarding-diarization-setup-btn');
  if (typeof withAiAddonSetupAction !== 'function') return;
  await withAiAddonSetupAction('diarization', btn, 'Setting up…', 'Speaker Identification setup', async () => {
    setAiAddonProgressState('diarization', {
      active: true,
      terminal: false,
      error: false,
      cancelling: false,
      percent: 0,
      message: 'Starting Speaker Identification setup…',
    });
    const status = requireAiAddonSetupSuccess(
      'diarization',
      await window.electronAPI.setupDiarization({ engine: 'speakrs' }),
    );
    addLog('Speaker Identification setup checked.');
    return status;
  });
}

async function cancelOnboardingDiarizationSetup() {
  const prevMsg = aiAddonDownloadState.diarization?.message || '';
  setAiAddonProgressState('diarization', { cancelling: true, message: 'Cancelling and cleaning up partial files…' });
  try {
    const result = await window.electronAPI.cancelDiarizationSetup();
    if (!result || !result.canceled) {
      if (!aiAddonDownloadState.diarization?.terminal) {
        setAiAddonProgressState('diarization', { cancelling: false, message: prevMsg });
      }
    }
  } catch (error) {
    addLog(`Failed to cancel Speaker Identification setup: ${error.message}`, 'error');
    setAiAddonProgressState('diarization', { cancelling: false, message: prevMsg });
  }
}

async function startOnboardingSummarySetup() {
  const modelId = onboardingSelectedSummaryModelId || null;
  const profile = loadSettings().summaryProfile || DEFAULT_SUMMARY_PROFILE;
  if (typeof beginDownloadsIndicatorAttempt === 'function') {
    beginDownloadsIndicatorAttempt('summary', modelId);
  }
  setAiAddonProgressState('summary', {
    active: true,
    terminal: false,
    error: false,
    cancelling: false,
    modelId,
    percent: 0,
    message: 'Preparing Summaries & Chat setup…',
  });
  try {
    requireAiAddonSetupSuccess('summary', await window.electronAPI.setupSummaryModel({
      ...(modelId ? { modelId } : { profile }),
    }), modelId);
    if (aiAddonDownloadState.summary.active && !aiAddonDownloadState.summary.terminal) {
      setAiAddonProgressState('summary', { terminal: true, cancelling: false });
      hideAiAddonProgressSoon('summary', 2500);
    }
    if (typeof refreshAiAddonSettings === 'function') await refreshAiAddonSettings();
    if (typeof refreshChatEligibility === 'function') await refreshChatEligibility();
  } catch (error) {
    const wasCancelled = isSetupCancelError(error);
    const message = getIpcErrorMessage(error, wasCancelled ? 'Summaries & Chat setup was cancelled.' : 'Summaries & Chat setup failed.');
    if (wasCancelled) {
      if (typeof clearDownloadsIndicatorEntry === 'function') clearDownloadsIndicatorEntry('summary');
    } else if (typeof ensureDownloadsIndicatorError === 'function') {
      ensureDownloadsIndicatorError('summary', message, modelId);
    }
    setAiAddonProgressState('summary', {
      active: true,
      terminal: true,
      error: !wasCancelled,
      cancelling: false,
      modelId,
      percent: wasCancelled ? 0 : 100,
      message,
    });
    hideAiAddonProgressSoon('summary', 5000);
    if (typeof refreshAiAddonSettings === 'function') await refreshAiAddonSettings();
  }
}

async function cancelOnboardingSummarySetup() {
  setAiAddonProgressState('summary', { cancelling: true, message: 'Cancelling and cleaning up partial files…' });
  try {
    const result = await window.electronAPI.cancelSummaryModelSetup();
    if (!result || !result.canceled) {
      setAiAddonProgressState('summary', { active: false, cancelling: false, terminal: false, error: false });
    }
  } catch (error) {
    addLog(`Failed to cancel Summaries & Chat setup: ${error.message}`, 'error');
    setAiAddonProgressState('summary', { cancelling: false });
  }
}

async function recheckOnboardingSystemCuda() {
  if (onboardingCudaRechecking) return;
  if (typeof window.electronAPI?.recheckSystemCuda !== 'function') return;
  onboardingCudaRechecking = true;
  onboardingCudaRecheckError = '';
  renderOnboardingWizardIfOpen();
  try {
    const result = await window.electronAPI.recheckSystemCuda();
    if (result && typeof result === 'object') {
      lastStoreSystemCudaStatus = result;
    }
    if (typeof checkGPUStatus === 'function') {
      await checkGPUStatus().catch(() => {});
    }
    if (typeof refreshHomeAiAddonPrompt === 'function') {
      await refreshHomeAiAddonPrompt().catch(() => {});
    }
  } catch (error) {
    onboardingCudaRecheckError = error?.message || 'Could not re-check NVIDIA CUDA setup.';
  } finally {
    onboardingCudaRechecking = false;
    renderOnboardingWizardIfOpen();
  }
}

async function triggerOnboardingMicPreflight() {
  const mainBtn = document.getElementById('mic-preflight-btn');
  if (mainBtn && !mainBtn.disabled && typeof mainBtn.click === 'function') {
    mainBtn.click();
    return;
  }
  if (typeof isMicPreflightActiveState === 'function' && isMicPreflightActiveState(micPreflightSnapshot)) {
    await stopMicPreflight({ retainResult: true });
    return;
  }
  if (typeof createMicPreflightController !== 'function') return;
  const modalMic = document.getElementById('onboarding-mic-select');
  const selectedId = modalMic ? String(modalMic.value || '').trim() : '';
  if (!selectedId) return;
  if (!micPreflightController) {
    micPreflightController = createMicPreflightController({
      getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
      enumerateDevices: () => (
        navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function'
          ? navigator.mediaDevices.enumerateDevices()
          : Promise.resolve([])
      ),
      createAudioContext: () => {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        return new AudioCtx();
      },
      onStateChange: renderMicPreflightState,
    });
  }
  const selectedOption = modalMic.options && modalMic.selectedIndex >= 0 ? modalMic.options[modalMic.selectedIndex] : null;
  const rawDeviceName = selectedOption?.dataset?.deviceName
    || (selectedOption ? String(selectedOption.textContent || '').replace(/\s*\(\d+\s*Hz\)\s*$/i, '').trim() : '');
  const isDefault = Boolean(
    selectedOption?.dataset?.isDefault === 'true'
    || (lastDefaultInputId !== null && selectedId === lastDefaultInputId),
  );
  await micPreflightController.start({
    captureMode: getDefaultCaptureMode(),
    isRecording: recordingState !== 'idle',
    isRecordingStopping: recordingState === 'stopping',
    isRecordingCancelling: recordingState === 'cancelling',
    selectedMicId: selectedId,
    selectedMicLabel: rawDeviceName,
    isSystemDefault: isDefault,
  });
}

function setupOnboardingWizardControls() {
  if (onboardingWizardListenersBound) return;
  onboardingWizardListenersBound = true;

  document.getElementById('onboarding-wizard-close-btn')?.addEventListener('click', () => {
    closeOnboardingWizard({ markComplete: true, restoreFocus: true });
  });
  document.getElementById('onboarding-wizard-skip-btn')?.addEventListener('click', () => {
    closeOnboardingWizard({ markComplete: true, restoreFocus: true });
  });
  document.getElementById('onboarding-wizard-back-btn')?.addEventListener('click', () => {
    goToOnboardingStep(onboardingWizardStepIndex - 1);
  });
  document.getElementById('onboarding-wizard-next-btn')?.addEventListener('click', () => {
    goToOnboardingStep(onboardingWizardStepIndex + 1);
  });
  document.getElementById('onboarding-wizard-finish-btn')?.addEventListener('click', () => {
    closeOnboardingWizard({ markComplete: true, restoreFocus: true });
  });

  document.getElementById('onboarding-cuda-recheck-btn')?.addEventListener('click', () => {
    void recheckOnboardingSystemCuda();
  });
  document.getElementById('onboarding-cuda-open-settings-btn')?.addEventListener('click', () => {
    closeOnboardingWizard({ markComplete: true, restoreFocus: false });
    if (typeof openSettingsAtAiAddons === 'function') {
      openSettingsAtAiAddons();
    } else if (typeof activateTab === 'function') {
      activateTab('settings');
    }
  });

  const onboardingParakeetTrigger = document.getElementById('onboarding-parakeet-trigger');
  const onboardingQwenTrigger = document.getElementById('onboarding-qwen-trigger');
  onboardingParakeetTrigger?.addEventListener('click', () => {
    toggleOnboardingEngineCard('parakeet');
  });
  onboardingQwenTrigger?.addEventListener('click', () => {
    toggleOnboardingEngineCard('qwen3-asr');
  });
  const handleEngineTriggerKeydown = (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const target = event.currentTarget === onboardingParakeetTrigger ? onboardingQwenTrigger : onboardingParakeetTrigger;
      target?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      onboardingParakeetTrigger?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      onboardingQwenTrigger?.focus();
    }
  };
  onboardingParakeetTrigger?.addEventListener('keydown', handleEngineTriggerKeydown);
  onboardingQwenTrigger?.addEventListener('keydown', handleEngineTriggerKeydown);

  document.getElementById('onboarding-parakeet-setup-btn')?.addEventListener('click', () => {
    void startOnboardingParakeetSetup();
  });
  document.getElementById('onboarding-parakeet-cancel-btn')?.addEventListener('click', () => {
    void cancelParakeetSetup();
  });
  document.getElementById('onboarding-qwen-setup-btn')?.addEventListener('click', () => {
    void startOnboardingQwenSetup();
  });
  document.getElementById('onboarding-qwen-cancel-btn')?.addEventListener('click', () => {
    void cancelQwen3AsrSetup();
  });

  document.getElementById('onboarding-diarization-setup-btn')?.addEventListener('click', () => {
    void startOnboardingDiarizationSetup();
  });
  document.getElementById('onboarding-diarization-cancel-btn')?.addEventListener('click', () => {
    void cancelOnboardingDiarizationSetup();
  });

  document.getElementById('onboarding-summary-setup-btn')?.addEventListener('click', () => {
    void startOnboardingSummarySetup();
  });
  document.getElementById('onboarding-summary-cancel-btn')?.addEventListener('click', () => {
    void cancelOnboardingSummarySetup();
  });

  document.getElementById('onboarding-mic-select')?.addEventListener('change', (event) => {
    const nextMicId = String(event.target?.value || '');
    if (typeof micSelect !== 'undefined' && micSelect) {
      micSelect.value = nextMicId;
      syncDeviceSelectTitle(micSelect);
    }
    saveSettings({ micId: nextMicId });
    if (typeof stopMicPreflight === 'function') {
      void stopMicPreflight({ retainResult: false });
    }
    if (typeof updateMicPreflightControlsVisibility === 'function') {
      updateMicPreflightControlsVisibility();
    }
    syncOnboardingMicPreflightState(micPreflightSnapshot);
  });

  document.getElementById('onboarding-mic-preflight-btn')?.addEventListener('click', () => {
    void triggerOnboardingMicPreflight();
  });

  document.getElementById('onboarding-capture-mode')?.addEventListener('change', (event) => {
    const nextMode = String(event.target?.value || 'mic-and-desktop');
    saveSettings({ defaultCaptureMode: nextMode });
    if (nextMode === 'desktop-only' && typeof stopMicPreflight === 'function') {
      void stopMicPreflight({ retainResult: false });
    }
    if (typeof syncRecordingAndExportSettingsControls === 'function') {
      syncRecordingAndExportSettingsControls();
    }
    syncOnboardingMicPreflightState(micPreflightSnapshot);
  });

  document.getElementById('onboarding-language-select')?.addEventListener('change', (event) => {
    const nextLang = String(event.target?.value || 'auto');
    if (typeof persistTranscriptionEnginePreferences === 'function') {
      persistTranscriptionEnginePreferences({ transcriptionLanguage: nextLang });
    }
  });

  document.getElementById('settings-rerun-onboarding-btn')?.addEventListener('click', (event) => {
    const btn = event.currentTarget;
    if (typeof refreshHomeAiAddonPrompt === 'function') {
      void refreshHomeAiAddonPrompt();
    }
    openOnboardingWizard({ mode: 'rerun', triggerElement: btn });
  });
}

// Start the app. Keep this block last: init() runs synchronously up to its first
// await and reads module state such as onboardingWizardOpen, so every top-level
// let/const above must already be initialized.
init();
setupTabs();
setupKeyboardShortcuts();
setupDevConsole();
setupCustomAudioPlayer();
setupTitleEditors();
setupGPUCTA();
setupHomeAiAddonCTA();
setupDownloadsIndicator();
setupAudioImport();
