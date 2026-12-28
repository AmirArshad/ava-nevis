'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  readCombinedMainProcessSource,
  extractIpcHandlerSource,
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

test('AI add-on setup handlers stay off the compute queue (H-3)', () => {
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
  assert.match(combined, /addonValidation/);
  assert.match(combined, /Speaker Identification validation/);
  assert.match(combined, /Summary model validation/);
  assert.match(combined, /guidedParakeetTranscription/);
});

test('GPU runtime actions go through the GPU resource queue', () => {
  const combined = readCombinedMainProcessSource();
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

