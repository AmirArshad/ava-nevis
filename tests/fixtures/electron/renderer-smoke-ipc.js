'use strict';

/**
 * Answers for every channel in src/preload.js, in the shapes of
 * docs/development/contracts/ipc.md. The add-on, engine and CUDA answers in
 * renderer-smoke-status.json came from the real status functions on an empty
 * profile, without the download lists the renderer does not read.
 *
 * Scenarios:
 *   fresh  Linux, nothing installed, no recordings: the wizard opens by itself
 *   used   Linux, models installed, with recordings, a queue and a Chat thread
 *   store  Windows Store build with an NVIDIA GPU and no CUDA toolkit
 */

const statuses = require('./renderer-smoke-status.json');

const DATE = '2026-01-15T10:00:00.000Z';
const MODEL_ID = 'qwen3.5-9b-q4-k-m';
const HASH = 'a'.repeat(64);

const MEETINGS = [
  {
    id: 'meeting-1',
    title: 'Weekly planning',
    date: DATE,
    duration: '12:34',
    model: 'parakeet-tdt-0.6b-v3',
    language: 'en',
    tag: 'meeting',
    audioPath: '/userData/recordings/one.opus',
    transcriptPath: '/userData/recordings/one.md',
    transcriptionStatus: 'completed',
    sourceTranscriptHash: HASH,
    ai: {
      diarization: { status: 'completed', speakerCount: 2, sourceTranscriptHash: HASH, speakerNames: { SPEAKER_00: 'Alex' } },
      summary: { status: 'completed', modelId: MODEL_ID, profile: 'balanced', template: 'meeting', language: 'en', sourceTranscriptHash: HASH, summary: '## Topics\n\n- Planning' },
    },
  },
  { id: 'meeting-2', title: 'Failed one', date: DATE, duration: '0:40', audioPath: '/userData/recordings/two.opus', transcriptPath: '/userData/recordings/two.md', transcriptionStatus: 'failed', transcriptionError: 'PARAKEET_FAILED' },
];

const TRANSCRIPT = '# Transcript\n\n**[00:00 - 00:04] Speaker 1:** Hello and welcome.\n\n**[00:04 - 00:09] Speaker 2:** Thank you.\n';

const THREAD = {
  id: 'thread-1',
  title: 'What was decided?',
  createdAt: DATE,
  updatedAt: DATE,
  scope: { type: 'all', meetingIds: [], dateFrom: null, dateTo: null, tags: [] },
  modelId: null,
  messages: [
    { id: 'msg-1', role: 'user', content: 'What was decided?', createdAt: DATE },
    {
      id: 'msg-2',
      role: 'assistant',
      content: 'The plan was **approved** [1].',
      createdAt: DATE,
      status: 'answered',
      citations: [{ index: 1, meetingId: 'meeting-1', meetingTitle: 'Weekly planning', meetingDate: DATE, startSeconds: 4, timestamp: '00:04', snippet: 'Thank you.' }],
      searchedMeetingCount: 1,
      evidenceCount: 1,
      modelId: MODEL_ID,
      modelName: 'Qwen3.5 9B',
    },
  ],
};

function aiAddonStatus(used) {
  const status = structuredClone(statuses.aiAddons);
  if (!used) return status;
  const { diarization, summary } = status.features;
  diarization.status = 'ready';
  Object.assign(diarization.availability, { supported: true, reason: null, acceleration: 'cuda', runtimeDevice: 'cuda' });
  summary.status = 'ready';
  summary.setupComplete = true;
  Object.assign(summary.availability, { supported: true, reason: null, runtime: 'cuda' });
  Object.assign(summary.fit, { status: 'fits', reason: null, blocked: false });
  for (const cache of [diarization.packCache, diarization.runtimeCache, summary.cache, summary.runtimeCache]) {
    Object.assign(cache, { installed: true, valid: true, validationStatus: 'ready', reason: null });
  }
  status.summaryLibrary.defaultModelId = MODEL_ID;
  for (const model of status.summaryLibrary.models) {
    Object.assign(model.fit, { status: 'fits', reason: null, blocked: false });
    model.status = 'notConfigured';
  }
  Object.assign(status.summaryLibrary.models.find((model) => model.modelId === MODEL_ID), {
    installed: true, setupComplete: true, status: 'ready', modelWeightsValid: true, installedBytes: 5680522464, reclaimableBytes: 5680522464,
  });
  return status;
}

function engineStatus(used, options) {
  if (options && options.engine === 'qwen3-asr') {
    const status = structuredClone(statuses.qwen);
    if (used) {
      Object.assign(status, { status: 'ready', installed: true, ready: true, runtimeInstalled: true, activeModelId: status.models[0].id, installedModels: [status.models[0].id] });
      Object.assign(status.models[0], { status: 'ready', installed: true, valid: true, ready: true });
    }
    return status;
  }
  return used ? { ...structuredClone(statuses.parakeet), status: 'ready', installed: true, storageBytes: 672972722 } : statuses.parakeet;
}

/** channel -> (argument) => answer. A channel that is missing here fails the smoke when it is used. */
function createAnswers(scenario) {
  const used = scenario === 'used';
  const store = scenario === 'store';
  const meetings = used ? MEETINGS : [];
  const size = (bytes) => ({ bytes, fileCount: bytes ? 2 : 0 });
  const systemCuda = store
    ? { ...statuses.systemCuda, active: true, platform: 'win32', driver: { ...statuses.systemCuda.driver, available: true, gpuName: 'NVIDIA GeForce RTX 4070', driverVersion: '581.10', maxCudaVersion: '13.0', maxCudaMajor: 13, maxCudaMinor: 0 } }
    : null;
  const cuda = {
    installed: false,
    deviceAvailable: true,
    runtimeLoadable: false,
    missingLibraries: [],
    runtime: 'cuda',
    statusCode: 'notInstalled',
    supportedProfiles: [],
    unsupportedDetectedProfiles: [],
    recommendedInstallProfile: null,
    error: null,
    ...(store ? { systemCuda, windowsCudaMode: 'system', windowsSystemCudaDirs: [] } : {}),
  };
  const queue = { jobs: [], activeMeetingId: null, pendingCount: 0, stateSeq: 1, resumePending: { count: 0, meetingIds: [] } };
  const modelState = { status: 'unloaded', modelId: null, modelName: null, backend: null, loadedAt: null, reason: 'initial' };
  return {
    'get-platform': () => (store ? 'win32' : 'linux'),
    'get-arch': () => 'x64',
    'get-distribution-mode': () => ({
      distributionMode: store ? 'store' : 'direct', isStoreBuild: store, storeChannel: store ? 'microsoft-store' : 'direct', allowsRuntimeCodeDownload: !store, allowsSelfUpdate: !store,
    }),
    'get-system-info': () => ({ app: '0.0.0', electron: '0.0.0', python: '3.14.0', systemLanguages: ['en-US'] }),
    'warm-up-audio-system': () => ({ success: true }),
    'write-settings-now': () => ({ ok: true }),
    'save-settings-copy': () => ({ ok: true }),
    'set-work-notices': () => undefined,
    'get-appearance': () => 'system',
    'get-free-disk-space': () => ({ success: true, availableBytes: 50e9 }),
    'get-audio-devices': () => ({
      inputs: [{ id: 'mic-1', name: 'Test Microphone', channels: 1, sample_rate: 48000 }],
      loopbacks: [{ id: 'desk-1', name: 'Test Speakers', channels: 2, sample_rate: 48000 }],
      defaults: { default_input: 'mic-1', default_output: 'desk-1' },
    }),
    'get-recording-state': () => ({
      state: 'idle', sessionId: null, startedAt: null, captureMode: 'mic-and-desktop', mutedSources: { mic: false, desktop: false }, desktopDegraded: false,
    }),
    'get-recording-time-left': () => ({ success: true, secondsLeft: 36000, level: null, sessionId: null }),
    'get-recording-recovery-state': () => ({
      status: 'idle', candidates: [], totals: { count: 0, approxBytes: null }, activeCandidateIndex: null, failed: [], promptEligible: false, progressMessage: null, lastBatchSize: null, lastSuccessCount: null, scanImportPending: false,
    }),
    'get-transcription-engine-status': (options) => engineStatus(used, options),
    'get-transcription-queue-state': () => queue,
    'get-ai-addon-status': () => aiAddonStatus(used),
    'get-active-downloads-state': () => ({ items: [] }),
    'check-gpu': () => ({ hasGPU: true, gpuName: 'NVIDIA GeForce RTX 4070', ...(store ? { driverVersion: '581.10', systemCuda } : {}) }),
    'check-cuda': () => cuda,
    'recheck-system-cuda': () => systemCuda,
    'list-meetings': () => meetings,
    'scan-recordings': () => ({ added: 0, scanned: meetings.length, skipped: meetings.length }),
    'list-recently-deleted': () => ({ success: true, retentionDays: 30, totalBytes: 0, entries: [], unreadable: [] }),
    'get-library-attention': () => ({ folderUnreadable: false, captures: [], damagedList: null, missingAudio: [], keptInDoubt: null, leftOut: [], scanFailure: null }),
    'get-meeting': (id) => {
      const meeting = meetings.find((item) => item.id === id);
      return meeting ? { ...meeting, transcript: meeting.transcriptionStatus === 'completed' ? TRANSCRIPT : '', summary: meeting.ai ? meeting.ai.summary.summary : '', summaryStale: false } : null;
    },
    'update-meeting': ({ meetingId, updates }) => ({ ...meetings.find((item) => item.id === meetingId), ...updates }),
    'search-history': () => ({
      meetings: [{ meetingId: 'meeting-1', score: 1, matches: [], bestPassage: { startSec: 0, snippetParts: [{ text: 'Hello and ', match: false }, { text: 'welcome', match: true }] } }],
    }),
    'get-history-qa-eligibility': () => (used
      ? { eligible: true, reason: null, setupTarget: null, modelId: MODEL_ID, modelName: 'Qwen3.5 9B', artifactId: 'artifact' }
      : { eligible: false, reason: 'Set up Summaries & Chat first.', setupTarget: 'summary', modelId: null, modelName: null, artifactId: null }),
    'get-history-qa-model-state': () => modelState,
    'list-chat-threads': () => ({ threads: used ? [{ id: THREAD.id, title: THREAD.title, createdAt: DATE, updatedAt: DATE, scope: THREAD.scope, modelId: null, messageCount: 2 }] : [] }),
    'get-chat-thread': () => ({ thread: THREAD }),
    'ask-history': () => ({ status: 'answered', thread: THREAD }),
    'get-update-state': () => ({
      seq: 1, status: 'idle', mode: store ? 'store-managed' : 'in-app', storeChannel: store ? 'microsoft-store' : 'direct', allowsSelfUpdate: !store, currentVersion: '0.0.0', availableVersion: null, releaseDate: null, releaseNotes: null, releaseUrl: null, downloadUrl: null, installerName: null, manualPackageKind: null, manualInstallCommand: null, progress: null, autoDownload: false, installOnNextQuit: false, lastCheckedAt: null, manualCheck: false, error: null,
    }),
    'get-storage-usage': () => ({
      recordings: size(5000000), chat: size(2000), searchIndex: size(4000), aiModels: size(0), transientCaches: size(0), totalBytes: 5006000, dataDir: '/userData', retiredWhisperCaches: [{ id: 'small', path: '/home/user/.cache/whisper-small', bytes: 1000 }],
    }),
    'cancel-import-audio': () => ({ success: true }),
    'select-import-audio': () => ({ success: true, name: 'Long meeting.wav' }),
  };
}

/** Pushes of the main process, sent to the `used` scenario once its pages are open. */
const EVENTS = [
  ['transcription-queue-state', {
    jobs: [{ meetingId: 'meeting-2', status: 'active', phase: 'transcribing', title: 'Failed one', durationSeconds: 40, percent: 40 }], activeMeetingId: 'meeting-2', pendingCount: 0, stateSeq: 2, resumePending: { count: 1, meetingIds: ['meeting-1'] },
  }],
  ['transcription-progress', { meetingId: 'meeting-2', phase: 'transcribing', percent: 60, message: 'Transcribing' }],
  ['ai-addon-progress', { feature: 'summary', operation: 'setup', phase: 'downloading', modelId: MODEL_ID, percent: 10, downloadedBytes: 10, totalBytes: 100, message: 'Downloading' }],
  ['transcription-engine-setup-progress', { engine: 'parakeet', operationId: 'op-1', operation: 'install', phase: 'downloading', downloadedBytes: 10, totalBytes: 100, speedBytesPerSec: 5, etaSeconds: 18 }],
  ['history-qa-model-state', { status: 'loaded', modelId: MODEL_ID, modelName: 'Qwen3.5 9B', backend: 'cuda', loadedAt: DATE, reason: null }],
  ['update-state-changed', { seq: 2, status: 'available', mode: 'in-app', storeChannel: 'direct', allowsSelfUpdate: true, currentVersion: '0.0.0', availableVersion: '0.0.1', releaseDate: DATE, releaseNotes: '- A **fix**', releaseUrl: null, downloadUrl: null, progress: null, autoDownload: false, installOnNextQuit: false, lastCheckedAt: DATE, manualCheck: false, error: null }],
  ['recording-recovery-state-changed', {}],
];

module.exports = { EVENTS, createAnswers };
