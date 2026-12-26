'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readAppSource } = require('./renderer-source-helpers');
const { factsOf } = require('./download-facts-fixtures');

const { SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE } = require('../../src/ai-addon/speakrs-cli-integrity');
const {
  buildAiAddonGpuGuidance,
  formatBytesCompact,
  formatEtaDuration,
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
  isRetiredSummaryRuntimeRepairOffered,
  isAiAddonProgressPhase,
  isAiAddonSetupLockingControls,
  isAiAddonTerminalStatus,
  isSetupCancelError,
  isSpeakrsPackagedCliMissingMessage,
  resolveAiAddonSetupOutcome,
  resolveDiarizationSetupSource,
  resolveSelectedDiarizationEngine,
} = require('../../src/renderer/ai-addon-ui-helpers');
const { isTrustedExternalUrl } = require('../../src/main-process/url-and-legal-helpers');

test('AI add-on controls are disabled in the initial HTML until status is known', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'index.html'), 'utf8');
  const controlIds = [
    'ai-addon-cta',
    'generate-summary-btn',
    'regenerate-summary-btn',
    'home-setup-diarization-btn',
    'setup-diarization-btn',
    'validate-diarization-btn',
    'remove-diarization-btn',
    'summary-profile-select',
    'setup-summary-btn',
    'validate-summary-btn',
    'remove-summary-btn',
  ];
  for (const id of controlIds) {
    const openingTag = html.match(new RegExp(`<[^>]+id="${id}"[^>]*>`, 'i'))?.[0] || '';
    assert.match(openingTag, /\sdisabled(?:\s|>|=)/i, `${id} must start disabled`);
  }
});

test('isAiAddonTerminalStatus recognizes terminal statuses', () => {
  assert.equal(isAiAddonTerminalStatus('ready'), true);
  assert.equal(isAiAddonTerminalStatus('error'), true);
  assert.equal(isAiAddonTerminalStatus('notConfigured'), true);
  assert.equal(isAiAddonTerminalStatus('unsupported'), true);
  assert.equal(isAiAddonTerminalStatus('downloading'), false);
  assert.equal(isAiAddonTerminalStatus('validating'), false);
});

test('isAiAddonProgressPhase recognizes active progress phases', () => {
  assert.equal(isAiAddonProgressPhase({ phase: 'downloading' }), true);
  assert.equal(isAiAddonProgressPhase({ phase: 'downloading-runtime' }), true);
  assert.equal(isAiAddonProgressPhase({ phase: 'downloading-dependencies' }), true);
  assert.equal(isAiAddonProgressPhase({ phase: 'extracting' }), true);
  assert.equal(isAiAddonProgressPhase({ phase: 'extracting-runtime' }), true);
  assert.equal(isAiAddonProgressPhase({ phase: 'validating' }), true);
  assert.equal(isAiAddonProgressPhase({ phase: 'idle' }), false);
  assert.equal(isAiAddonProgressPhase(null), false);
});

test('isAiAddonSetupLockingControls ignores leftover progress after Ready', () => {
  assert.equal(isAiAddonSetupLockingControls({ featureStatus: 'downloading' }), true);
  assert.equal(isAiAddonSetupLockingControls({ featureStatus: 'validating' }), true);
  assert.equal(isAiAddonSetupLockingControls({
    featureStatus: 'ready',
    progressActive: true,
  }), false);
  assert.equal(isAiAddonSetupLockingControls({
    featureStatus: 'error',
    progressActive: true,
  }), false);
  assert.equal(isAiAddonSetupLockingControls({
    featureStatus: 'notConfigured',
    progressActive: true,
  }), true);
  assert.equal(isAiAddonSetupLockingControls({
    featureStatus: undefined,
    progressActive: true,
  }), true);
  assert.equal(isAiAddonSetupLockingControls({
    featureStatus: 'notConfigured',
    progressActive: true,
    progressTerminal: true,
  }), false);
  assert.equal(isAiAddonSetupLockingControls({
    featureStatus: 'downloading',
    progressActive: true,
    progressTerminal: true,
  }), true);
  assert.equal(isAiAddonSetupLockingControls({
    featureStatus: 'ready',
    progressActive: false,
  }), false);
});

test('resolveSelectedDiarizationEngine always resolves to Speakrs', () => {
  assert.equal(resolveSelectedDiarizationEngine(null), 'speakrs');
  assert.equal(resolveSelectedDiarizationEngine({}), 'speakrs');
  assert.equal(resolveSelectedDiarizationEngine({ engine: 'speakrs' }), 'speakrs');
});

test('Speakrs remove confirm copy never mentions tokens', () => {
  assert.match(getDiarizationRemoveConfirmMessage(), /Disable Speaker Identification and remove it/i);
  assert.doesNotMatch(getDiarizationRemoveConfirmMessage(), /token|hugging face/i);
});

test('packaged missing CLI copy tells the user to reinstall, not re-run setup', () => {
  assert.match(SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE, /components are missing/i);
  assert.match(SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE, /Reinstall AvaNevis/);
  assert.doesNotMatch(SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE, /re-run speaker setup|FileNotFoundError|traceback/i);
  assert.equal(isSpeakrsPackagedCliMissingMessage(SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE), true);
  assert.equal(isSpeakrsPackagedCliMissingMessage('Speakrs CLI is not available.'), false);
});

test('setup source resolves home vs settings button', () => {
  assert.equal(resolveDiarizationSetupSource('home-setup-diarization-btn'), 'home');
  assert.equal(resolveDiarizationSetupSource('setup-diarization-btn'), 'settings');
});

test('add-on button labels are Speakrs-only', () => {
  assert.equal(getDiarizationSetupButtonLabel(), 'Set up Speaker Identification');
  assert.equal(getSummarySetupButtonLabel(), 'Set up Summaries & Chat');
  assert.equal(getAiAddonValidateButtonLabel(), 'Check setup');
  assert.equal(getAiAddonRemoveButtonLabel(), 'Disable and remove…');
});

test('Settings and Home wire setup locking and Speakrs-only labels', () => {
  const appJs = readAppSource();
  assert.match(appJs, /getDiarizationSetupButtonLabel/);
  assert.match(appJs, /getSummarySetupButtonLabel/);
  assert.match(appJs, /getAiAddonValidateButtonLabel/);
  assert.match(appJs, /getAiAddonRemoveButtonLabel/);
  assert.match(appJs, /isAiAddonSetupLockingControls/);
  assert.match(appJs, /progressTerminal:/);
  assert.match(appJs, /setupActive:\s*diarizationSetupLocking/);
  assert.doesNotMatch(appJs, /setupActive:\s*aiAddonDownloadState\.diarization\.active/);
  assert.doesNotMatch(appJs, /diarization-token-input|diarization-speaker-count|diarization-engine-radio/);
});

test('Settings and Home show static Speakrs text without engine chooser or token fields', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'index.html'), 'utf8');
  const statics = [...html.matchAll(/<p[^>]*data-speakrs-static[^>]*>([\s\S]*?)<\/p>/gi)];
  assert.equal(statics.length, 2);
  for (const match of statics) {
    assert.match(match[1], /labels? speakers in new transcripts/i);
  }
  assert.doesNotMatch(html, /class="diarization-engine-static"/);
  assert.doesNotMatch(html, /No account needed/i);
  assert.doesNotMatch(html, /diarization-engine-radio|diarization-token-input|diarization-speaker-count/);
});

test('getDiarizationDownloadConsentMessage states Speakrs download, size, hardware, and untouched data', () => {
  const winConsent = getDiarizationDownloadConsentMessage({
    platform: 'win32',
    isStoreBuild: true,
    feature: { storage: { downloadFacts: factsOf(31855000) } },
  });
  assert.match(winConsent, /^Download Speaker Identification \(31\.9 MB \(31,855,000 bytes\)\)\?/);
  assert.doesNotMatch(winConsent, /token-free|No account or token/i);
  assert.match(winConsent, /Requires NVIDIA GPU and driver \(no CUDA Toolkit required\)\./);
  assert.match(winConsent, /speaker names remain untouched/i);

  const macFallback = getDiarizationDownloadConsentMessage({
    platform: 'darwin',
    feature: { availability: { acceleration: 'mps' } },
  });
  assert.match(macFallback, /\(download size unavailable\)/);
  assert.match(macFallback, /Apple Silicon \(CoreML\)/);

  const linuxFallback = getDiarizationDownloadConsentMessage({
    platform: 'linux',
  });
  assert.match(linuxFallback, /\(download size unavailable\)/);
  assert.match(linuxFallback, /NVIDIA GPU and driver \(no CUDA Toolkit required\)/);
  assert.doesNotMatch(linuxFallback, /CUDA 12/);
  assert.equal(getDiarizationHardwareRequirement({ platform: 'linux' }), 'NVIDIA GPU and driver (no CUDA Toolkit required)');
});

test('formatBytesCompact and formatEtaDuration format compact sizes and remaining times', () => {
  assert.equal(formatBytesCompact(0), '0 B');
  assert.equal(formatBytesCompact(512), '512 B');
  assert.equal(formatBytesCompact(4096), '4 KB');
  assert.equal(formatBytesCompact(3.2 * 1024 * 1024), '3.4 MB');
  assert.equal(formatBytesCompact(142 * 1024 * 1024), '149 MB');
  assert.equal(formatBytesCompact(1.2 * 1024 * 1024 * 1024), '1.29 GB');

  assert.equal(formatEtaDuration(null), '');
  assert.equal(formatEtaDuration(-5), '');
  assert.equal(formatEtaDuration(0.4), '< 1s left');
  assert.equal(formatEtaDuration(27), '27s left');
  assert.equal(formatEtaDuration(60), '1m left');
  assert.equal(formatEtaDuration(73), '1m 13s left');
  assert.equal(formatEtaDuration(3665), '1h 1m left');
});

test('formatTransferStats covers known total, unknown total, and missing speed/ETA', () => {
  const MB = 1024 * 1024;
  const GB = 1024 * MB;

  assert.equal(
    formatTransferStats({
      downloadedBytes: 142 * MB,
      totalBytes: 480 * MB,
      speedBytesPerSec: 12.4 * MB,
      etaSeconds: 27,
    }),
    '149 MB / 503 MB · 13.0 MB/s · 27s left',
  );
  assert.equal(
    formatTransferStats({
      downloadedBytes: 1.2 * GB,
      totalBytes: 2.55 * GB,
      speedBytesPerSec: 18.5 * MB,
      etaSeconds: 73,
    }),
    '1.29 GB / 2.74 GB · 19.4 MB/s · 1m 13s left',
  );
  assert.equal(
    formatTransferStats({
      downloadedBytes: 142 * MB,
      totalBytes: 480 * MB,
    }),
    '149 MB / 503 MB',
  );
  assert.equal(
    formatTransferStats({
      downloadedBytes: 142 * MB,
      speedBytesPerSec: 12.4 * MB,
    }),
    '149 MB · 13.0 MB/s',
  );
  assert.equal(
    formatTransferStats({
      downloadedBytes: 142 * MB,
    }),
    '149 MB',
  );
  assert.equal(formatTransferStats({}), '');
});

test('buildAiAddonGpuGuidance and getAiAddonPrerequisitePrompt expose exact missing prerequisites with allowlisted links', () => {
  const winSpeakrs = getAiAddonPrerequisitePrompt({
    featureType: 'diarization',
    platform: 'win32',
    gpuInfo: { hasGPU: false },
  });
  assert.ok(winSpeakrs);
  assert.match(winSpeakrs.message, /no CUDA Toolkit or cuDNN/i);
  assert.ok(winSpeakrs.links.length > 0);

  // Linux Summaries & Chat and Speaker ID use the NVIDIA driver directly
  // (H-6, H-7): a detected GPU needs no CUDA runtime install.
  for (const featureType of ['summary', 'diarization']) {
    assert.equal(buildAiAddonGpuGuidance({
      featureType,
      platform: 'linux',
      gpuInfo: { hasGPU: true },
      cudaInfo: { installed: false },
    }).missingComponent, null);
  }
  const linuxSummary = buildAiAddonGpuGuidance({
    featureType: 'summary',
    platform: 'linux',
    gpuInfo: { hasGPU: false },
    cudaInfo: { installed: false },
  });
  assert.equal(linuxSummary.missingComponent, 'NVIDIA GPU and driver');
  assert.ok(linuxSummary.links.length >= 1);
  assert.doesNotMatch(JSON.stringify(linuxSummary), /CUDA 12/);

  const macReady = getAiAddonPrerequisitePrompt({
    featureType: 'summary',
    platform: 'darwin',
    arch: 'arm64',
  });
  assert.equal(macReady, null);

  for (const link of [...winSpeakrs.links, ...linuxSummary.links]) {
    assert.equal(isTrustedExternalUrl(link.url), true, `Untrusted URL: ${link.url}`);
  }
});

test('IPC failures read as plain messages and a lost cancel code is still a cancellation', () => {
  const wrapped = new Error("Error invoking remote method 'setup-summary-model': Error: Summaries & Chat setup was cancelled.");
  assert.equal(getIpcErrorMessage(wrapped, 'x'), 'Summaries & Chat setup was cancelled.');
  assert.equal(isSetupCancelError(wrapped), true);
  assert.equal(isSetupCancelError(Object.assign(new Error('x'), { code: 'AI_ADDON_SETUP_CANCELLED' })), true);
  assert.equal(isSetupCancelError(new Error("Error invoking remote method 'setup-summary-model': Error: Disk full.")), false);
  assert.equal(getIpcErrorMessage(null, 'Setup failed.'), 'Setup failed.');
});

test('resolveAiAddonSetupOutcome reads success from the status of the model that was set up', () => {
  const library = (model) => ({
    features: { summary: { modelId: 'other', status: 'ready', setupComplete: true } },
    summaryLibrary: { models: [{ modelId: 'other', status: 'ready', setupComplete: true }, { modelId: 'a', ...model }] },
  });
  const check = (result, modelId = 'a') => resolveAiAddonSetupOutcome(result, { feature: 'summary', modelId });

  assert.equal(check(library({ status: 'ready', setupComplete: true })).ok, true);
  // Another model being ready says nothing about this one.
  const failed = check({ ...library({ status: 'error', error: 'Checksum mismatch.' }) });
  assert.deepEqual([failed.ok, failed.cancelled, failed.message], [false, false, 'Checksum mismatch.']);
  assert.equal(check(library({ status: 'ready', setupComplete: true, runtimeOutdated: true })).ok, false);
  assert.equal(check(library({ status: 'ready', setupComplete: true, legacyCudaMajor: 12 })).ok, false);
  assert.equal(check({ features: library({}).features }).ok, false);
  assert.equal(check(undefined).ok, false);
  // A failed Repair keeps the old install ready, so what the run reported wins.
  const repair = check({ ...library({ status: 'ready', setupComplete: true }), setupOutcome: { state: 'error', message: 'Runtime check failed.' } });
  assert.deepEqual([repair.ok, repair.message], [false, 'Runtime check failed.']);
  assert.equal(check({ ...library({}), setupOutcome: { state: 'cancelled', message: '' } }).cancelled, true);

  const speaker = (status) => resolveAiAddonSetupOutcome({ features: { diarization: status } }, { feature: 'diarization' });
  assert.equal(speaker({ status: 'ready', setupComplete: true }).ok, true);
  assert.equal(speaker({ status: 'error', setupComplete: false, error: 'No GPU.' }).message, 'No GPU.');
});

test('a retired model card says "No longer recommended" and names its replacement as text only', () => {
  assert.equal(getRetiredSummaryModelNotice({ modelId: 'gemma-4-12b', modelName: 'Gemma 4 12B' }), null);
  assert.deepEqual(
    getRetiredSummaryModelNotice({ modelId: 'gemma-4-e4b', retired: true, replacedByModelId: 'qwen3.5-9b-q4-k-m', replacedByModelName: 'Qwen3.5 9B' }),
    { badge: 'No longer recommended', replacement: 'Suggested replacement: Qwen3.5 9B' },
  );
  // The line comes from the replacement entry, never from description text.
  assert.deepEqual(
    getRetiredSummaryModelNotice({ retired: true, replacedByModelId: 'bonsai-2-9b-q2-0', description: 'Replaced by something else.' }),
    { badge: 'No longer recommended', replacement: 'Suggested replacement: bonsai-2-9b-q2-0' },
  );
  assert.deepEqual(getRetiredSummaryModelNotice({ retired: true }), { badge: 'No longer recommended', replacement: null });
});

test('runtime-only Repair is offered for a retired model only when its weights are valid and its runtime needs it', () => {
  const base = { retired: true, installed: true, modelWeightsValid: true, status: 'error', setupComplete: false };
  // Invalid runtime (for example an old private runtime folder).
  assert.equal(isRetiredSummaryRuntimeRepairOffered(base), true);
  // Outdated but valid runtime: it keeps running and Repair is offered.
  assert.equal(isRetiredSummaryRuntimeRepairOffered({ ...base, status: 'ready', setupComplete: true, runtimeOutdated: true }), true);
  // Healthy install: nothing to repair.
  assert.equal(isRetiredSummaryRuntimeRepairOffered({ ...base, status: 'ready', setupComplete: true }), false);
  // Weights invalid or unknown: Repair would have to download them, which a retired model never does.
  assert.equal(isRetiredSummaryRuntimeRepairOffered({ ...base, modelWeightsValid: false }), false);
  assert.equal(isRetiredSummaryRuntimeRepairOffered({ ...base, modelWeightsValid: undefined }), false);
  // Repair not reachable, not installed, being removed, Store build, or not retired.
  assert.equal(isRetiredSummaryRuntimeRepairOffered({ ...base, runtimeOutdated: true, repairAvailable: false }), false);
  assert.equal(isRetiredSummaryRuntimeRepairOffered({ ...base, installed: false }), false);
  assert.equal(isRetiredSummaryRuntimeRepairOffered({ ...base, removalPending: true }), false);
  assert.equal(isRetiredSummaryRuntimeRepairOffered(base, true), false);
  assert.equal(isRetiredSummaryRuntimeRepairOffered({ ...base, retired: false }), false);
  assert.equal(isRetiredSummaryRuntimeRepairOffered(null), false);
});
