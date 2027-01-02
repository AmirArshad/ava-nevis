/**
 * Preload script - Security bridge between Electron and renderer.
 *
 * This exposes safe APIs to the UI without giving full Node.js access.
 */

const { contextBridge, ipcRenderer } = require('electron');

function buildFileUrl(filePath) {
  const normalizedPath = String(filePath || '').trim();

  if (!normalizedPath) {
    return '';
  }

  if (normalizedPath.startsWith('file://')) {
    return normalizedPath;
  }

  let slashPath = normalizedPath.replace(/\\/g, '/');

  if (/^[A-Za-z]:\//.test(slashPath)) {
    slashPath = `/${slashPath}`;
  }

  const encodedPath = slashPath
    .split('/')
    .map((part, index) => {
      if (!part || (index === 1 && /^[A-Za-z]:$/.test(part))) {
        return part;
      }

      return encodeURIComponent(part);
    })
    .join('/');

  if (encodedPath.startsWith('//')) {
    return `file:${encodedPath}`;
  }

  return `file://${encodedPath.startsWith('/') ? '' : '/'}${encodedPath}`;
}

function addListener(channel, callback) {
  const wrappedCallback = (_event, data) => callback(data);
  ipcRenderer.on(channel, wrappedCallback);
  return () => ipcRenderer.removeListener(channel, wrappedCallback);
}

// Expose protected methods to renderer process
contextBridge.exposeInMainWorld('electronAPI', {
  // Get audio devices
  writeSettingsNow: () => ipcRenderer.invoke('write-settings-now'),
  saveSettingsCopy: (copy) => ipcRenderer.invoke('save-settings-copy', copy),
  getFreeDiskSpace: () => ipcRenderer.invoke('get-free-disk-space'),
  getAudioDevices: (options) => ipcRenderer.invoke(
    'get-audio-devices',
    options && options.refresh === true ? { refresh: true } : undefined,
  ),

  // Audio system initialization
  warmUpAudioSystem: () => ipcRenderer.invoke('warm-up-audio-system'),

  // Pre-recording safety checks
  runRecordingPreflight: (options) => ipcRenderer.invoke('run-recording-preflight', options),

  // Recording controls
  startRecording: (options = {}) => ipcRenderer.invoke('start-recording', {
    ...options,
    transcriptionSelection: options.transcriptionSelection || null,
  }),
  stopRecording: () => ipcRenderer.invoke('stop-recording'),
  cancelRecording: (options = {}) => ipcRenderer.invoke('cancel-recording', options),
  setRecordingSourceMute: (options = {}) => ipcRenderer.invoke('set-recording-source-mute', options),
  setRecordingTranscriptionSelection: ({ sessionId, transcriptionSelection } = {}) => (
    ipcRenderer.invoke('set-recording-transcription-selection', { sessionId, transcriptionSelection })
  ),
  setRecordingTag: ({ sessionId, tag } = {}) => ipcRenderer.invoke('set-recording-tag', { sessionId, tag }),
  getRecordingState: () => ipcRenderer.invoke('get-recording-state'),
  getRecordingTimeLeft: (options) => ipcRenderer.invoke('get-recording-time-left', {
    captureMode: options?.captureMode, micId: options?.micId, loopbackId: options?.loopbackId,
  }),
  getRecordingRecoveryState: () => ipcRenderer.invoke('get-recording-recovery-state'),
  /** Without `options` every interrupted recording. `options.captureName` names the only one. */
  recoverRecording: (options) => ipcRenderer.invoke('recover-recording', options),
  deferRecordingRecovery: () => ipcRenderer.invoke('defer-recording-recovery'),

  // Transcription
  retryTranscription: (options = {}) => ipcRenderer.invoke('retry-transcription', {
    meetingId: options.meetingId,
    ...(options.transcriptionSelection
      ? { transcriptionSelection: options.transcriptionSelection }
      : {}),
    ...(options.replacementStamp ? { replacementStamp: options.replacementStamp } : {}),
    ...(typeof options.shownAttemptId === 'string' ? { shownAttemptId: options.shownAttemptId } : {}),
    ...(options.isNewChoice === true ? { isNewChoice: true } : {}),
    ...(options.isPartAccepted === true ? { isPartAccepted: true } : {}),
  }),
  finalizeRecordingTranscription: (options = {}) => ipcRenderer.invoke('finalize-recording-transcription', {
    ...options,
    transcriptionSelection: options.transcriptionSelection || null,
  }),
  getTranscriptionEngineStatus: (options) => ipcRenderer.invoke('get-transcription-engine-status', options),
  setupTranscriptionEngine: (options) => ipcRenderer.invoke('setup-transcription-engine', options),
  cancelTranscriptionEngineSetup: (options) => ipcRenderer.invoke('cancel-transcription-engine-setup', options),
  validateTranscriptionEngine: (options) => ipcRenderer.invoke('validate-transcription-engine', options),
  removeTranscriptionEngine: (options) => ipcRenderer.invoke('remove-transcription-engine', options),
  cancelPendingTranscription: (options) => ipcRenderer.invoke('cancel-pending-transcription', options),
  resumePendingTranscriptions: (options) => ipcRenderer.invoke('resume-pending-transcriptions', options),
  getTranscriptionQueueState: () => ipcRenderer.invoke('get-transcription-queue-state'),
  diarizeTranscript: (options) => ipcRenderer.invoke('diarize-transcript', options),
  /**
   * @param {object} options
   * @param {string} options.meetingId
   * @param {string} options.summaryLanguage Language the summary is written in.
   * @param {'recording'|'chosen'} options.summaryLanguageSource Does it follow the recording, or did a person pick it?
   * @param {string} options.sourceTranscriptHash The transcript the summary window was opened with.
   * @param {string} [options.modelId]
   * @param {string} [options.profile]
   * @param {string} [options.template] Canonical summary format slug.
   */
  generateSummary: (options) => ipcRenderer.invoke('generate-summary', options),
  cancelSummaryGeneration: (options) => ipcRenderer.invoke('cancel-summary-generation', options),

  selectImportAudio: () => ipcRenderer.invoke('select-import-audio'),
  startImportAudio: (options = {}) => ipcRenderer.invoke('start-import-audio', options),
  cancelImportAudio: () => ipcRenderer.invoke('cancel-import-audio'),
  onImportAudioProgress: (callback) => addListener('import-audio-progress', callback),

  // Meeting history
  listMeetings: (options) => ipcRenderer.invoke('list-meetings', options),
  getMeeting: (meetingId, options) => ipcRenderer.invoke('get-meeting', meetingId, options),
  getMeetingMeta: (meetingId) => ipcRenderer.invoke('get-meeting-meta', meetingId),
  deleteMeeting: (meetingId) => ipcRenderer.invoke('delete-meeting', meetingId),
  // Recently Deleted. A refusal is a reply with `success: false` and a `code`.
  listRecentlyDeleted: () => ipcRenderer.invoke('list-recently-deleted'),
  /** @param {{ token: string }} request */
  restoreRecentlyDeleted: (request) => ipcRenderer.invoke('restore-recently-deleted', request),
  /** @param {{ token: string }} request */
  deleteRecentlyDeleted: (request) => ipcRenderer.invoke('delete-recently-deleted', request),
  /** @param {{ tokens: string[] }} request The tokens that the question named. */
  deleteAllRecentlyDeleted: (request) => ipcRenderer.invoke('delete-all-recently-deleted', request),
  // Speaker-name patches carry the transcript hash and, when available, the attempt ID.
  updateMeeting: (meetingId, updates) => ipcRenderer.invoke('update-meeting', { meetingId, updates }),
  /**
   * @param {object} options
   * @param {string} [options.suggestedName]
   * @param {string} [options.content]
   * @param {string} [options.title]
   * @param {'md'|'txt'|'json'|'srt'|'vtt'} [options.format]
   * @param {string} [options.meetingId]
   * @param {boolean} [options.includeSpeakers]
   * @param {boolean} [options.useVoiceTags]
   * @param {boolean} [options.isPlainText]
   */
  saveTranscriptAs: (options) => ipcRenderer.invoke('save-transcript-as', options),
  scanRecordings: () => ipcRenderer.invoke('scan-recordings'),
  getLibraryAttention: () => ipcRenderer.invoke('get-library-attention'),
  searchHistory: (options = {}) => ipcRenderer.invoke('search-history', options),

  // Grounded local Q&A & threaded Chat
  getHistoryQaEligibility: (options) => ipcRenderer.invoke('get-history-qa-eligibility', options),
  getHistoryQaModelState: () => ipcRenderer.invoke('get-history-qa-model-state'),
  unloadHistoryQaModel: () => ipcRenderer.invoke('unload-history-qa-model'),
  askHistory: (options = {}) => ipcRenderer.invoke('ask-history', options),
  cancelHistoryQa: () => ipcRenderer.invoke('cancel-history-qa'),
  listChatThreads: (options) => ipcRenderer.invoke('list-chat-threads', options),
  getChatThread: (threadId) => ipcRenderer.invoke('get-chat-thread', { threadId }),
  createChatThread: (options = {}) => ipcRenderer.invoke('create-chat-thread', options),
  renameChatThread: (threadId, title) => ipcRenderer.invoke('rename-chat-thread', { threadId, title }),
  deleteChatThread: (threadId) => ipcRenderer.invoke('delete-chat-thread', { threadId }),
  updateChatThreadScope: (threadId, scope) => ipcRenderer.invoke('update-chat-thread-scope', { threadId, scope }),
  updateChatThreadModel: (options) => ipcRenderer.invoke('update-chat-thread-model', options),

  // GPU acceleration
  checkGPU: () => ipcRenderer.invoke('check-gpu'),
  checkCUDA: () => ipcRenderer.invoke('check-cuda'),
  recheckSystemCuda: () => ipcRenderer.invoke('recheck-system-cuda'),
  installGPU: (options) => ipcRenderer.invoke('install-gpu', options),
  ensureCompatibleGpuRuntime: (options) => ipcRenderer.invoke('ensure-compatible-gpu-runtime', options),
  uninstallGPU: () => ipcRenderer.invoke('uninstall-gpu'),
  getSystemInfo: () => ipcRenderer.invoke('get-system-info'),
  /** @param {{ modelId: string | null }} request The model that wrote the text. Main writes the draft. */
  openProblemReport: ({ modelId } = {}) => ipcRenderer.invoke('open-problem-report', { modelId }),
  openLegalNotices: () => ipcRenderer.invoke('open-legal-notices'),

  // Local storage & data export
  getStorageUsage: () => ipcRenderer.invoke('get-storage-usage'),
  openDataFolder: () => ipcRenderer.invoke('open-data-folder'),
  clearTransientCaches: () => ipcRenderer.invoke('clear-transient-caches'),
  removeRetiredWhisperCache: (id) => ipcRenderer.invoke('remove-retired-whisper-cache', { id: String(id || '') }),
  exportUserDataZip: (options = {}) => ipcRenderer.invoke('export-user-data-zip', options),
  cancelDataExport: () => ipcRenderer.invoke('cancel-data-export'),

  // Platform detection
  getPlatform: () => ipcRenderer.invoke('get-platform'),
  getArch: () => ipcRenderer.invoke('get-arch'),
  getDistributionMode: () => ipcRenderer.invoke('get-distribution-mode'),
  openSystemSettings: (type) => ipcRenderer.invoke('open-system-settings', type),
  buildFileUrl,

  // Updates
  getUpdateState: () => ipcRenderer.invoke('get-update-state'),
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  cancelUpdateDownload: () => ipcRenderer.invoke('cancel-update-download'),
  installUpdateNow: (options = {}) => ipcRenderer.invoke('install-update-now', options),
  setAutoDownloadUpdates: (enabled) => ipcRenderer.invoke('set-auto-download-updates', enabled),
  setAutoCheckUpdates: (enabled) => ipcRenderer.invoke('set-auto-check-updates', enabled),
  openUpdateReleasePage: () => ipcRenderer.invoke('open-update-release-page'),

  // Local AI add-ons
  // Pass { checkDevice: true } for an explicit live Summaries & Chat device check.
  getActiveDownloadsState: () => ipcRenderer.invoke('get-active-downloads-state'),
  getAiAddonStatus: (options = {}) => ipcRenderer.invoke('get-ai-addon-status', options),
  setupDiarization: (options) => ipcRenderer.invoke('setup-diarization', options),
  cancelDiarizationSetup: () => ipcRenderer.invoke('cancel-diarization-setup'),
  validateDiarizationSetup: () => ipcRenderer.invoke('validate-diarization-setup'),
  removeDiarizationSetup: () => ipcRenderer.invoke('remove-diarization-setup'),
  /**
   * @param {object} [options]
   * @param {string} [options.modelId]
   * @param {string} [options.profile]
   * @param {boolean} [options.unloadLoadedModel] - Unload any resident local model before checking VRAM and running setup.
   */
  setupSummaryModel: (options) => ipcRenderer.invoke('setup-summary-model', options),
  cancelSummaryModelSetup: () => ipcRenderer.invoke('cancel-summary-model-setup'),
  /**
   * @param {object} [options]
   * @param {string} [options.modelId]
   * @param {string} [options.profile]
   * @param {boolean} [options.unloadLoadedModel] - Unload any resident local model before checking VRAM and validating setup.
   */
  validateSummaryModel: (options) => ipcRenderer.invoke('validate-summary-model', options),
  removeSummaryModel: (options) => ipcRenderer.invoke('remove-summary-model', options),
  /**
   * @param {object} options
   * @param {string} options.modelId
   * @param {boolean} [options.unloadLoadedModel] - Unload any resident local model before checking VRAM and changing the default model.
   */
  setDefaultSummaryModel: (options) => ipcRenderer.invoke('set-default-summary-model', options),

  // The look: 'system', 'light' or 'dark'
  getAppearance: () => ipcRenderer.invoke('get-appearance'),
  setAppearance: (appearance) => ipcRenderer.invoke('set-appearance', appearance),

  // Messages of the system when work is done
  setWorkNotices: (enabled) => ipcRenderer.invoke('set-work-notices', enabled),

  // Event listeners
  onRecordingProgress: (callback) => addListener('recording-progress', callback),
  onRecordingInitProgress: (callback) => addListener('recording-init-progress', callback),
  onRecordingSavedDuringQuit: (callback) => addListener('recording-saved-during-quit', callback),
  onAppQuitProgress: (callback) => addListener('app-quit-progress', callback),
  onTranscriptionEngineSetupProgress: (callback) => addListener('transcription-engine-setup-progress', callback),
  onTranscriptionProgress: (callback) => addListener('transcription-progress', callback),
  onTranscriptionQueueProgress: (callback) => addListener('transcription-queue-progress', callback),
  onTranscriptionQueueState: (callback) => addListener('transcription-queue-state', callback),
  onMeetingsChanged: (callback) => addListener('meetings-changed', callback),
  onAiAddonProgress: (callback) => addListener('ai-addon-progress', callback),
  onDiarizationProgress: (callback) => addListener('diarization-progress', callback),
  onSummaryProgress: (callback) => addListener('summary-progress', callback),
  onHistoryQaModelState: (callback) => addListener('history-qa-model-state', callback),
  onHistoryQaProgress: (callback) => addListener('history-qa-progress', callback),
  onAudioLevels: (callback) => addListener('audio-levels', callback),
  onRecordingWarning: (callback) => addListener('recording-warning', callback),
  onRecordingFailed: (callback) => addListener('recording-failed', callback),
  onRecordingMuteStateChanged: (callback) => addListener('recording-mute-state-changed', callback),
  onRecordingRecoveryStateChanged: (callback) => addListener('recording-recovery-state-changed', callback),
  onUpdateStateChanged: (callback) => addListener('update-state-changed', callback),
  onWorkNoticeOpened: (callback) => addListener('work-notice-opened', callback),
  onDataExportProgress: (callback) => addListener('data-export-progress', callback),
});
