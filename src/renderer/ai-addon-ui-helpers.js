(function initAiAddonUiHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./history-detail-helpers'),
      () => require('./download-facts-helpers'),
      () => require('./formatters'),
    );
    return;
  }

  root.aiAddonUiHelpers = factory(
    root.historyDetailHelpers,
    () => root.downloadFactsHelpers,
    () => root.formatters,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildAiAddonUiHelpers(historyDetailHelpers, getDownloadFactsHelpers, getFormatters) {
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

  /**
   * The one state above the add-on cards: the worst of the add-ons that are set up. One that was never
   * set up or cannot run here does not count, and a state that is not known does not read as Ready.
   */
  function resolveAiAddonsHeaderStatus(statuses) {
    const setUp = statuses.filter((status) => status !== 'notConfigured' && status !== 'unsupported');
    if (setUp.length === 0) return 'notConfigured';
    return ['downloading', 'error', 'needsRepair'].find((status) => setUp.includes(status))
      || setUp.find((status) => status !== 'ready')
      || 'ready';
  }

  function getDiarizationSetupButtonLabel() {
    return 'Set up Speaker Identification';
  }

  function getSummarySetupButtonLabel() {
    return 'Set up Summaries & Chat';
  }

  function getAiAddonValidateButtonLabel() {
    return 'Check setup';
  }

  function getAiAddonRemoveButtonLabel() {
    return 'Disable and remove…';
  }

  function getDiarizationRemoveConfirmMessage() {
    return 'Disable Speaker Identification and remove it from this computer?';
  }

  function isSpeakrsPackagedCliMissingMessage(value) {
    return /^Speaker Identification components are missing\./.test(String(value || ''));
  }

  function getDiarizationDownloadConsentMessage({ feature, platform, isStoreBuild = false } = {}) {
    const acceleration = feature && feature.availability && feature.availability.acceleration;
    const sizeLabel = getDiarizationDownloadSizeLabel(feature, { platform, fallbackDefault: true });
    const requirement = getDiarizationHardwareRequirement({ platform, acceleration, isStoreBuild });
    const { sources } = getDownloadFactsHelpers().describeDownloadFacts(feature?.storage?.downloadFacts);
    const origin = sources.length ? `Source and license:\n${sources.join('\n')}\n\n` : '';
    return `Download Speaker Identification (${sizeLabel})?\n\n${origin}Requires ${requirement}.\n\nExisting recordings, transcripts, and speaker names remain untouched.`;
  }

  function formatTransferSpeed(speedBytesPerSec) {
    const speed = Number(speedBytesPerSec);
    if (!Number.isFinite(speed) || speed <= 0) {
      return '';
    }
    const kb = 1000;
    const mb = kb * 1000;
    const gb = mb * 1000;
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
      parts.push(`${getFormatters().formatCompactBytesForProgress(hasDownloaded ? downloaded : 0)} / ${getFormatters().formatCompactBytesForProgress(total)}`);
    } else {
      parts.push(getFormatters().formatCompactBytesForProgress(downloaded));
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

  // Rejections from ipcRenderer.invoke keep only a message, wrapped in Electron's own prefix.
  function getIpcErrorMessage(error, fallback = '') {
    const raw = error && typeof error === 'object' ? (error.message || error.error) : error;
    const text = String(raw || '')
      .replace(/^Error invoking remote method '[^']*':\s*/, '')
      .replace(/^(?:[A-Za-z]*Error:\s*)+/, '')
      .trim();
    return text || fallback;
  }

  // Error codes do not survive ipcRenderer.invoke either, so the message main writes for a
  // cancellation is the fallback. It is matched as a whole phrase, not as any mention of the word.
  function isSetupCancelError(error) {
    if (!error || typeof error !== 'object') return false;
    if (error.canceled === true || error.cancelled === true || error.name === 'AbortError') return true;
    const code = String(error.code || '');
    if (code) return code === 'AI_ADDON_SETUP_CANCELLED' || code === 'PARAKEET_SETUP_CANCELLED';
    return /\b(?:was|were|been) cancell?ed\b/i.test(getIpcErrorMessage(error));
  }

  /**
   * Whether a resolved setup really left the add-on usable. Setup mostly resolves with the add-on
   * status, even after a failure or a cancellation, so a resolved call alone says nothing.
   */
  function resolveAiAddonSetupOutcome(result, { feature, modelId = null } = {}) {
    const fallback = feature === 'summary' ? 'Summaries & Chat setup failed.' : 'Speaker Identification setup failed.';
    const failed = (message, extra = {}) => ({ ok: false, cancelled: false, message: getIpcErrorMessage(message, fallback), ...extra });
    if (!result || typeof result !== 'object') {
      return failed('');
    }
    if (result.ok === false) {
      return failed(result, { cancelled: isSetupCancelError(result), ...(result.code ? { code: result.code } : {}) });
    }
    const reported = result.setupOutcome || null;
    const featureStatus = (result.features && result.features[feature]) || null;
    const libraryModels = feature === 'summary' && result.summaryLibrary && Array.isArray(result.summaryLibrary.models)
      ? result.summaryLibrary.models
      : null;
    const describesOtherModel = Boolean(
      feature === 'summary' && modelId && featureStatus && featureStatus.modelId && featureStatus.modelId !== modelId,
    );
    const target = modelId && libraryModels
      ? (libraryModels.find((item) => item && item.modelId === modelId) || null)
      : (describesOtherModel ? null : featureStatus);
    if (reported && reported.state === 'cancelled') {
      return { ok: false, cancelled: true, message: getIpcErrorMessage(reported.message, 'Setup was cancelled.') };
    }
    const message = (reported && reported.state === 'error' && reported.message) || (target && target.error) || '';
    if (reported && reported.state === 'error') {
      return failed(message);
    }
    const ready = Boolean(target && target.status === 'ready' && target.setupComplete !== false);
    // A failed Repair leaves the old CUDA 12 install ready, so the runtime has to be current as well.
    const outdated = Boolean(target && (target.runtimeOutdated === true || Number(target.legacyCudaMajor) === 12));
    return ready && !outdated ? { ok: true, cancelled: false, message: '' } : failed(message);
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

  /**
   * What a card says about a model, in Settings and in the set-up. A note about a language counts only with
   * its source and when the person chose that language; it then is the reason, and the description moves
   * into Details with what stands behind the note.
   */
  function describeSummaryModelCard(model, recordingLanguages) {
    const chosen = new Set(recordingLanguages || []);
    const notes = (model?.languageNotes || []).filter((note) => note?.text && note.source && chosen.has(note.language));
    const description = model?.description || '';
    return {
      reason: notes.map((note) => note.text).join(' ') || description,
      description: notes.length ? description : '',
      noteDetails: notes.map((note) => note.details).filter(Boolean),
    };
  }

  // A retired model stays with people who have it. Its card names the
  // replacement as text only: whether that model fits is the card's own check.
  function getRetiredSummaryModelNotice(model) {
    if (!model || model.retired !== true) {
      return null;
    }
    const replacement = String(model.replacedByModelName || model.replacedByModelId || '').trim();
    return {
      badge: 'No longer recommended',
      replacement: replacement ? `Suggested replacement: ${replacement}` : null,
    };
  }

  // Repair for a retired model only reinstalls its runtime: it never downloads
  // weights, so it needs valid weights and an invalid or outdated runtime.
  function isRetiredSummaryRuntimeRepairOffered(model, isStoreBuild = false) {
    if (!model || model.retired !== true || isStoreBuild) {
      return false;
    }
    if (model.installed !== true || model.removalPending === true || model.modelWeightsValid !== true) {
      return false;
    }
    if (model.repairAvailable === false) {
      return false;
    }
    return model.runtimeOutdated === true || model.setupComplete !== true;
  }

  return {
    buildAiAddonGpuGuidance,
    describeSummaryModelCard,
    formatEtaDuration,
    formatTransferSpeed,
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
    isAiAddonProgressPhase,
    isAiAddonSetupLockingControls,
    isAiAddonTerminalStatus,
    isRetiredSummaryRuntimeRepairOffered,
    isSetupCancelError,
    isSpeakrsPackagedCliMissingMessage,
    resolveAiAddonSetupOutcome,
    resolveAiAddonsHeaderStatus,
  };
}));
