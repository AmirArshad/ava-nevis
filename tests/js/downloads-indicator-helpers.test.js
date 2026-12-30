'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const { ROOT, readUtf8 } = require('./source-scan-helpers');
const { hideLinks } = require('./fake-element-links');
const { readAppSource, readStyles } = require('./renderer-source-helpers');
const downloadsHelpers = require('../../src/renderer/downloads-indicator-helpers');
const {
  CUDA_MIGRATION_STEP_KINDS,
  buildCudaMigrationDownloadsEntry,
} = require('../../src/renderer/cuda-migration-helpers');
const {
  createDownloadsIndicatorState,
  applyAiAddonProgress,
  applyParakeetSetupProgress,
  markDownloadCancelling,
  markDownloadFailed,
  clearDownloadEntry,
  beginDownloadAttempt,
  clearResolvedFailures,
  upsertCustomDownloadEntry,
  removeCustomDownloadEntry,
  hydrateActiveDownloadsSnapshot,
  buildDownloadsIndicatorView,
} = downloadsHelpers;

test('initial state builds a hidden empty indicator view', () => {
  const state = createDownloadsIndicatorState();
  const view = buildDownloadsIndicatorView(state);

  assert.equal(view.visible, false);
  assert.equal(view.activeCount, 0);
  assert.equal(view.errorCount, 0);
  assert.equal(view.totalCount, 0);
  assert.equal(view.overallPercent, null);
  assert.equal(view.indeterminate, false);
  assert.deepEqual(view.items, []);
});

test('Parakeet setup lifecycle tracks indeterminate phases, determinate transfer stats, completion, cancellation, and error', () => {
  let state = createDownloadsIndicatorState();

  // Checking device is active and indeterminate
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-1',
    operation: 'install',
    phase: 'checking-device',
    downloadedBytes: 0,
    totalBytes: 0,
  }, { now: 1000 });
  let view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, true);
  assert.equal(view.activeCount, 1);
  assert.equal(view.overallPercent, null);
  assert.equal(view.indeterminate, true);
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].id, 'parakeet');
  assert.equal(view.items[0].operationId, 'op-1');
  assert.equal(view.items[0].label, 'Parakeet v3');
  assert.equal(view.items[0].settingsTarget, 'transcription');
  assert.equal(view.items[0].canCancel, true);
  assert.equal(view.items[0].indeterminate, true);

  // Downloading with bytes, speed, and ETA is determinate
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-1',
    operation: 'install',
    phase: 'downloading',
    downloadedBytes: 250 * 1024 * 1024,
    totalBytes: 500 * 1024 * 1024,
    speedBytesPerSec: 10 * 1024 * 1024,
    etaSeconds: 25,
  }, { now: 2000 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.overallPercent, 50);
  assert.equal(view.indeterminate, false);
  assert.equal(view.items[0].percent, 50);
  assert.equal(view.items[0].percentLabel, '50%');
  assert.match(view.items[0].detailText, /262\.1 MB \/ 524\.3 MB/);
  assert.match(view.items[0].detailText, /10\.5 MB\/s/);
  assert.match(view.items[0].detailText, /25s left/);

  // Verifying/validating stays indeterminate even when downloadedBytes === totalBytes
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-1',
    operation: 'install',
    phase: 'verifying',
    downloadedBytes: 500 * 1024 * 1024,
    totalBytes: 500 * 1024 * 1024,
  }, { now: 3000 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.items[0].percent, null);
  assert.equal(view.items[0].indeterminate, true);
  assert.equal(view.overallPercent, null);
  assert.equal(view.indeterminate, true);
  assert.match(view.items[0].detailText, /Verifying/i);

  // Marking cancelling disables Cancel and ignores subsequent active ticks for the same operationId
  state = markDownloadCancelling(state, 'parakeet', { now: 3500 });
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-1',
    operation: 'install',
    phase: 'validating',
    downloadedBytes: 500 * 1024 * 1024,
    totalBytes: 500 * 1024 * 1024,
  }, { now: 3600 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.items[0].isCancelling, true);
  assert.equal(view.items[0].canCancel, false);
  assert.match(view.items[0].detailText, /Cancelling/i);

  // Cancelled removes entry cleanly so count never sticks > 0
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-1',
    phase: 'cancelled',
    code: 'AI_ADDON_SETUP_CANCELLED',
    message: 'Parakeet setup was cancelled.',
  }, { now: 4000 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, false);
  assert.equal(view.activeCount, 0);
  assert.equal(view.errorCount, 0);

  // Repair error surfaces failure state with settings target and no silent retry
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-2',
    operation: 'repair',
    phase: 'error',
    code: 'PARAKEET_ARTIFACT_INVALID',
    message: 'Parakeet files failed the integrity check.',
  }, { now: 5000 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, true);
  assert.equal(view.activeCount, 0);
  assert.equal(view.errorCount, 1);
  assert.equal(view.hasErrors, true);
  assert.equal(view.items[0].isError, true);
  assert.equal(view.items[0].canCancel, false);
  assert.equal(view.items[0].label, 'Parakeet v3 (Repair)');
  assert.match(view.items[0].detailText, /^Parakeet v3 was not repaired\. .*did not pass a check/);
  assert.equal(view.items[0].errorDetails, 'Parakeet files failed the integrity check.');

  // Completed removes entry
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-3',
    phase: 'downloading',
    downloadedBytes: 100,
    totalBytes: 200,
  }, { now: 6000 });
  state = applyParakeetSetupProgress(state, {
    operationId: 'op-3',
    phase: 'completed',
    status: 'ready',
  }, { now: 7000 });
  assert.equal(buildDownloadsIndicatorView(state).visible, false);
});

test('AI add-on progress handles diarization and summary phases, repair cancel with status ready, and repair error with status ready', () => {
  let state = createDownloadsIndicatorState();

  state = applyAiAddonProgress(state, {
    feature: 'diarization',
    phase: 'downloading',
    percent: 40,
    downloadedBytes: 40 * 1024 * 1024,
    totalBytes: 100 * 1024 * 1024,
    speedBytesPerSec: 5 * 1024 * 1024,
    etaSeconds: 12,
    message: 'Downloading Speakrs model…',
  }, { now: 1000 });

  state = applyAiAddonProgress(state, {
    feature: 'summary',
    modelId: 'gemma-4-12b',
    phase: 'downloading-runtime',
    percent: 20,
    downloadedBytes: 100 * 1024 * 1024,
    totalBytes: 500 * 1024 * 1024,
    message: 'Downloading llama.cpp runtime…',
  }, {
    now: 1100,
    resolveModelLabel: (modelId) => (modelId === 'gemma-4-12b' ? 'Gemma 4 12B' : ''),
  });

  let view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, true);
  assert.equal(view.activeCount, 2);
  assert.equal(view.pillLabel, '2 downloads');
  // Byte-weighted: (40 + 100) / (100 + 500) = 140 / 600 = 23%
  assert.equal(view.overallPercent, 23);
  assert.equal(view.items[0].label, 'Speaker Identification');
  assert.equal(view.items[0].settingsTarget, 'diarization');
  assert.equal(view.items[1].label, 'Summaries & Chat (Gemma 4 12B)');
  assert.equal(view.items[1].settingsTarget, 'summary');
  assert.equal(view.items[1].modelId, 'gemma-4-12b');

  // Repair cancellation can emit phase: 'cancelled' alongside status: 'ready' (keeping legacy install)
  state = applyAiAddonProgress(state, {
    feature: 'summary',
    modelId: 'gemma-4-12b',
    phase: 'cancelled',
    status: 'ready',
    percent: 0,
    message: 'Repair canceled.',
  }, { now: 1200 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.activeCount, 1);
  assert.equal(view.errorCount, 0);
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].id, 'diarization');

  // Repair failure can emit phase: 'error' alongside status: 'ready' (keeping legacy install)
  state = applyAiAddonProgress(state, {
    feature: 'summary',
    modelId: 'gemma-4-12b',
    phase: 'error',
    status: 'ready',
    message: 'Download failed: could not verify the file. Try again.',
  }, {
    now: 1300,
    resolveModelLabel: (modelId) => (modelId === 'gemma-4-12b' ? 'Gemma 4 12B' : ''),
  });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.activeCount, 1);
  assert.equal(view.errorCount, 1);
  assert.equal(view.items[0].id, 'diarization');
  assert.equal(view.items[1].id, 'summary');
  assert.equal(view.items[1].isError, true);
  assert.equal(view.items[1].detailText, 'Summaries & Chat was not set up. The downloaded files did not pass a check, so they were not used. Try again.');
  assert.equal(view.items[1].errorDetails, 'Download failed: could not verify the file. Try again.');
  assert.deepEqual([view.items[0].errorDetails], [''], 'running work has no details');

  // Diarization finishes cleanly
  state = applyAiAddonProgress(state, {
    feature: 'diarization',
    phase: 'ready',
    status: 'ready',
    percent: 100,
    message: 'Ready',
  }, { now: 1400 });
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.activeCount, 0);
  assert.equal(view.errorCount, 1);
  assert.equal(view.visible, true);
  assert.equal(view.pillLabel, 'Download failed');

  // Dismissing the error clears the indicator completely
  state = clearDownloadEntry(state, 'summary');
  view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, false);
  assert.equal(view.totalCount, 0);
});

const FAR_FUTURE = Number.MAX_SAFE_INTEGER;
const ids = (state) => buildDownloadsIndicatorView(state).items.map((item) => item.id);

test('a failed download survives arbitrarily long and leaves only through dismiss, retry or success', () => {
  const failed = applyParakeetSetupProgress(createDownloadsIndicatorState(), {
    operationId: 'op-1',
    operation: 'install',
    phase: 'error',
    message: 'Disk full.',
  }, { now: 1000 });

  // Unrelated activity and refreshes long afterwards keep it pinned.
  let later = applyAiAddonProgress(failed, { feature: 'diarization', phase: 'downloading', percent: 5 }, { now: FAR_FUTURE });
  later = applyAiAddonProgress(later, { feature: 'diarization', phase: 'ready', status: 'ready' }, { now: FAR_FUTURE });
  later = hydrateActiveDownloadsSnapshot(later, { items: [] }, { now: FAR_FUTURE });
  assert.deepEqual(later.entries.parakeet, failed.entries.parakeet);
  assert.equal(buildDownloadsIndicatorView(later).pillLabel, 'Download failed');

  // Dismiss
  assert.deepEqual(ids(clearDownloadEntry(later, 'parakeet')), []);

  // Retry replaces the failure with fresh running work
  const retried = applyParakeetSetupProgress(later, { operationId: 'op-2', operation: 'repair', phase: 'checking-device' }, { now: 5000 });
  assert.deepEqual(ids(retried), ['parakeet']);
  assert.equal(retried.entries.parakeet.status, 'active');
  assert.equal(retried.entries.parakeet.startedAt, 5000);
  assert.equal(retried.entries.parakeet.operation, 'repair');

  // Success
  assert.deepEqual(ids(applyParakeetSetupProgress(later, { operationId: 'op-3', phase: 'completed', status: 'ready' })), []);
});

test('beginDownloadAttempt drops the previous failure before the first progress event', () => {
  let state = markDownloadFailed(createDownloadsIndicatorState(), 'diarization', { message: 'First failure.' });
  state = beginDownloadAttempt(state, 'diarization');
  assert.deepEqual(ids(state), []);

  // A retry that fails immediately shows its own message.
  state = markDownloadFailed(state, 'diarization', { message: 'Second failure.' });
  assert.equal(buildDownloadsIndicatorView(state).items[0].errorDetails, 'Second failure.');

  // It never removes a running download.
  const running = applyAiAddonProgress(state, { feature: 'diarization', phase: 'downloading' });
  assert.equal(beginDownloadAttempt(running, 'diarization').entries.diarization.status, 'active');
});

test('a dismissed or pinned failure is never revived by re-hydration or a late progress tick', () => {
  const failedItem = {
    id: 'parakeet', source: 'parakeet', operationId: 'op-1', phase: 'error', status: 'error', message: 'Disk full.',
  };
  const snapshot = {
    items: [
      failedItem,
      { id: 'summary', source: 'summary', phase: 'error', status: 'active', modelId: 'a' },
      { id: 'diarization', source: 'diarization', phase: 'cancelled', status: 'active' },
      { id: 'cuda-migration', source: 'migration', status: 'error', message: 'Stopped.' },
    ],
  };
  assert.deepEqual(ids(hydrateActiveDownloadsSnapshot(createDownloadsIndicatorState(), snapshot)), []);

  const pinned = applyParakeetSetupProgress(createDownloadsIndicatorState(), {
    operationId: 'op-1', phase: 'error', message: 'Disk full.',
  });
  const afterLateTick = applyParakeetSetupProgress(pinned, {
    operationId: 'op-1', phase: 'downloading', downloadedBytes: 1, totalBytes: 2,
  });
  assert.equal(afterLateTick.entries.parakeet.status, 'error');
});

test('a failure for one summary model stays pinned while another model runs, succeeds or fails', () => {
  const resolveModelLabel = (modelId) => ({ a: 'Model A', b: 'Model B' })[modelId] || '';
  const summary = (state, event) => applyAiAddonProgress(state, { feature: 'summary', ...event }, { resolveModelLabel });
  const failedA = summary(createDownloadsIndicatorState(), { modelId: 'a', phase: 'error', status: 'error', message: 'A failed.' });

  const runningB = summary(failedA, { modelId: 'b', phase: 'downloading', percent: 10 });
  assert.deepEqual(ids(runningB), ['summary', 'summary:a']);
  assert.equal(runningB.entries.summary.label, 'Summaries & Chat (Model B)');
  assert.equal(runningB.entries['summary:a'].label, 'Summaries & Chat (Model A)');

  // B finishing or being cancelled leaves A's failure alone.
  assert.deepEqual(ids(summary(runningB, { modelId: 'b', phase: 'ready', status: 'ready' })), ['summary:a']);
  assert.deepEqual(ids(summary(runningB, { modelId: 'b', phase: 'cancelled', status: 'notConfigured' })), ['summary:a']);
  assert.deepEqual(ids(summary(failedA, { modelId: 'b', phase: 'cancelled' })), ['summary']);

  // Both failures are separately dismissable.
  const bothFailed = summary(runningB, { modelId: 'b', phase: 'error', status: 'error', message: 'B failed.' });
  const view = buildDownloadsIndicatorView(bothFailed);
  assert.equal(view.errorCount, 2);
  assert.equal(view.pillLabel, '2 downloads failed');
  assert.deepEqual(ids(clearDownloadEntry(bothFailed, 'summary:a')), ['summary']);
  assert.deepEqual(ids(clearDownloadEntry(bothFailed, 'summary')), ['summary:a']);

  // Retrying or removing A clears only A's failure.
  const retriedA = summary(bothFailed, { modelId: 'a', phase: 'downloading' });
  assert.deepEqual(ids(retriedA), ['summary', 'summary:b']);
  assert.deepEqual(ids(clearResolvedFailures(bothFailed, 'summary', { modelId: 'a' })), ['summary']);

  // Speaker Identification is one target whatever model ID its events carry.
  let speaker = applyAiAddonProgress(createDownloadsIndicatorState(), { feature: 'diarization', modelId: 'legacy', phase: 'error' });
  speaker = applyAiAddonProgress(speaker, { feature: 'diarization', modelId: 'speakrs', phase: 'downloading' });
  assert.deepEqual(ids(speaker), ['diarization']);
});

test('removal clears a stale failure but never a running download', () => {
  let state = markDownloadFailed(createDownloadsIndicatorState(), 'parakeet', { message: 'Disk full.' });
  state = applyAiAddonProgress(state, { feature: 'diarization', phase: 'downloading' });
  assert.deepEqual(ids(clearResolvedFailures(state, 'parakeet')), ['diarization']);
  assert.equal(clearResolvedFailures(state, 'diarization'), state);

  const failed = applyAiAddonProgress(createDownloadsIndicatorState(), { feature: 'diarization', phase: 'error' });
  assert.deepEqual(ids(applyAiAddonProgress(failed, {
    feature: 'diarization', phase: 'notConfigured', status: 'notConfigured',
  })), []);
});

test('the pill separates running downloads from failures', () => {
  const running = applyAiAddonProgress(createDownloadsIndicatorState(), { feature: 'summary', phase: 'validating' });
  let view = buildDownloadsIndicatorView(running);
  assert.equal(view.pillLabel, '1 download');
  assert.equal(view.pillFailedLabel, '');

  const mixed = markDownloadFailed(running, 'parakeet', { message: 'Disk full.' });
  view = buildDownloadsIndicatorView(mixed);
  assert.equal(view.pillLabel, '1 download');
  assert.equal(view.pillFailedLabel, '1 failed');
  assert.equal(view.popoverSummary, '1 active · 1 failed');
  assert.match(view.pillAriaLabel, /1 download, in progress, 1 failed/);

  view = buildDownloadsIndicatorView(clearDownloadEntry(mixed, 'summary'));
  assert.equal(view.pillLabel, 'Download failed');
  assert.equal(view.pillFailedLabel, '');
  assert.equal(view.indeterminate, false);
  assert.equal(view.overallPercent, null);
  assert.doesNotMatch(view.pillAriaLabel, /progress|complete/);
});

test('a failed CUDA migration entry stays pinned until dismiss, retry or its failed step is resolved', () => {
  const failedStep = (kind, extra = {}) => upsertCustomDownloadEntry(createDownloadsIndicatorState(), buildCudaMigrationDownloadsEntry({
    status: 'failed',
    stepIndex: 1,
    totalSteps: 3,
    step: { kind, label: 'Upgrade step', ...extra },
    message: 'Stopped at step 2.',
  }), { now: 1000 });

  const parakeet = failedStep(CUDA_MIGRATION_STEP_KINDS.REPAIR_PARAKEET_CUDA);
  assert.deepEqual(ids(hydrateActiveDownloadsSnapshot(parakeet, { items: [] }, { now: FAR_FUTURE })), ['cuda-migration']);
  assert.deepEqual(ids(applyAiAddonProgress(parakeet, { feature: 'diarization', phase: 'ready' })), ['cuda-migration']);
  assert.deepEqual(ids(removeCustomDownloadEntry(parakeet, 'cuda-migration')), []);

  const retried = upsertCustomDownloadEntry(parakeet, { id: 'cuda-migration', source: 'migration', status: 'active' }, { now: 5000 });
  assert.equal(retried.entries['cuda-migration'].status, 'active');
  assert.equal(retried.entries['cuda-migration'].startedAt, 5000);
  assert.equal(retried.entries['cuda-migration'].message, 'Working…');
  assert.equal('resolvedBy' in retried.entries['cuda-migration'], false);

  assert.deepEqual(ids(applyParakeetSetupProgress(parakeet, { phase: 'completed', status: 'ready' })), []);

  const model = failedStep(CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL, { modelId: 'a' });
  assert.deepEqual(ids(applyAiAddonProgress(model, { feature: 'summary', modelId: 'b', phase: 'ready', status: 'ready' })), ['cuda-migration']);
  assert.deepEqual(ids(applyAiAddonProgress(model, { feature: 'summary', modelId: 'a', phase: 'ready', status: 'ready' })), []);

  const legacy = failedStep(CUDA_MIGRATION_STEP_KINDS.REMOVE_LEGACY_CUDA12);
  assert.deepEqual(ids(clearResolvedFailures(legacy, 'legacy-cuda12')), []);
});

test('hydrateActiveDownloadsSnapshot restores in-flight Parakeet operationId and AI add-ons across reload and reconciles stale entries', () => {
  let state = createDownloadsIndicatorState();
  // Suppose a stale active entry existed before reconciliation
  state = applyAiAddonProgress(state, {
    feature: 'diarization',
    phase: 'downloading',
    percent: 15,
    message: 'Downloading…',
  }, { now: 100 });

  state = hydrateActiveDownloadsSnapshot(state, {
    items: [
      {
        id: 'parakeet',
        source: 'parakeet',
        operationId: 'reload-op-42',
        operation: 'install',
        phase: 'downloading',
        status: 'active',
        downloadedBytes: 300 * 1024 * 1024,
        totalBytes: 600 * 1024 * 1024,
        speedBytesPerSec: 15 * 1024 * 1024,
        etaSeconds: 20,
        cancellable: true,
        startedAt: 500,
      },
      {
        id: 'summary',
        source: 'summary',
        feature: 'summary',
        modelId: 'qwen3.5-9b-q4-k-m',
        phase: 'extracting-runtime',
        status: 'cancelling',
        cancellable: false,
        message: 'Cancelling…',
        startedAt: 600,
      },
    ],
  }, {
    now: 1000,
    resolveModelLabel: (modelId) => (modelId === 'qwen3.5-9b-q4-k-m' ? 'Qwen3.5 9B' : ''),
  });

  const view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, true);
  assert.equal(view.activeCount, 2);
  assert.equal(view.items.find((i) => i.id === 'diarization'), undefined);

  const parakeet = view.items.find((i) => i.id === 'parakeet');
  assert.ok(parakeet);
  assert.equal(parakeet.operationId, 'reload-op-42');
  assert.equal(parakeet.canCancel, true);
  assert.equal(parakeet.percent, 50);

  const summary = view.items.find((i) => i.id === 'summary');
  assert.ok(summary);
  assert.equal(summary.label, 'Summaries & Chat (Qwen3.5 9B)');
  assert.equal(summary.isCancelling, true);
  assert.equal(summary.canCancel, false);
});

test('extensible custom download entries support Task E migration progress cleanly', () => {
  let state = createDownloadsIndicatorState();
  state = upsertCustomDownloadEntry(state, {
    id: 'migration:cuda13',
    source: 'migration',
    label: 'CUDA 13 Runtime Migration',
    phase: 'downloading',
    status: 'active',
    percent: 65,
    message: 'Upgrading Parakeet GPU runtime (step 1 of 2)…',
    cancellable: true,
    settingsTarget: 'ai-addons',
  }, { now: 1000 });

  let view = buildDownloadsIndicatorView(state);
  assert.equal(view.visible, true);
  assert.equal(view.activeCount, 1);
  assert.equal(view.overallPercent, 65);
  assert.equal(view.items[0].source, 'migration');
  assert.equal(view.items[0].canCancel, true);
  assert.equal(view.items[0].detailText, 'Upgrading Parakeet GPU runtime (step 1 of 2)…');

  // Terminal status removes custom entry
  state = upsertCustomDownloadEntry(state, {
    id: 'migration:cuda13',
    source: 'migration',
    status: 'completed',
  }, { now: 2000 });
  assert.equal(buildDownloadsIndicatorView(state).visible, false);

  // removeCustomDownloadEntry also removes cleanly
  state = upsertCustomDownloadEntry(state, {
    id: 'migration:cuda13',
    source: 'migration',
    label: 'CUDA 13 Runtime Migration',
    status: 'active',
  }, { now: 3000 });
  state = removeCustomDownloadEntry(state, 'migration:cuda13');
  assert.equal(buildDownloadsIndicatorView(state).visible, false);
});

test('ignores malformed or unknown progress inputs without throwing', () => {
  const initial = createDownloadsIndicatorState();
  assert.deepEqual(applyAiAddonProgress(initial, null), initial);
  assert.deepEqual(applyAiAddonProgress(initial, { feature: 'unknown', phase: 'downloading' }), initial);
  assert.deepEqual(applyParakeetSetupProgress(initial, null), initial);
  assert.deepEqual(applyParakeetSetupProgress(initial, { phase: 'unknown-phase' }), initial);
  assert.deepEqual(hydrateActiveDownloadsSnapshot(initial, null), initial);
});

test('index.html and styles.css wire top-bar downloads indicator with accessible semantics and reduced-motion support', () => {
  const html = readUtf8(path.join(ROOT, 'src/renderer/index.html'));
  const css = readStyles();

  assert.match(html, /id="downloads-indicator"/);
  assert.match(html, /id="downloads-indicator-trigger"[\s\S]*?aria-expanded="false"[\s\S]*?aria-controls="downloads-indicator-popover"[\s\S]*?aria-haspopup="dialog"/);
  assert.match(html, /id="downloads-indicator-popover"[\s\S]*?role="dialog"/);
  assert.match(html, /id="downloads-indicator-label"[^>]*aria-live="polite"/);
  assert.match(html, /id="downloads-popover-summary"[^>]*aria-live="polite"/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.downloads-indicator-bar-fill\.is-indeterminate/);
});

test('renderer wiring subscribes Parakeet progress once, hydrates after reload, cancels with operationId, and handles Escape focus restore without listener leaks', async () => {
  const appSource = readAppSource();

  function extractBalanced(marker) {
    const start = appSource.indexOf(marker);
    assert.notEqual(start, -1, `missing ${marker}`);
    const open = appSource.indexOf('{', appSource.indexOf(') {', start));
    let depth = 0;
    for (let i = open; i < appSource.length; i += 1) {
      if (appSource[i] === '{') depth += 1;
      if (appSource[i] === '}') {
        depth -= 1;
        if (depth === 0) return appSource.slice(start, i + 1);
      }
    }
    assert.fail(`unbalanced ${marker}`);
    return '';
  }

  const shownDetails = [];
  let focused = null;
  function makeEl(tag, id = '') {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      hidden: false,
      disabled: false,
      textContent: '',
      title: '',
      dataset: {},
      style: {},
      children: [],
      parentNode: null,
      focusCount: 0,
      get childNodes() { return this.children; },
      get className() { return [...classes].join(' '); },
      set className(value) {
        classes.clear();
        for (const token of String(value || '').split(/\s+/).filter(Boolean)) classes.add(token);
      },
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        remove(...names) { names.forEach((n) => classes.delete(n)); },
        contains(name) { return classes.has(name); },
        toggle(name, force) {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) {
            classes.add(name);
          } else {
            classes.delete(name);
          }
        },
      },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      appendChild(child) {
        if (child.parentNode) child.remove();
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        if (child.parentNode) child.remove();
        child.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx === -1) this.children.push(child);
        else this.children.splice(idx, 0, child);
        return child;
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx !== -1) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      replaceChildren(...items) {
        for (const c of [...this.children]) c.parentNode = null;
        this.children = [];
        for (const item of items) this.appendChild(item);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx !== -1) list.splice(idx, 1);
      },
      dispatch(type, event = {}) {
        const evt = { target: this, preventDefault() {}, ...event };
        for (const fn of listeners.get(type) || []) fn(evt);
      },
      listenerCount(type) {
        return (listeners.get(type) || []).length;
      },
      contains(node) {
        let cur = node;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      closest(selector) {
        let cur = this;
        while (cur) {
          if (selector === '[hidden]' && cur.hidden) return cur;
          if (selector === '[data-download-action]' && cur.dataset.downloadAction) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector(selector) {
        const walk = (node) => {
          for (const child of node.children) {
            if (selector === 'button:not([disabled])' && child.tagName === 'BUTTON' && !child.disabled) return child;
            if (selector.startsWith('.') && child.classList.contains(selector.slice(1))) return child;
            if (selector === '[data-download-action="settings"]' && child.dataset.downloadAction === 'settings') return child;
            if (selector === '[data-download-action="dismiss"]' && child.dataset.downloadAction === 'dismiss') return child;
            if (selector === '.downloads-item-actions > button:last-child'
              && node.classList.contains('downloads-item-actions')
              && child === node.children[node.children.length - 1]) return child;
            const nested = walk(child);
            if (nested) return nested;
          }
          return null;
        };
        return walk(this);
      },
      focus() {
        this.focusCount += 1;
        focused = this;
      },
    };
    return hideLinks(el);
  }

  const container = makeEl('div', 'downloads-indicator');
  container.hidden = true;
  const trigger = makeEl('button', 'downloads-indicator-trigger');
  const labelEl = makeEl('span', 'downloads-indicator-label');
  const barEl = makeEl('span', 'downloads-indicator-bar');
  const barFillEl = makeEl('span', 'downloads-indicator-bar-fill');
  const failedEl = makeEl('span', 'downloads-indicator-failed');
  const popover = makeEl('div', 'downloads-indicator-popover');
  popover.hidden = true;
  const summaryEl = makeEl('span', 'downloads-popover-summary');
  const closeBtn = makeEl('button', 'downloads-popover-close');
  const listEl = makeEl('div', 'downloads-popover-list');
  container.appendChild(trigger);
  container.appendChild(popover);
  popover.appendChild(closeBtn);
  popover.appendChild(listEl);

  const byId = new Map([
    ['downloads-indicator', container],
    ['downloads-indicator-trigger', trigger],
    ['downloads-indicator-label', labelEl],
    ['downloads-indicator-bar', barEl],
    ['downloads-indicator-bar-fill', barFillEl],
    ['downloads-indicator-failed', failedEl],
    ['downloads-indicator-popover', popover],
    ['downloads-popover-summary', summaryEl],
    ['downloads-popover-close', closeBtn],
    ['downloads-popover-list', listEl],
  ]);

  const railButton = makeEl('button', 'active-rail-button');
  const docListeners = new Map();
  let parakeetListenerSubscriptions = 0;
  let parakeetProgressCallback = null;
  const cancelCalls = [];

  const context = {
    ...downloadsHelpers,
    applyDownloadsIndicatorAiAddonProgress: downloadsHelpers.applyAiAddonProgress,
    applyDownloadsIndicatorParakeetProgress: downloadsHelpers.applyParakeetSetupProgress,
    buildSetupCancellationOptions: (operationId) => ({ engine: 'parakeet', operationId }),
    parakeetSetupProgressListenerBound: false,
    transcriptionEngineSettingsListenersBound: false,
    downloadsIndicatorBound: false,
    downloadsIndicatorState: downloadsHelpers.createDownloadsIndicatorState(),
    downloadsIndicatorPopoverOpen: false,
    isWindowOpen: () => false,
    downloadsIndicatorCustomCancelHandlers: new Map(),
    setErrorDetailsAfter: (el, details) => { shownDetails.push(details); },
    parakeetEngineSettingsBusy: false,
    parakeetEngineOperation: null,
    parakeetSetupOperationId: null,
    parakeetSetupProgress: null,
    parakeetSetupCancelRequested: false,
    aiAddonStatusSnapshot: null,
    initSettingsTab: {},
    renderTranscriptionEngineSettings() {},
    updateHomeAiAddonCTA() {},
    refreshCurrentMeetingAudioOnlyUI() {},
    refreshTranscriptionEngineStatus: async () => {},
    activateTab() {},
    openSettingsAtAiAddons() {},
    openSettingsAtDiarizationAddon() {},
    setSettingsTranscriptionTab() {},
    renderQwen3AsrSettings() {},
    syncTranscriptionActiveEngineBadge() {},
    syncCustomVocabularyField() {},
    transcriptionEnginePreferences: { activeEngine: 'parakeet', transcriptionLanguage: 'auto' },
    getPreferredScrollBehavior: () => 'auto',
    addLog() {},
    registerCleanup() {},
    setTimeout() { assert.fail('the downloads indicator must not schedule timers'); },
    setInterval() { assert.fail('the downloads indicator must not schedule timers'); },
    console,
    document: {
      // A removed or hidden element loses focus, as in the browser.
      get activeElement() {
        return focused && (focused === railButton || (container.contains(focused) && !focused.closest('[hidden]'))) ? focused : null;
      },
      querySelector(selector) {
        if (selector === '.icon-rail .rail-btn.active') return railButton;
        assert.equal(selector, '#downloads-popover-list [data-download-action="dismiss"]');
        return listEl.querySelector('[data-download-action="dismiss"]');
      },
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeEl(tag),
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
      removeEventListener() {},
    },
    window: {
      electronAPI: {
        onTranscriptionEngineSetupProgress(cb) {
          parakeetListenerSubscriptions += 1;
          parakeetProgressCallback = cb;
          return () => {};
        },
        getActiveDownloadsState: async () => ({
          items: [{
            id: 'parakeet',
            source: 'parakeet',
            operationId: 'reloaded-op-99',
            operation: 'install',
            phase: 'downloading',
            status: 'active',
            downloadedBytes: 250 * 1024 * 1024,
            totalBytes: 500 * 1024 * 1024,
            cancellable: true,
            startedAt: 1000,
          }],
        }),
        cancelTranscriptionEngineSetup: async (opts) => {
          cancelCalls.push({ ...opts });
          return { ok: true };
        },
      },
    },
  };

  vm.createContext(context);
  vm.runInContext([
    extractBalanced('function handleParakeetSetupProgress('),
    extractBalanced('function ensureParakeetSetupProgressListener() {'),
    extractBalanced('function setupTranscriptionEngineSettings() {'),
    extractBalanced('function resolveDownloadsIndicatorModelLabel('),
    extractBalanced('function getUntrackedParakeetSetup('),
    extractBalanced('function setDownloadsIndicatorState('),
    extractBalanced('function handleDownloadsIndicatorAiAddonProgress('),
    extractBalanced('function handleDownloadsIndicatorParakeetProgress('),
    extractBalanced('function clearDownloadsIndicatorEntry('),
    extractBalanced('function beginDownloadsIndicatorAttempt('),
    extractBalanced('function clearResolvedDownloadFailures('),
    extractBalanced('function ensureDownloadsIndicatorError('),
    extractBalanced('function upsertGlobalDownloadEntry('),
    extractBalanced('function removeGlobalDownloadEntry('),
    extractBalanced('function navigateToDownloadSettings('),
    extractBalanced('async function cancelDownloadFromIndicator('),
    extractBalanced('function openDownloadsPopover() {'),
    extractBalanced('function closeDownloadsPopover('),
    extractBalanced('function dismissDownloadFailure('),
    extractBalanced('function createDownloadsItemNode('),
    extractBalanced('function updateDownloadsItemNode('),
    extractBalanced('function renderDownloadsIndicator() {'),
    extractBalanced('async function hydrateActiveDownloadsIndicator() {'),
    extractBalanced('function setupDownloadsIndicator() {'),
  ].join('\n'), context);

  context.setupDownloadsIndicator();
  context.setupTranscriptionEngineSettings();
  await new Promise(setImmediate);

  // Parakeet progress listener subscribed exactly once even after Settings opens
  assert.equal(parakeetListenerSubscriptions, 1);

  // Reload hydration populated the top-bar pill and popover row
  assert.equal(container.hidden, false);
  assert.equal(labelEl.textContent, '1 download');
  assert.equal(failedEl.hidden, true);
  assert.equal(listEl.children.length, 1);
  const initialRow = listEl.children[0];

  // Progress update reuses the exact row node and attaches zero per-row click listeners
  parakeetProgressCallback({
    operationId: 'reloaded-op-99',
    phase: 'downloading',
    downloadedBytes: 300 * 1024 * 1024,
    totalBytes: 500 * 1024 * 1024,
  });
  assert.equal(listEl.children[0], initialRow);
  assert.equal(initialRow.listenerCount('click'), 0);

  // Open popover, press Escape -> closes and restores focus to trigger
  trigger.dispatch('click');
  assert.equal(popover.hidden, false);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  for (const fn of docListeners.get('keydown') || []) {
    fn({ key: 'Escape', preventDefault() {} });
  }
  assert.equal(popover.hidden, true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(trigger.focusCount, 1);

  // Reopen and click Cancel via delegated list listener -> passes reloaded operationId
  trigger.dispatch('click');
  const cancelBtn = initialRow.querySelector('.downloads-item-actions > button:last-child');
  assert.equal(cancelBtn.dataset.downloadAction, 'cancel');
  assert.equal(cancelBtn.dataset.downloadId, 'parakeet');
  listEl.dispatch('click', { target: cancelBtn });
  await new Promise(setImmediate);
  assert.deepEqual(cancelCalls, [{ engine: 'parakeet', operationId: 'reloaded-op-99' }]);

  // Failures beside a running download get their own tag instead of joining the download count.
  context.handleDownloadsIndicatorAiAddonProgress({ feature: 'diarization', phase: 'error', message: 'Network timeout.' });
  assert.equal(labelEl.textContent, '1 download');
  assert.equal(failedEl.textContent, '1 failed');
  assert.equal(failedEl.hidden, false);
  assert.equal(trigger.classList.contains('has-errors-only'), false);

  // Only failures left: no bar, no running label. Closing and reopening keeps them.
  parakeetProgressCallback({ operationId: 'reloaded-op-99', phase: 'error', message: 'Disk full.' });
  assert.equal(labelEl.textContent, '2 downloads failed');
  assert.equal(failedEl.hidden, true);
  assert.equal(barEl.hidden, true);
  assert.equal(barFillEl.classList.contains('is-indeterminate'), false);
  assert.equal(trigger.classList.contains('has-errors-only'), true);
  context.closeDownloadsPopover();
  context.openDownloadsPopover();
  assert.equal(listEl.children.length, 2);

  // Each failure dismisses on its own and focus moves to the next one, then the popover closes.
  const dismissButton = (row) => row.querySelector('.downloads-item-actions > button:last-child');
  const [firstRow, secondRow] = listEl.children;
  listEl.dispatch('click', { target: dismissButton(firstRow) });
  assert.deepEqual(listEl.children, [secondRow]);
  assert.equal(dismissButton(secondRow).focusCount, 1);
  listEl.dispatch('click', { target: dismissButton(secondRow) });
  assert.equal(container.hidden, true);
  assert.equal(popover.hidden, true);
  // The indicator went away with its last download, so focus moves to the open page's rail button.
  assert.equal(railButton.focusCount, 1);
  assert.equal(context.document.activeElement, railButton);

  // A focused row that finishes while another one stays moves focus to Close, never to the page.
  context.handleDownloadsIndicatorAiAddonProgress({ feature: 'diarization', phase: 'downloading', percent: 10 });
  context.handleDownloadsIndicatorAiAddonProgress({ feature: 'summary', modelId: 'a', phase: 'downloading', percent: 10 });
  context.openDownloadsPopover();
  listEl.children[0].querySelector('.downloads-item-actions > button:last-child').focus();
  const closeFocus = closeBtn.focusCount;
  context.clearDownloadsIndicatorEntry(listEl.children[0].dataset.downloadId);
  assert.equal(closeBtn.focusCount, closeFocus + 1);
  // The last one finishing on its own hides the indicator. Focus elsewhere on the page is left alone.
  context.clearDownloadsIndicatorEntry(listEl.children[0].dataset.downloadId);
  assert.equal(container.hidden, true);
  assert.equal(railButton.focusCount, 2);
  context.handleDownloadsIndicatorAiAddonProgress({ feature: 'diarization', phase: 'downloading', percent: 10 });
  context.clearDownloadsIndicatorEntry('diarization');
  assert.equal(railButton.focusCount, 2);

  // Starting a retry clears the pinned failure, and an immediate failure shows its own message.
  context.ensureDownloadsIndicatorError('summary', 'First failure.', 'a');
  context.beginDownloadsIndicatorAttempt('summary', 'a');
  assert.equal(container.hidden, true);
  context.ensureDownloadsIndicatorError('summary', 'Second failure.', 'a');
  assert.match(listEl.children[0].querySelector('.downloads-item-detail').textContent, /^Summaries & Chat was not set up\. /);
  assert.equal(shownDetails.at(-1), 'Second failure.');
  context.clearResolvedDownloadFailures('summary', 'a');
  assert.equal(container.hidden, true);

  // A failed custom entry drops its cancel handler with the running state.
  context.upsertGlobalDownloadEntry({ id: 'cuda-migration', status: 'active' }, { onCancel() {} });
  assert.equal(context.downloadsIndicatorCustomCancelHandlers.size, 1);
  context.upsertGlobalDownloadEntry({ id: 'cuda-migration', status: 'error', message: 'Stopped.' });
  assert.equal(context.downloadsIndicatorCustomCancelHandlers.size, 0);
  assert.equal(labelEl.textContent, 'Download failed');
});

test('renderer clears or replaces stale failures at every setup and removal entry point', () => {
  const appSource = readAppSource();
  assert.match(appSource, /async function withAiAddonSetupAction\([^)]*\) \{[\s\S]{0,120}beginDownloadsIndicatorAttempt\(feature\)/);
  assert.match(appSource, /async function startOnboardingSummarySetup\(\) \{[\s\S]{0,320}beginDownloadsIndicatorAttempt\('summary', modelId\)/);
  assert.match(appSource, /removeSummaryModel\(\{\}\);\s*clearResolvedDownloadFailures\('summary', removedModelId\)/);
  assert.match(appSource, /removeTranscriptionEngine\([\s\S]{0,420}clearResolvedDownloadFailures\('parakeet'\)/);
  assert.match(appSource, /await window\.electronAPI\.uninstallGPU\(\);[\s\S]{0,120}clearResolvedDownloadFailures\('legacy-cuda12'\)/);
});

test('a committed setup that can no longer be cancelled hydrates as running, not as cancelling', () => {
  const state = hydrateActiveDownloadsSnapshot(createDownloadsIndicatorState(), {
    items: [
      { id: 'parakeet', source: 'parakeet', operationId: 'op-1', operation: 'repair', phase: 'validating', status: 'active', cancellable: false, message: 'Checking Parakeet' },
      { id: 'summary', source: 'summary', feature: 'summary', modelId: 'a', operation: 'setup', phase: 'validating', status: 'active', cancellable: false, message: 'Checking model' },
    ],
  }, { now: 1000 });
  const view = buildDownloadsIndicatorView(state);
  assert.deepEqual(view.items.map((item) => [item.id, item.status, item.isCancelling, item.canCancel]), [
    ['parakeet', 'active', false, false],
    ['summary', 'active', false, false],
  ]);
  // Later progress from the same run does not bring the Cancel button back.
  const later = applyAiAddonProgress(state, { feature: 'summary', modelId: 'a', operation: 'setup', phase: 'finalizing' });
  assert.equal(buildDownloadsIndicatorView(later).items.find((item) => item.id === 'summary').canCancel, false);
  const nextRun = applyParakeetSetupProgress(state, { operationId: 'op-2', operation: 'install', phase: 'downloading' });
  assert.equal(buildDownloadsIndicatorView(nextRun).items.find((item) => item.id === 'parakeet').canCancel, true);
});

test('Check setup is never listed as a download or as a failed one', () => {
  const empty = createDownloadsIndicatorState();
  for (const phase of ['checking-device', 'validating', 'error']) {
    assert.deepEqual(ids(applyParakeetSetupProgress(empty, { operationId: 'op-1', operation: 'validate', phase })), [], phase);
  }
  for (const feature of ['summary', 'diarization']) {
    for (const phase of ['validating', 'error', 'cancelled']) {
      assert.deepEqual(ids(applyAiAddonProgress(empty, { feature, operation: 'validate', phase })), [], `${feature} ${phase}`);
    }
  }
  assert.deepEqual(ids(hydrateActiveDownloadsSnapshot(empty, {
    items: [
      { id: 'parakeet', source: 'parakeet', operationId: 'op-1', operation: 'validate', phase: 'validating', status: 'active', cancellable: true },
      { id: 'summary', source: 'summary', modelId: 'a', operation: 'validate', phase: 'validating', status: 'active', cancellable: true },
    ],
  })), []);

  // A check that passes still clears an old failure for the same thing.
  const failed = markDownloadFailed(empty, 'parakeet', { message: 'Disk full.' });
  assert.deepEqual(ids(applyParakeetSetupProgress(failed, { operation: 'validate', phase: 'error', message: 'Broken.' })), ['parakeet']);
  assert.deepEqual(ids(applyParakeetSetupProgress(failed, { operation: 'validate', phase: 'completed', status: 'ready' })), []);
});

test('an upgrade and the step it is running count as one download', () => {
  const entry = buildCudaMigrationDownloadsEntry({
    status: 'running',
    step: { id: 'repair-summary-a', kind: CUDA_MIGRATION_STEP_KINDS.REPAIR_SUMMARY_MODEL, modelId: 'a', label: 'Repair Model A' },
    stepIndex: 0,
    totalSteps: 1,
  });
  let state = upsertCustomDownloadEntry(createDownloadsIndicatorState(), entry, { now: 1000 });
  state = applyAiAddonProgress(state, {
    feature: 'summary', modelId: 'a', operation: 'setup', phase: 'downloading', downloadedBytes: 100 * 1024 * 1024, totalBytes: 400 * 1024 * 1024, percent: 25,
  }, { now: 2000 });
  const view = buildDownloadsIndicatorView(state);
  assert.equal(view.activeCount, 1);
  assert.deepEqual(view.items.map((item) => item.id), ['cuda-migration']);
  assert.match(view.items[0].detailText, /104\.9 MB \/ 419\.4 MB/);

  // An unrelated download is still listed beside it.
  const withSpeakers = applyAiAddonProgress(state, { feature: 'diarization', operation: 'setup', phase: 'downloading' });
  assert.equal(buildDownloadsIndicatorView(withSpeakers).activeCount, 2);
});

test('hydrateActiveDownloadsSnapshot restores Qwen3-ASR downloads by source, feature, or engine and preserves fields (M5)', () => {
  let state = createDownloadsIndicatorState();

  // Hydrate via source: 'qwen3-asr' (0.6B)
  state = hydrateActiveDownloadsSnapshot(state, {
    items: [
      {
        id: 'qwen3-asr',
        source: 'qwen3-asr',
        modelId: 'qwen3-asr-0.6b',
        operationId: 'qwen-op-1',
        operation: 'install',
        phase: 'downloading-model',
        status: 'active',
        downloadedBytes: 200 * 1024 * 1024,
        totalBytes: 400 * 1024 * 1024,
        cancellable: true,
        startedAt: 500,
      },
    ],
  }, { now: 1000 });

  let entry = state.entries['qwen3-asr'];
  assert.ok(entry);
  assert.equal(entry.id, 'qwen3-asr');
  assert.equal(entry.source, 'qwen3-asr');
  assert.equal(entry.engine, 'qwen3-asr');
  assert.equal(entry.modelId, 'qwen3-asr-0.6b');
  assert.equal(entry.operationId, 'qwen-op-1');
  assert.equal(entry.operation, 'install');
  assert.equal(entry.phase, 'downloading-model');
  assert.equal(entry.status, 'active');
  assert.equal(entry.downloadedBytes, 200 * 1024 * 1024);
  assert.equal(entry.totalBytes, 400 * 1024 * 1024);
  assert.equal(entry.percent, 50);
  assert.equal(entry.cancellable, true);
  assert.equal(entry.label, 'Qwen3-ASR 0.6B');
  assert.equal(entry.settingsTarget, 'transcription');

  // Hydrate via engine: 'qwen3-asr' (1.7B) with cancelling status
  state = hydrateActiveDownloadsSnapshot(state, {
    items: [
      {
        id: 'qwen3-asr-1.7b',
        feature: 'transcription',
        engine: 'qwen3-asr',
        modelId: 'qwen3-asr-1.7b',
        operationId: 'qwen-op-2',
        operation: 'install',
        phase: 'downloading-runtime',
        status: 'cancelling',
        percent: 75,
        cancellable: true,
        startedAt: 700,
      },
    ],
  }, { now: 1200 });

  // One entry for the engine, like the live events have, so an event never adds a second row.
  assert.deepEqual(Object.keys(state.entries), ['qwen3-asr']);
  entry = state.entries['qwen3-asr'];
  assert.ok(entry);
  assert.equal(entry.engine, 'qwen3-asr');
  assert.equal(entry.label, 'Qwen3-ASR 1.7B');
  assert.equal(entry.operationId, 'qwen-op-2');
  assert.equal(entry.status, 'cancelling');
  assert.equal(entry.cancellable, false);
  assert.equal(entry.percent, 75);

  // Hydrate via feature: 'qwen3-asr'
  const byFeature = hydrateActiveDownloadsSnapshot(createDownloadsIndicatorState(), {
    items: [
      {
        feature: 'qwen3-asr',
        modelId: 'qwen3-asr-1.7b',
        operationId: 'qwen-op-3',
        phase: 'extracting-runtime',
        status: 'active',
        cancellable: false,
      },
    ],
  }, { now: 1500 });
  const view = buildDownloadsIndicatorView(byFeature);
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].id, 'qwen3-asr');
  assert.equal(view.items[0].engine, 'qwen3-asr');
  assert.equal(view.items[0].label, 'Qwen3-ASR 1.7B');
  assert.equal(view.items[0].operationId, 'qwen-op-3');
  assert.equal(view.items[0].canCancel, false);
});

test('renderer hydrates Qwen3-ASR across reload, cancels with operationId, navigates to Qwen tab, and updates progress in place (M5/M6/L2)', async () => {
  const appSource = readAppSource();
  const transcriptionHelpers = require('../../src/renderer/transcription-engine-helpers');

  function extractBalanced(marker) {
    const start = appSource.indexOf(marker);
    assert.notEqual(start, -1, `missing ${marker}`);
    const open = appSource.indexOf('{', appSource.indexOf(') {', start));
    let depth = 0;
    for (let i = open; i < appSource.length; i += 1) {
      if (appSource[i] === '{') depth += 1;
      if (appSource[i] === '}') {
        depth -= 1;
        if (depth === 0) return appSource.slice(start, i + 1);
      }
    }
    assert.fail(`unbalanced ${marker}`);
    return '';
  }

  function makeEl(tag, id = '') {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      hidden: false,
      disabled: false,
      textContent: '',
      title: '',
      dataset: {},
      style: {},
      children: [],
      parentNode: null,
      replaceChildrenCount: 0,
      scrollCalls: [],
      get childNodes() { return this.children; },
      get className() { return [...classes].join(' '); },
      set className(value) {
        classes.clear();
        for (const token of String(value || '').split(/\s+/).filter(Boolean)) classes.add(token);
      },
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        remove(...names) { names.forEach((n) => classes.delete(n)); },
        contains(name) { return classes.has(name); },
        toggle(name, force) {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) {
            classes.add(name);
          } else {
            classes.delete(name);
          }
        },
      },
      setAttribute(name, value) { attrs.set(name, String(value)); },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
      removeAttribute(name) { attrs.delete(name); },
      append(...items) {
        for (const item of items) this.appendChild(item);
      },
      appendChild(child) {
        if (child && child._isFragment) {
          for (const nested of [...child.children]) this.appendChild(nested);
          return child;
        }
        if (child.parentNode) child.remove();
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        if (child.parentNode) child.remove();
        child.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx === -1) this.children.push(child);
        else this.children.splice(idx, 0, child);
        return child;
      },
      remove() {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        if (idx !== -1) this.parentNode.children.splice(idx, 1);
        this.parentNode = null;
      },
      replaceChildren(...items) {
        this.replaceChildrenCount += 1;
        for (const c of [...this.children]) c.parentNode = null;
        this.children = [];
        for (const item of items) this.appendChild(item);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener() {},
      dispatch(type, event = {}) {
        const evt = { target: this, preventDefault() {}, ...event };
        for (const fn of listeners.get(type) || []) fn(evt);
      },
      contains(node) {
        let cur = node;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      closest(selector) {
        let cur = this;
        while (cur) {
          if (selector === '[hidden]' && cur.hidden) return cur;
          if (selector === '[data-download-action]' && cur.dataset.downloadAction) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector(selector) {
        const walk = (node) => {
          for (const child of node.children) {
            if (selector === 'button:not([disabled])' && child.tagName === 'BUTTON' && !child.disabled) return child;
            if (selector.startsWith('.') && child.classList.contains(selector.slice(1))) return child;
            if (selector === '[data-download-action="settings"]' && child.dataset.downloadAction === 'settings') return child;
            if (selector === '[data-download-action="dismiss"]' && child.dataset.downloadAction === 'dismiss') return child;
            if (selector === '.downloads-item-actions > button:last-child'
              && node.classList.contains('downloads-item-actions')
              && child === node.children[node.children.length - 1]) return child;
            const nested = walk(child);
            if (nested) return nested;
          }
          return null;
        };
        return walk(this);
      },
      scrollIntoView(opts) {
        this.scrollCalls.push(opts);
      },
      focus() {},
    };
    return hideLinks(el);
  }

  const container = makeEl('div', 'downloads-indicator');
  container.hidden = true;
  const trigger = makeEl('button', 'downloads-indicator-trigger');
  const labelEl = makeEl('span', 'downloads-indicator-label');
  const barEl = makeEl('span', 'downloads-indicator-bar');
  const barFillEl = makeEl('span', 'downloads-indicator-bar-fill');
  const failedEl = makeEl('span', 'downloads-indicator-failed');
  const popover = makeEl('div', 'downloads-indicator-popover');
  popover.hidden = true;
  const summaryEl = makeEl('span', 'downloads-popover-summary');
  const closeBtn = makeEl('button', 'downloads-popover-close');
  const listEl = makeEl('div', 'downloads-popover-list');
  const qwenModelList = makeEl('div', 'qwen-model-list');
  const transcriptionSection = makeEl('section', 'transcription-settings');
  const onboardingQwenProg = makeEl('div', 'onboarding-qwen-progress');
  const onboardingQwenTrack = makeEl('div', 'onboarding-qwen-progress-track');
  const onboardingQwenBar = makeEl('div', 'onboarding-qwen-progress-bar');
  const onboardingQwenText = makeEl('p', 'onboarding-qwen-progress-text');
  const onboardingQwenCancel = makeEl('button', 'onboarding-qwen-cancel-btn');
  container.appendChild(trigger);
  container.appendChild(popover);
  popover.appendChild(closeBtn);
  popover.appendChild(listEl);

  const byId = new Map([
    ['downloads-indicator', container],
    ['downloads-indicator-trigger', trigger],
    ['downloads-indicator-label', labelEl],
    ['downloads-indicator-bar', barEl],
    ['downloads-indicator-bar-fill', barFillEl],
    ['downloads-indicator-failed', failedEl],
    ['downloads-indicator-popover', popover],
    ['downloads-popover-summary', summaryEl],
    ['downloads-popover-close', closeBtn],
    ['downloads-popover-list', listEl],
    ['qwen-model-list', qwenModelList],
    ['transcription-settings', transcriptionSection],
    ['onboarding-qwen-progress', onboardingQwenProg],
    ['onboarding-qwen-progress-track', onboardingQwenTrack],
    ['onboarding-qwen-progress-bar', onboardingQwenBar],
    ['onboarding-qwen-progress-text', onboardingQwenText],
    ['onboarding-qwen-cancel-btn', onboardingQwenCancel],
  ]);

  const callOrder = [];
  const cancelCalls = [];
  let onboardingFullRenderCalls = 0;

  const context = {
    ...downloadsHelpers,
    ...transcriptionHelpers,
    applyDownloadsIndicatorAiAddonProgress: downloadsHelpers.applyAiAddonProgress,
    applyDownloadsIndicatorParakeetProgress: downloadsHelpers.applyParakeetSetupProgress,
    buildSetupCancellationOptions: (operationId) => ({ engine: 'parakeet', operationId }),
    parakeetSetupProgressListenerBound: false,
    downloadsIndicatorBound: false,
    downloadsIndicatorState: downloadsHelpers.createDownloadsIndicatorState(),
    downloadsIndicatorPopoverOpen: false,
    isWindowOpen: () => false,
    downloadsIndicatorCustomCancelHandlers: new Map(),
    setErrorDetailsAfter() {},
    parakeetEngineSettingsBusy: false,
    parakeetEngineOperation: null,
    parakeetSetupOperationId: null,
    parakeetSetupProgress: null,
    parakeetSetupCancelRequested: false,
    qwenEngineStatus: {
      engine: 'qwen3-asr',
      status: 'not-installed',
      supported: true,
      device: 'cpu',
      recommendedModelId: 'qwen3-asr-0.6b',
      models: [
        { id: 'qwen3-asr-0.6b', installed: false, ready: false, downloadBytes: 670_000_000, fit: { status: 'fits', hardBlocked: false } },
        { id: 'qwen3-asr-1.7b', installed: false, ready: false, downloadBytes: 1_600_000_000, fit: { status: 'fits', hardBlocked: false } },
      ],
    },
    qwenEngineSettingsBusy: false,
    qwenEngineOperation: null,
    qwenEngineOperationModelId: '',
    qwenSetupProgress: null,
    qwenSetupOperationId: null,
    qwenSetupCancelRequested: false,
    qwenSetupCancelSent: false,
    qwenSetupOwnedByRenderer: false,
    qwenEngineOperationError: '',
    qwenEngineOperationErrorModelId: '',
    onboardingWizardOpen: false,
    onboardingWizardSteps: [{ id: 'transcription' }],
    onboardingWizardStepIndex: 0,
    getOnboardingHardwareContext: () => ({}),
    getOnboardingQwenView: () => ({
      isBusy: true,
      canCancel: !context.qwenSetupCancelRequested,
      cancelButtonLabel: context.qwenSetupCancelRequested ? 'Cancelling…' : 'Cancel',
      progress: {
        visible: true,
        percent: context.qwenSetupProgress?.percent ?? null,
        indeterminate: context.qwenSetupProgress?.percent == null,
        text: context.qwenSetupProgress?.message || 'Downloading…',
      },
    }),
    renderOnboardingWizard() {
      onboardingFullRenderCalls += 1;
    },
    formatBytes: (b) => `${Math.round(Number(b) / (1024 * 1024))} MB`,
    isQwenActionBlocked: () => Boolean(context.qwenEngineSettingsBusy),
    renderTranscriptionEngineSettings() {},
    refreshTranscriptionEngineStatus: async () => {},
    refreshQwen3AsrEngineStatus: async () => {},
    activateTab(tab) {
      callOrder.push(`activateTab:${tab}`);
    },
    openSettingsAtAiAddons() {},
    openSettingsAtDiarizationAddon() {},
    setSettingsTranscriptionTab(tab) {
      callOrder.push(`setSettingsTranscriptionTab:${tab}`);
    },
    transcriptionEnginePreferences: { activeEngine: 'parakeet', transcriptionLanguage: 'auto' },
    getPreferredScrollBehavior: () => {
      callOrder.push('scrollIntoView');
      return 'auto';
    },
    addLog() {},
    registerCleanup() {},
    console,
    document: {
      activeElement: null,
      querySelector: () => null,
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeEl(tag),
      createDocumentFragment: () => ({ _isFragment: true, children: [], appendChild(c) { this.children.push(c); return c; } }),
      addEventListener() {},
      removeEventListener() {},
    },
    window: {
      electronAPI: {
        onTranscriptionEngineSetupProgress: () => () => {},
        getActiveDownloadsState: async () => ({
          items: [{
            id: 'qwen3-asr',
            source: 'qwen3-asr',
            engine: 'qwen3-asr',
            modelId: 'qwen3-asr-1.7b',
            operationId: 'qwen-reloaded-77',
            operation: 'install',
            phase: 'downloading',
            status: 'active',
            downloadedBytes: 400 * 1024 * 1024,
            totalBytes: 1600 * 1024 * 1024,
            percent: 25,
            cancellable: true,
            startedAt: 1000,
          }],
        }),
        cancelTranscriptionEngineSetup: async (opts) => {
          cancelCalls.push({ ...opts });
          return { ok: true };
        },
      },
    },
  };

  vm.createContext(context);
  vm.runInContext([
    extractBalanced('function getQwen3AsrSettingsView() {'),
    extractBalanced('function getQwenModelActionsSignature('),
    extractBalanced('function updateQwen3AsrModelProgressInPlace('),
    extractBalanced('function updateOnboardingQwenProgressInPlace() {'),
    extractBalanced('function renderQwen3AsrSettings() {'),
    extractBalanced('function updateQwenDownloadsIndicator('),
    extractBalanced('function handleQwen3AsrSetupProgress('),
    extractBalanced('async function sendQwen3AsrSetupCancellation() {'),
    extractBalanced('function handleParakeetSetupProgress('),
    extractBalanced('function ensureParakeetSetupProgressListener() {'),
    extractBalanced('function resolveDownloadsIndicatorModelLabel('),
    extractBalanced('function getUntrackedParakeetSetup('),
    extractBalanced('function setDownloadsIndicatorState('),
    extractBalanced('function upsertGlobalDownloadEntry('),
    extractBalanced('function removeGlobalDownloadEntry('),
    extractBalanced('function navigateToDownloadSettings('),
    extractBalanced('async function cancelDownloadFromIndicator('),
    extractBalanced('async function cancelQwen3AsrSetup() {'),
    extractBalanced('async function sendQwen3AsrSetupCancellation() {'),
    extractBalanced('function openDownloadsPopover() {'),
    extractBalanced('function closeDownloadsPopover('),
    extractBalanced('function createDownloadsItemNode('),
    extractBalanced('function updateDownloadsItemNode('),
    extractBalanced('function renderDownloadsIndicator() {'),
    extractBalanced('async function hydrateActiveDownloadsIndicator() {'),
    extractBalanced('function setupDownloadsIndicator() {'),
  ].join('\n'), context);

  // M5: Hydrate active Qwen3-ASR download across reload
  context.setupDownloadsIndicator();
  await new Promise(setImmediate);

  assert.equal(context.qwenSetupOperationId, 'qwen-reloaded-77');
  assert.equal(context.qwenEngineOperationModelId, 'qwen3-asr-1.7b');
  assert.equal(context.qwenEngineOperation, 'install');
  assert.equal(context.qwenEngineSettingsBusy, true);
  assert.equal(context.qwenSetupCancelRequested, false);
  assert.equal(listEl.children.length, 1);
  assert.equal(listEl.children[0].querySelector('.downloads-item-label').textContent, 'Qwen3-ASR 1.7B');

  // L2: Clicking "View in Settings" selects Qwen tab BEFORE scrolling
  const settingsBtn = listEl.children[0].querySelector('[data-download-action="settings"]');
  listEl.dispatch('click', { target: settingsBtn });
  assert.deepEqual(callOrder, [
    'activateTab:settings',
    'setSettingsTranscriptionTab:qwen3-asr',
    'scrollIntoView',
  ]);
  assert.equal(transcriptionSection.scrollCalls.length, 1);

  // M6: Initial structural render creates rows; subsequent downloading ticks update IN PLACE without replaceChildren
  context.renderQwen3AsrSettings();
  assert.equal(qwenModelList.replaceChildrenCount, 1);
  const initialRow = qwenModelList.children.find((row) => row.dataset.modelId === 'qwen3-asr-1.7b');
  assert.ok(initialRow);

  context.handleQwen3AsrSetupProgress({
    engine: 'qwen3-asr',
    modelId: 'qwen3-asr-1.7b',
    operationId: 'qwen-reloaded-77',
    phase: 'downloading',
    downloadedBytes: 800 * 1024 * 1024,
    totalBytes: 1600 * 1024 * 1024,
    percent: 50,
  });
  assert.equal(qwenModelList.replaceChildrenCount, 1, 'downloading tick must not call replaceChildren');
  assert.equal(qwenModelList.children.find((row) => row.dataset.modelId === 'qwen3-asr-1.7b'), initialRow);
  assert.equal(initialRow.querySelector('.progress-bar').style.width, '50%');
  assert.equal(initialRow.querySelector('.progress-bar-container').getAttribute('aria-valuenow'), '50');
  assert.match(initialRow.querySelector('.progress-text').textContent, /50%/);
  assert.equal(onboardingFullRenderCalls, 0, 'closed onboarding modal must not re-render on progress ticks');

  // M6: When onboarding is open on transcription step, progress updates in place without full renderOnboardingWizard()
  context.onboardingWizardOpen = true;
  onboardingQwenProg.hidden = false;
  onboardingQwenCancel.hidden = false;
  context.handleQwen3AsrSetupProgress({
    engine: 'qwen3-asr',
    modelId: 'qwen3-asr-1.7b',
    operationId: 'qwen-reloaded-77',
    phase: 'downloading',
    downloadedBytes: 1200 * 1024 * 1024,
    totalBytes: 1600 * 1024 * 1024,
    percent: 75,
    message: 'Downloading 75%',
  });
  assert.equal(onboardingFullRenderCalls, 0, 'open onboarding transcription step updates Qwen progress in place');
  assert.equal(onboardingQwenBar.style.width, '75%');
  assert.equal(onboardingQwenTrack.getAttribute('aria-valuenow'), '75');
  assert.equal(onboardingQwenText.textContent, 'Downloading 75%');

  // M6: Structural phase transition (downloading -> verifying) triggers structural re-render
  context.handleQwen3AsrSetupProgress({
    engine: 'qwen3-asr',
    modelId: 'qwen3-asr-1.7b',
    operationId: 'qwen-reloaded-77',
    phase: 'verifying',
  });
  assert.equal(qwenModelList.replaceChildrenCount, 2, 'phase transition must re-render structurally');

  // M5: Cancel from popover passes { engine: 'qwen3-asr', operationId }
  const cancelBtn = listEl.children[0].querySelector('.downloads-item-actions > button:last-child');
  listEl.dispatch('click', { target: cancelBtn });
  await new Promise(setImmediate);
  assert.deepEqual(cancelCalls, [{ engine: 'qwen3-asr', operationId: 'qwen-reloaded-77' }]);
});

test('a failed row says in plain words what happened, and keeps the text of main for Details', () => {
  const rowFor = (message) => {
    const state = applyAiAddonProgress(createDownloadsIndicatorState(), {
      feature: 'diarization',
      phase: 'error',
      status: 'error',
      message,
    });
    const { detailText, errorDetails } = buildDownloadsIndicatorView(state).items[0];
    return [detailText, errorDetails];
  };

  const noServer = 'Download failed: could not connect to the download server. Check your connection and try again.';
  assert.deepEqual(rowFor(noServer),
    ['Speaker Identification was not set up. The download server could not be reached. Check your internet connection, then try again.', noServer]);
  const unknown = 'Speaker Identification was not set up. Try again. If it still fails, restart AvaNevis.';
  assert.deepEqual(rowFor('TypeError: x is undefined'), [unknown, 'TypeError: x is undefined']);
  assert.deepEqual(rowFor(''), [unknown, ''], 'without a text there is nothing to open');
});

test('each TinyASR model has its own row, from its events and from the snapshot of main', () => {
  const event = (modelId, more) => ({ engine: 'tinyasr', modelId, operationId: `op-${modelId}`, operation: 'install', label: 'TinyASR Persian', phase: 'downloading-model', percent: 40, downloadedBytes: 40, totalBytes: 100, message: 'Downloading TinyASR Persian…', ...more });
  const { applyTinyAsrProgress } = downloadsHelpers;
  const rowOf = (state) => buildDownloadsIndicatorView(state).items[0];
  let state = applyTinyAsrProgress(null, event('tinyasr-fa'));
  assert.deepEqual([rowOf(state).id, rowOf(state).label, rowOf(state).percentLabel, rowOf(state).canCancel, rowOf(state).settingsTarget], ['tinyasr:tinyasr-fa', 'TinyASR Persian', '40%', true, 'transcription']);
  assert.equal(applyTinyAsrProgress(null, event('tinyasr-fa', { operation: 'validate' })).entries['tinyasr:tinyasr-fa'], undefined);

  const testing = applyTinyAsrProgress(state, event('tinyasr-fa', { phase: 'validating', percent: 96, downloadedBytes: 100, message: 'Testing TinyASR Persian…' }));
  assert.equal(rowOf(testing).detailText, 'Testing TinyASR Persian…');

  state = applyTinyAsrProgress(markDownloadCancelling(state, 'tinyasr:tinyasr-fa'), event('tinyasr-fa', { percent: 50 }));
  assert.equal(rowOf(state).isCancelling, true, 'a late event brought the cancelled download back');
  assert.deepEqual(applyTinyAsrProgress(state, event('tinyasr-fa', { phase: 'cancelled' })).entries, {});

  const failed = applyTinyAsrProgress(null, event('tinyasr-fa', { phase: 'error', operation: 'repair', code: 'TINYASR_ARTIFACT_INVALID', message: 'raw' }));
  assert.deepEqual([rowOf(failed).label, rowOf(failed).detailText, rowOf(failed).errorDetails],
    ['TinyASR Persian (Repair)', 'TinyASR was not repaired. The downloaded files did not pass a check, so they were not used. Try again.', 'raw']);
  assert.deepEqual(applyTinyAsrProgress(failed, event('tinyasr-fa', { phase: 'completed' })).entries, {});

  const snapshot = { items: [{ ...event('tinyasr-ar'), id: 'tinyasr:tinyasr-ar', source: 'tinyasr', status: 'active' }] };
  const restored = hydrateActiveDownloadsSnapshot(applyTinyAsrProgress(null, event('tinyasr-fa')), snapshot);
  assert.deepEqual(Object.keys(restored.entries), ['tinyasr:tinyasr-ar'], 'a download that main does not have any more stayed');
});
