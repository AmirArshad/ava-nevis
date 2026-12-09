'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
  buildAiAddonGpuGuidance,
  formatBytesCompact,
  formatEtaDuration,
  formatTransferStats,
  formatWhisperDownloadProgress,
  getAiAddonPrerequisitePrompt,
  getAiAddonRemoveButtonLabel,
  getAiAddonValidateButtonLabel,
  getDiarizationDownloadConsentMessage,
  getDiarizationHardwareRequirement,
  getDiarizationRemoveConfirmMessage,
  getDiarizationSetupButtonLabel,
  getSummarySetupButtonLabel,
  isAiAddonProgressPhase,
  isAiAddonSetupLockingControls,
  isAiAddonTerminalStatus,
  isSpeakrsPackagedCliMissingMessage,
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
  assert.match(getDiarizationRemoveConfirmMessage(), /Disable and remove Speakrs/i);
  assert.doesNotMatch(getDiarizationRemoveConfirmMessage(), /token|hugging face/i);
});

test('packaged missing CLI copy tells the user to reinstall, not re-run setup', () => {
  assert.match(SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE, /incomplete/i);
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
  assert.equal(getDiarizationSetupButtonLabel(), 'Enable speaker identification');
  assert.equal(getSummarySetupButtonLabel(), 'Enable summaries');
  assert.equal(getAiAddonValidateButtonLabel(), 'Check setup');
  assert.equal(getAiAddonRemoveButtonLabel(), 'Disable and remove…');
});

test('Settings and Home wire setup locking and Speakrs-only labels', () => {
  const appJs = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'renderer', 'app.js'), 'utf8');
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
  const statics = [...html.matchAll(/data-speakrs-static[^>]*>/gi)];
  assert.ok(statics.length >= 2);
  assert.match(html, /Engine:.*Speakrs/);
  assert.doesNotMatch(html, /diarization-engine-radio|diarization-token-input|diarization-speaker-count/);
});

test('getDiarizationDownloadConsentMessage states token-free pack, size, hardware, and untouched data', () => {
  const winConsent = getDiarizationDownloadConsentMessage({
    platform: 'win32',
    isStoreBuild: true,
    feature: { storage: { estimatedDownloadBytes: 31 * 1024 * 1024 } },
  });
  assert.match(winConsent, /token-free Speakrs/i);
  assert.match(winConsent, /31 MB/);
  assert.match(winConsent, /NVIDIA GPU and driver \(no CUDA Toolkit required\)/);
  assert.match(winConsent, /speaker names remain untouched/i);

  const macFallback = getDiarizationDownloadConsentMessage({
    platform: 'darwin',
    feature: { availability: { acceleration: 'mps' } },
  });
  assert.match(macFallback, /about 260 MB/);
  assert.match(macFallback, /Apple Silicon \(CoreML\)/);

  const linuxFallback = getDiarizationDownloadConsentMessage({
    platform: 'linux',
  });
  assert.match(linuxFallback, /about 31 MB/);
  assert.match(linuxFallback, /NVIDIA GPU and managed CUDA 12/);
  assert.equal(getDiarizationHardwareRequirement({ platform: 'linux' }), 'NVIDIA GPU and managed CUDA 12');
});

test('formatBytesCompact and formatEtaDuration format compact sizes and remaining times', () => {
  assert.equal(formatBytesCompact(0), '0 B');
  assert.equal(formatBytesCompact(512), '512 B');
  assert.equal(formatBytesCompact(4096), '4 KB');
  assert.equal(formatBytesCompact(3.2 * 1024 * 1024), '3.2 MB');
  assert.equal(formatBytesCompact(142 * 1024 * 1024), '142 MB');
  assert.equal(formatBytesCompact(1.2 * 1024 * 1024 * 1024), '1.20 GB');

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
    '142 MB / 480 MB · 12.4 MB/s · 27s left',
  );
  assert.equal(
    formatTransferStats({
      downloadedBytes: 1.2 * GB,
      totalBytes: 2.55 * GB,
      speedBytesPerSec: 18.5 * MB,
      etaSeconds: 73,
    }),
    '1.20 GB / 2.55 GB · 18.5 MB/s · 1m 13s left',
  );
  assert.equal(
    formatTransferStats({
      downloadedBytes: 142 * MB,
      totalBytes: 480 * MB,
    }),
    '142 MB / 480 MB',
  );
  assert.equal(
    formatTransferStats({
      downloadedBytes: 142 * MB,
      speedBytesPerSec: 12.4 * MB,
    }),
    '142 MB · 12.4 MB/s',
  );
  assert.equal(
    formatTransferStats({
      downloadedBytes: 142 * MB,
    }),
    '142 MB',
  );
  assert.equal(formatTransferStats({}), '');
});

test('formatWhisperDownloadProgress supports structured byte/speed/ETA payloads and plain strings', () => {
  const MB = 1024 * 1024;
  const structured = formatWhisperDownloadProgress({
    message: 'Downloading Whisper model...',
    percent: 30,
    downloadedBytes: 142 * MB,
    totalBytes: 480 * MB,
    speedBytesPerSec: 12.4 * MB,
    etaSeconds: 27,
  });
  assert.equal(structured.isStructured, true);
  assert.equal(structured.percent, 30);
  assert.equal(structured.text, 'Downloading Whisper model · 142 MB / 480 MB · 12.4 MB/s · 27s left');

  const stringEvent = formatWhisperDownloadProgress('Downloading model.bin...');
  assert.equal(stringEvent.isStructured, false);
  assert.equal(stringEvent.percent, null);
  assert.match(stringEvent.text, /Downloading model files/);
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

  const linuxSummary = buildAiAddonGpuGuidance({
    featureType: 'summary',
    platform: 'linux',
    gpuInfo: { hasGPU: true },
    cudaInfo: { installed: false },
  });
  assert.match(linuxSummary.missingComponent, /CUDA runtime/i);
  assert.ok(linuxSummary.links.length >= 2);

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
