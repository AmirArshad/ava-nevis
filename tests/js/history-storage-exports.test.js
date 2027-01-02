'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

/** Each service with its export keys, the keys of its service object and its IPC channels, in order. */
const SERVICES = [
  {
    file: 'history-qa-service',
    exports: [
      'createHistoryQaService',
      'resolveLlamaServerBinary',
      'HISTORY_QA_MODEL_STATE_CHANNEL',
      'HISTORY_QA_PROGRESS_CHANNEL',
      'HISTORY_QA_CANCEL_CODE',
      'PINNED_LINUX_LLAMA_SERVER',
    ],
    create: 'createHistoryQaService',
    keys: [
      'getModelState',
      'isModelLoaded',
      'hasLoadedOrActiveWork',
      'unloadModel',
      'ensureUnloadedForCompetingWork',
      'abortActiveAndUnloadForQuit',
      'forceKillOnShutdown',
      'endLeftoverServer',
      'cancelActiveQuestion',
      'askHistory',
      'registerIpc',
    ],
    channels: [
      'get-history-qa-eligibility',
      'get-history-qa-model-state',
      'unload-history-qa-model',
      'ask-history',
      'cancel-history-qa',
      'list-chat-threads',
      'get-chat-thread',
      'create-chat-thread',
      'rename-chat-thread',
      'delete-chat-thread',
      'update-chat-thread-model',
      'update-chat-thread-scope',
    ],
  },
  {
    file: 'meeting-manager-client',
    exports: ['createMeetingManagerClient', 'registerMeetingManagerClient'],
    create: 'createMeetingManagerClient',
    keys: [
      'addMeetingToHistory',
      'updateMeetingAiMetadata',
      'stageTranscriptionRequest',
      'excludeIncompleteTranscription',
      'commitTranscriptionAttempt',
      'failTranscriptionAttempt',
      'saveLanguageDoubt',
      'boundedTranscriptionRecord',
      'boundedTranscriptionResult',
      'waitForLibraryCommands',
      'isRecordingsScanInProgress',
      'scanRecordings',
      'listMeetings',
      'getMeeting',
      'getMeetingMeta',
      'registerIpc',
    ],
    channels: [
      'list-meetings',
      'get-meeting',
      'get-meeting-meta',
      'delete-meeting',
      'scan-recordings',
      'get-library-attention',
      'update-meeting',
      'list-recently-deleted',
      'restore-recently-deleted',
      'delete-recently-deleted',
      'delete-all-recently-deleted',
    ],
  },
  {
    file: 'storage-export-service',
    exports: [
      'createStorageExportService',
      'sanitizePortableSettings',
      'normalizePortableMeetingRecord',
      'redactHostPathsInDiagnosticText',
      'renderChatThreadMarkdown',
      'looksLikeAbsoluteHostPath',
      'isSafeTransientCacheFile',
      'EXPORT_SCHEMA_VERSION',
      'EXPORT_PROGRESS_CHANNEL',
      'DISK_SPACE_HEADROOM_BYTES',
    ],
    create: 'createStorageExportService',
    keys: [
      'getStorageUsage',
      'openDataFolder',
      'clearTransientCaches',
      'removeRetiredWhisperCache',
      'exportUserDataZip',
      'cancelDataExport',
      'abortActiveExportForQuit',
      'hasActiveCacheMutation',
      'waitForCacheMutationIdle',
      'hasActiveWork',
      'stopForQuit',
      'registerIpcHandlers',
    ],
    channels: [
      'get-storage-usage',
      'open-data-folder',
      'clear-transient-caches',
      'remove-retired-whisper-cache',
      'export-user-data-zip',
      'cancel-data-export',
    ],
  },
];

for (const { file, exports: exportKeys, create, keys, channels } of SERVICES) {
  test(`${file}.js keeps its exports, its service object and its IPC channels`, () => {
    const loaded = require(`../../src/main/${file}`);
    assert.deepEqual(Object.keys(loaded), exportKeys);
    for (const [name, value] of Object.entries(loaded)) {
      assert.notEqual(value, undefined, `${name} must be defined`);
    }

    const service = loaded[create]({});
    assert.deepEqual(Object.keys(service), keys);
    for (const [name, value] of Object.entries(service)) {
      assert.equal(typeof value, 'function', `${name} must be a function`);
    }

    const registered = [];
    (service.registerIpc || service.registerIpcHandlers)({
      handle(channel, handler) {
        assert.equal(typeof handler, 'function', `${channel} must have a handler`);
        registered.push(channel);
      },
    });
    assert.deepEqual(registered, channels);
  });
}
