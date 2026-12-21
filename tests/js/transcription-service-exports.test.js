'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const transcriptionService = require('../../src/main/transcription-service');

test('transcription-service.js keeps its export keys', () => {
  assert.deepEqual(Object.keys(transcriptionService), [
    'cleanupQwen3AsrTempDirs',
    'createTranscriptionService',
    'registerTranscriptionService',
  ]);
});

test('the transcription service object keeps its export keys', () => {
  const service = transcriptionService.createTranscriptionService({});
  assert.deepEqual(Object.keys(service), [
    'buildManagedModuleShim',
    'buildManagedPythonModuleArgs',
    'buildManagedDiarizationArgs',
    'buildManagedDiarizationGuidedTranscriptionArgs',
    'buildDiarizationChildEnv',
    'canStartGuidedDiarization',
    'resolveGuidedDiarizationStatus',
    'cleanupGuidedTranscriptTempFiles',
    'cleanupParakeetDecodeTempDirs',
    'cleanupQwen3AsrTempDirs',
    'invalidateParakeetProbeCache',
    'admitMeetingTranscriptionJob',
    'finalizeRecordingTranscription',
    'validateImportSelection',
    'resumePendingTranscriptions',
    'getNewWorkTargetOptions',
    'cancelJobForDelete',
    'clearMeetingDeleteGuard',
    'getBusyTranscriptionJobCount',
    'hasActiveDownloadsOrSetup',
    'getActiveDownloadsSnapshot',
    'getTranscriptionQueueStatePayload',
    'publishTranscriptionQueueState',
    'syncMeetingTitleToQueue',
    'registerIpc',
  ]);
  for (const [name, value] of Object.entries(service)) {
    assert.equal(typeof value, 'function', `${name} must be a function`);
  }
});
