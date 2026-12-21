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

function getPreferredScrollBehavior() {
  const prefersReducedMotion = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return prefersReducedMotion ? 'auto' : 'smooth';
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

setupChatWorkspace();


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
