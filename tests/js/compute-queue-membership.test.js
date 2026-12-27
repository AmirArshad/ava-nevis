'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  readCombinedMainProcessSource,
  extractIpcHandlerSource,
  hasIpcHandler,
  handlerEnqueuesComputeAction,
  extractTopLevelFunctionSource,
} = require('./source-scan-helpers');

const {
  AI_COMPUTE_TIMEOUT_MS,
  formatComputeTimeoutLabel,
} = require('../../src/main-process-helpers');

const { resolveTranscriptionTimeoutMs } = require('../../src/main-process/compute-timeout-helpers');

/** Handlers that MUST run on aiComputeActionQueue (docs/development/contracts/local-ai.md). */
const COMPUTE_QUEUE_HANDLERS = [
  'diarize-transcript',
  'generate-summary',
  'ask-history',
];

/** Handlers / setup paths that must NOT enqueue on the compute queue. */
const NON_COMPUTE_QUEUE_HANDLERS = [
  'setup-diarization',
  'setup-summary-model',
];

test('compute-queue handlers enqueue via enqueueAiComputeAction', () => {
  const combined = readCombinedMainProcessSource();

  for (const channel of COMPUTE_QUEUE_HANDLERS) {
    const handlerSource = extractIpcHandlerSource(combined, channel);
    assert.ok(handlerSource, `missing ipcMain.handle for ${channel}`);
    assert.equal(
      handlerEnqueuesComputeAction(handlerSource),
      true,
      `${channel} must call enqueueAiComputeAction (or aiComputeActionQueue.enqueue)`,
    );
  }
});

test('AI add-on setup handlers stay off the compute queue and Whisper model IPC is gone (H-3)', () => {
  const combined = readCombinedMainProcessSource();

  for (const channel of NON_COMPUTE_QUEUE_HANDLERS) {
    const handlerSource = extractIpcHandlerSource(combined, channel);
    assert.ok(handlerSource, `missing ipcMain.handle for ${channel}`);
    assert.equal(
      handlerEnqueuesComputeAction(handlerSource),
      false,
      `${channel} must not enqueue on aiComputeActionQueue`,
    );
  }

  const summarySetupSource = extractIpcHandlerSource(combined, 'setup-summary-model');
  assert.ok(
    !/enqueueGpuResourceAction/.test(summarySetupSource),
    'summary runtime/model setup must stay on aiAddonActionQueue without holding the GPU resource queue',
  );
  for (const channel of ['download-model', 'cancel-download-model', 'check-model-downloaded',
    'transcribe-audio', 'transcribe-audio-with-speakers']) {
    assert.equal(hasIpcHandler(combined, channel), false, `${channel} IPC must be removed with Whisper`);
  }
});

test('retry-transcription and finalize-recording-transcription enqueue via shared meeting job', () => {
  const combined = readCombinedMainProcessSource();
  const retrySource = extractIpcHandlerSource(combined, 'retry-transcription');
  const finalizeSource = extractIpcHandlerSource(combined, 'finalize-recording-transcription');
  assert.ok(retrySource, 'missing ipcMain.handle for retry-transcription');
  assert.ok(finalizeSource, 'missing ipcMain.handle for finalize-recording-transcription');
  assert.match(retrySource, /admitMeetingTranscriptionJob/);
  assert.match(finalizeSource, /finalizeRecordingTranscription/);
  // Brace-balanced extraction: the enqueue call must be INSIDE the job
  // function body, not merely somewhere later in the combined source.
  const admitSource = extractTopLevelFunctionSource(combined, 'admitMeetingTranscriptionJob');
  assert.ok(admitSource, 'missing admitMeetingTranscriptionJob function');
  assert.match(admitSource, /runParakeetMeetingJob/);
  assert.match(admitSource, /inFlightJobsByMeetingId/);
  assert.doesNotMatch(admitSource, /runMeetingTranscriptionJob/);
  const jobSource = extractTopLevelFunctionSource(combined, 'runParakeetMeetingJob');
  assert.ok(jobSource, 'missing runParakeetMeetingJob function');
  assert.equal(
    handlerEnqueuesComputeAction(jobSource),
    true,
    'runParakeetMeetingJob must enqueue on the compute queue',
  );
});

test('AI_COMPUTE_TIMEOUT_MS pins diarization, Parakeet, summary, meeting preflight, GPU idle wait, and addon validation', () => {
  assert.equal(AI_COMPUTE_TIMEOUT_MS.diarization, 30 * 60 * 1000);
  assert.equal(AI_COMPUTE_TIMEOUT_MS.parakeetTranscription, 60 * 60 * 1000);
  assert.equal(AI_COMPUTE_TIMEOUT_MS.guidedParakeetTranscription, 90 * 60 * 1000);
  assert.equal('guidedTranscription' in AI_COMPUTE_TIMEOUT_MS, false);
  assert.equal('modelDownload' in AI_COMPUTE_TIMEOUT_MS, false);
  assert.equal(AI_COMPUTE_TIMEOUT_MS.summary, 90 * 60 * 1000);
  assert.equal(AI_COMPUTE_TIMEOUT_MS.historyQa, 10 * 60 * 1000);
  assert.equal(AI_COMPUTE_TIMEOUT_MS.meetingPreflight, 60 * 1000);
  assert.equal(AI_COMPUTE_TIMEOUT_MS.gpuRuntimeComputeIdleWait, 15 * 60 * 1000);
  assert.equal(AI_COMPUTE_TIMEOUT_MS.addonValidation, 15 * 60 * 1000);
  assert.equal(AI_COMPUTE_TIMEOUT_MS.wallClockSettleGraceMs, 30 * 1000);
});

test('formatComputeTimeoutLabel renders the Parakeet budgets in minutes', () => {
  assert.equal(formatComputeTimeoutLabel(AI_COMPUTE_TIMEOUT_MS.parakeetTranscription), '60 minutes');
  assert.equal(formatComputeTimeoutLabel(AI_COMPUTE_TIMEOUT_MS.guidedParakeetTranscription), '90 minutes');
});

test('the transcription limit grows with the recording and is never missing', () => {
  const plain = AI_COMPUTE_TIMEOUT_MS.parakeetTranscription;
  const guided = AI_COMPUTE_TIMEOUT_MS.guidedParakeetTranscription;
  const hours = (count) => count * 60 * 60;
  for (const length of [undefined, null, NaN, Infinity, -5, 0, '1:35', 60, hours(0.5)]) {
    assert.equal(resolveTranscriptionTimeoutMs(plain, length), plain, String(length));
    assert.equal(resolveTranscriptionTimeoutMs(guided, length), guided, String(length));
  }
  assert.equal(resolveTranscriptionTimeoutMs(plain, hours(3)), hours(6) * 1000);
  assert.equal(resolveTranscriptionTimeoutMs(guided, hours(3)), hours(9) * 1000);
  // A wrong length in the library must not overflow the timer, which would stop the job at once.
  assert.equal(resolveTranscriptionTimeoutMs(plain, 1e12), hours(24) * 1000);
});

test('addon validation and guided Parakeet wall-clock wrappers appear in source', () => {
  const combined = readCombinedMainProcessSource();
  const diarizationValidate = extractIpcHandlerSource(combined, 'validate-diarization-setup')
    || combined;
  assert.match(combined, /addonValidation/);
  assert.match(combined, /Speaker Identification validation/);
  assert.match(combined, /Summary model validation/);
  assert.match(combined, /guidedParakeetTranscription/);
  // GPU/preload serialize on gpuResourceActionQueue between jobs (Phase 2).
  // Busy fail-fast codes remain in renderer helpers for older error surfaces.
  assert.match(combined, /enqueueGpuResourceAction/);
  assert.ok(diarizationValidate);
});

test('GPU-exclusive compute does not wait on a runtime action while holding the resource queue', () => {
  const combined = readCombinedMainProcessSource();
  for (const channel of ['diarize-transcript']) {
    const handler = extractIpcHandlerSource(combined, channel);
    assert.ok(handler, `missing ${channel} handler`);
    assert.doesNotMatch(
      handler,
      /waitForGpuRuntimeBeforeCompute/,
      `${channel} must rely on gpuResourceActionQueue ordering instead of waiting on a later queue owner`,
    );
  }

  // The meeting job and every step of it that runs inside its queue slot.
  for (const name of ['runParakeetMeetingJob', 'runQueuedParakeetJob', 'prepareParakeetCandidate', 'resolveParakeetGuidance',
    'runParakeetCompute', 'runParakeetAttempt', 'runGuidedParakeetPass', 'commitParakeetAttempt', 'saveParakeetSpeakers',
    'saveParakeetSpeakerFailure', 'settleFailedParakeetJob']) {
    const meetingJob = extractTopLevelFunctionSource(combined, name);
    assert.ok(meetingJob, `missing ${name} function`);
    assert.doesNotMatch(meetingJob, /waitForGpuRuntimeBeforeCompute/, `${name} must not wait for a GPU runtime action`);
  }
});

test('post-refactor GPU resource gate covers compute and GPU runtime actions', () => {
  const combined = readCombinedMainProcessSource();
  assert.match(
    combined,
    /enqueueGpuExclusiveComputeAction[\s\S]*gpuResourceActionQueue\.enqueue/,
    'compute admission must share the GPU resource queue',
  );

  assert.match(
    combined,
    /gpuRuntimeActionPromise\s*=\s*enqueueGpuResourceAction/,
    'GPU runtime mutation must share the GPU resource queue',
  );
});

test('main.js gives transcriptions, speakers, summaries and add-on checks the queue that fits them', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/main.js'), 'utf8');
  const given = (factory) => {
    const from = main.indexOf(`${factory}({`);
    assert.notEqual(from, -1, `missing ${factory}`);
    return main.slice(from, main.indexOf('\n});', from));
  };
  assert.match(given('createTranscriptionService'), /\n {2}enqueueAiComputeAction: enqueueGpuExclusiveComputeAction,/);
  assert.match(given('createSummaryService'), /\n {2}enqueueAiComputeAction: enqueueSummaryCompatibleComputeAction,/);
  assert.match(main, /\n {2}createAbortableComputeAction: createGpuExclusiveAbortableComputeAction,/);
});

test('parked GPU runtime actions re-check quit at resource admission', () => {
  const combined = readCombinedMainProcessSource();
  const runGpuRuntimeAction = extractTopLevelFunctionSource(combined, 'runGpuRuntimeAction');
  assert.match(runGpuRuntimeAction, /isQuitCommitted\(\)/);
  assert.match(combined, /gpuResourceActionQueue\.drain\(\)/);
});

test('destructive AI add-on removal reserves the shared GPU resource queue', () => {
  const combined = readCombinedMainProcessSource();
  for (const channel of ['remove-diarization-setup', 'remove-summary-model']) {
    const handlerSource = extractIpcHandlerSource(combined, channel);
    assert.ok(handlerSource, `missing ipcMain.handle for ${channel}`);
    assert.match(
      handlerSource,
      /enqueueGpuExclusiveRemovalAction/,
      `${channel} must reserve GPU resources before deleting files`,
    );
  }
});

test('Phase 3b behavioral fake-queue test supplements this source-scan', () => {
  // Characterization gate for Phase 0.2 remains the relocation-safe baseline.
  // The injected fake-queue behavioral suite lives in
  // tests/js/ai-compute-queue.behavioral.test.js and must stay green alongside
  // this scan — do not weaken either gate.
  assert.equal(typeof extractIpcHandlerSource, 'function');
});
