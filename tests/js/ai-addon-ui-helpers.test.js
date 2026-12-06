'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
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
