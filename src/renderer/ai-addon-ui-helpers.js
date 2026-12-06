(function initAiAddonUiHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./history-detail-helpers'),
    );
    return;
  }

  root.aiAddonUiHelpers = factory(
    root.historyDetailHelpers,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildAiAddonUiHelpers(historyDetailHelpers) {
  const {
    getDiarizationHardwareRequirement,
    getDiarizationDownloadSizeLabel,
  } = historyDetailHelpers;
  function isAiAddonTerminalStatus(status) {
    return status === 'ready'
      || status === 'error'
      || status === 'notConfigured'
      || status === 'unsupported';
  }

  const SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE = 'This AvaNevis install is incomplete. Reinstall AvaNevis.';

  function isAiAddonProgressPhase(progress) {
    const phase = progress && progress.phase;
    return phase === 'downloading'
      || phase === 'downloading-runtime'
      || phase === 'downloading-dependencies'
      || phase === 'extracting'
      || phase === 'extracting-runtime'
      || phase === 'validating';
  }

  function isAiAddonSetupLockingControls({ featureStatus, progressActive = false, progressTerminal = false } = {}) {
    if (featureStatus === 'downloading' || featureStatus === 'validating') {
      return true;
    }
    if (!progressActive || progressTerminal) {
      return false;
    }
    return featureStatus !== 'ready' && featureStatus !== 'error';
  }

  function resolveSelectedDiarizationEngine() {
    return 'speakrs';
  }

  function getDiarizationSetupButtonLabel() {
    return 'Enable speaker identification';
  }

  function getSummarySetupButtonLabel() {
    return 'Enable summaries';
  }

  function getAiAddonValidateButtonLabel() {
    return 'Check setup';
  }

  function getAiAddonRemoveButtonLabel() {
    return 'Disable and remove…';
  }

  function getDiarizationRemoveConfirmMessage() {
    return 'Disable and remove Speakrs speaker identification from this device?';
  }

  function isSpeakrsPackagedCliMissingMessage(value) {
    const text = String(value || '');
    return /incomplete/i.test(text) && /Reinstall AvaNevis/.test(text);
  }

  function getDiarizationDownloadConsentMessage({ feature, platform, isStoreBuild = false } = {}) {
    const acceleration = feature && feature.availability && feature.availability.acceleration;
    const sizeLabel = getDiarizationDownloadSizeLabel(feature, { platform, fallbackDefault: true });
    const requirement = getDiarizationHardwareRequirement({ platform, acceleration, isStoreBuild });
    return `Download the token-free Speakrs speaker identification model pack (${sizeLabel})?\n\nNo account or token is required. Requires ${requirement}.\n\nExisting recordings, transcripts, and speaker names remain untouched.`;
  }

  function resolveDiarizationSetupSource(buttonId) {
    return buttonId === 'home-setup-diarization-btn' ? 'home' : 'settings';
  }

  return {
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
  };
}));
