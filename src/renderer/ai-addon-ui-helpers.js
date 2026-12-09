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
    buildAiAddonGpuGuidance,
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

  function formatBytesCompact(bytes) {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value <= 0) {
      return '0 B';
    }
    const kb = 1024;
    const mb = kb * 1024;
    const gb = mb * 1024;
    const tb = gb * 1024;
    if (value < kb) {
      return `${Math.round(value)} B`;
    }
    if (value < mb) {
      return `${Math.round(value / kb)} KB`;
    }
    if (value < gb) {
      const mbs = value / mb;
      return mbs < 10 ? `${mbs.toFixed(1)} MB` : `${Math.round(mbs)} MB`;
    }
    if (value < tb) {
      return `${(value / gb).toFixed(2)} GB`;
    }
    return `${(value / tb).toFixed(2)} TB`;
  }

  function formatTransferSpeed(speedBytesPerSec) {
    const speed = Number(speedBytesPerSec);
    if (!Number.isFinite(speed) || speed <= 0) {
      return '';
    }
    const kb = 1024;
    const mb = kb * 1024;
    const gb = mb * 1024;
    if (speed < kb) {
      return `${Math.round(speed)} B/s`;
    }
    if (speed < mb) {
      return `${Math.round(speed / kb)} KB/s`;
    }
    if (speed < gb) {
      return `${(speed / mb).toFixed(1)} MB/s`;
    }
    return `${(speed / gb).toFixed(2)} GB/s`;
  }

  function formatEtaDuration(etaSeconds) {
    if (etaSeconds == null || etaSeconds === '') {
      return '';
    }
    const value = Number(etaSeconds);
    if (!Number.isFinite(value) || value < 0) {
      return '';
    }
    if (value < 1) {
      return '< 1s left';
    }
    const total = Math.round(value);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;
    if (hours > 0) {
      return minutes > 0 ? `${hours}h ${minutes}m left` : `${hours}h left`;
    }
    if (minutes > 0) {
      return seconds > 0 ? `${minutes}m ${seconds}s left` : `${minutes}m left`;
    }
    return `${seconds}s left`;
  }

  function formatTransferStats({ downloadedBytes, totalBytes, speedBytesPerSec, etaSeconds } = {}) {
    const downloaded = Number(downloadedBytes);
    const total = Number(totalBytes);
    const hasDownloaded = downloadedBytes != null && downloadedBytes !== '' && Number.isFinite(downloaded) && downloaded >= 0;
    const hasTotal = totalBytes != null && totalBytes !== '' && Number.isFinite(total) && total > 0;
    if (!hasDownloaded && !hasTotal) {
      return '';
    }

    const parts = [];
    if (hasTotal) {
      parts.push(`${formatBytesCompact(hasDownloaded ? downloaded : 0)} / ${formatBytesCompact(total)}`);
    } else {
      parts.push(formatBytesCompact(downloaded));
    }

    const speedLabel = formatTransferSpeed(speedBytesPerSec);
    if (speedLabel) {
      parts.push(speedLabel);
    }

    if (hasTotal) {
      const etaLabel = formatEtaDuration(etaSeconds);
      if (etaLabel) {
        parts.push(etaLabel);
      }
    }

    return parts.join(' · ');
  }

  function formatWhisperDownloadProgress(data) {
    if (data && typeof data === 'object') {
      const logLine = typeof data.message === 'string' ? data.message : '';
      const percent = Number.isFinite(Number(data.percent))
        ? Math.max(0, Math.min(100, Number(data.percent)))
        : null;
      const stats = formatTransferStats(data);
      let text = '';
      if (stats) {
        const prefix = logLine ? logLine.replace(/[.\u2026]+$/, '') : 'Downloading Whisper model';
        text = `${prefix} · ${stats}`;
      } else if (logLine) {
        text = logLine;
      } else if (percent !== null) {
        text = `Downloading Whisper model · ${Math.round(percent)}%`;
      }
      return {
        isStructured: true,
        text,
        percent,
        logLine,
      };
    }

    const raw = String(data || '');
    let text = '';
    if (raw.includes('Loading')) {
      text = 'Loading model configuration…';
    } else if (raw.includes('Downloading')) {
      text = 'Downloading model files (this may take a few minutes)…';
    } else if (raw.includes('Model loaded') || raw.includes('successfully')) {
      text = 'Model ready.';
    }
    return {
      isStructured: false,
      text,
      percent: null,
      logLine: raw,
    };
  }

  function resolveDiarizationSetupSource(buttonId) {
    return buttonId === 'home-setup-diarization-btn' ? 'home' : 'settings';
  }

  function getAiAddonPrerequisitePrompt({
    featureType = 'diarization',
    feature = null,
    platform = '',
    arch = '',
    isStoreBuild = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
  } = {}) {
    if (typeof buildAiAddonGpuGuidance !== 'function') {
      return null;
    }
    const guidance = buildAiAddonGpuGuidance({
      featureType,
      feature,
      platform,
      arch,
      isStoreBuild,
      gpuInfo,
      cudaInfo,
      systemCuda,
    });
    if (!guidance || !guidance.missingComponent) {
      return null;
    }
    return guidance;
  }

  return {
    SPEAKRS_PACKAGED_CLI_MISSING_MESSAGE,
    buildAiAddonGpuGuidance,
    formatBytesCompact,
    formatEtaDuration,
    formatTransferSpeed,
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
  };
}));
