(function initHistoryDetailHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./speaker-label-helpers'),
      require('./formatters'),
      () => require('./gpu-status-helpers'),
    );
    return;
  }

  root.historyDetailHelpers = factory(
    root.speakerLabelHelpers,
    () => root.formatters,
    () => root.gpuStatusHelpers,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistoryDetailHelpers({ isCanonicalSpeakerKey, normalizeSpeakerName }, formattersOrGetter, gpuStatusHelpersOrGetter) {
  const HISTORY_DETAIL_TABS = new Set(['transcript', 'summary']);
  const SUMMARY_SETUP_PROMPTS_DISMISSED_STORAGE_KEY = 'avanevis-summary-setup-prompts-dismissed';
  const TRANSCRIPT_TIMESTAMP_LINE_RE = /^(?:\*\*)?\[(\d{1,2}:\d{2}(?::\d{2})?)\s+-\s+(\d{1,2}:\d{2}(?::\d{2})?)\](?:\*\*)?\s*(.*)$/;
  const SPEAKER_PREFIX_RE = /^(Speaker\s+\d+|SPEAKER_\d{2}|Unknown):\s*(.*)$/i;
  const UNTIMED_SPEAKER_RE = /^\*\*([^*\n:]{1,64}):\*\*\s*(.*)$/;

  function normalizeHistoryDetailTab(tab) {
    const normalized = String(tab || '').trim();
    return HISTORY_DETAIL_TABS.has(normalized) ? normalized : 'transcript';
  }

  function cleanMarkdownText(value) {
    return String(value || '')
      .trim()
      .replace(/\[([^\]]+)]\([^)]+\)/g, '$1')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/_([^_]+)_/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizeSpeakerLabel(label) {
    const cleaned = label.trim().replace(/\s+/g, ' ');
    const speakerMatch = /^speaker\s+(\d+)$/i.exec(cleaned);
    if (speakerMatch) {
      return `Speaker ${speakerMatch[1]}`;
    }
    if (/^speaker_\d{2}$/i.test(cleaned)) return cleaned.toUpperCase();
    return /^unknown$/i.test(cleaned) ? 'Unknown' : cleaned;
  }

  function splitSpeakerPrefix(value) {
    const raw = String(value || '').trim();
    const boldMatch = /^\*\*([^*\n:]{1,64}):\*\*\s*(.*)$/.exec(raw);
    if (boldMatch) {
      return { speaker: normalizeSpeakerLabel(boldMatch[1]), text: cleanMarkdownText(boldMatch[2]) };
    }
    const cleaned = cleanMarkdownText(raw);
    const match = SPEAKER_PREFIX_RE.exec(cleaned);
    if (!match) {
      return { speaker: '', text: cleaned };
    }

    return {
      speaker: normalizeSpeakerLabel(match[1]),
      text: cleanMarkdownText(match[2]),
    };
  }

  function isMarkdownBoundaryLine(line) {
    const trimmed = String(line || '').trim();
    return TRANSCRIPT_TIMESTAMP_LINE_RE.test(trimmed)
      || /^(#{1,6})\s+/.test(trimmed)
      || trimmed === '---'
      || trimmed === '***'
      || trimmed === '___';
  }

  function parseTranscriptMarkdownSegments(markdown, speakerNames = {}) {
    const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
    const segments = [];
    let hasStructuredSegments = false;
    const mappedSpeaker = (speaker) => {
      if (!isCanonicalSpeakerKey(speaker) || !speakerNames || !Object.hasOwn(speakerNames, speaker)) return speaker;
      const name = speakerNames[speaker];
      return (typeof name === 'string' && normalizeSpeakerName(name)) || speaker;
    };

    for (let index = 0; index < lines.length; index++) {
      const timestampMatch = TRANSCRIPT_TIMESTAMP_LINE_RE.exec(lines[index].trim());
      if (!timestampMatch) {
        const line = lines[index].trim();
        if (!line || isMarkdownBoundaryLine(line)) continue;
        const untimed = UNTIMED_SPEAKER_RE.exec(line);
        if (untimed) hasStructuredSegments = true;
        const textParts = [cleanMarkdownText(untimed ? untimed[2] : line)];
        let cursor = index + 1;
        while (cursor < lines.length && lines[cursor].trim() && !isMarkdownBoundaryLine(lines[cursor])
          && !UNTIMED_SPEAKER_RE.test(lines[cursor].trim())) {
          textParts.push(cleanMarkdownText(lines[cursor]));
          cursor += 1;
        }
        const speaker = untimed ? normalizeSpeakerLabel(untimed[1]) : '';
        segments.push({ start: null, end: null, speaker: mappedSpeaker(speaker), text: textParts.filter(Boolean).join(' ') });
        index = cursor - 1;
        continue;
      }

      hasStructuredSegments = true;
      const [, start, end, tail] = timestampMatch;
      const textParts = [];
      let speaker = '';

      const inline = splitSpeakerPrefix(tail);
      if (inline.speaker) {
        speaker = inline.speaker;
      }
      if (inline.text) {
        textParts.push(inline.text);
      }

      let cursor = index + 1;
      while (cursor < lines.length) {
        const rawLine = lines[cursor];
        const trimmed = rawLine.trim();
        if (TRANSCRIPT_TIMESTAMP_LINE_RE.test(trimmed)) {
          break;
        }
        if (trimmed && isMarkdownBoundaryLine(trimmed)) {
          break;
        }
        if (trimmed) {
          if ((speaker || textParts.length > 0) && UNTIMED_SPEAKER_RE.test(trimmed)) break;
          const line = splitSpeakerPrefix(trimmed);
          if (!speaker && line.speaker) {
            speaker = line.speaker;
          }
          if (line.text) {
            textParts.push(line.text);
          }
        }
        cursor += 1;
      }

      segments.push({
        start,
        end,
        speaker: mappedSpeaker(speaker),
        text: textParts.join(' ').trim(),
      });
      index = cursor - 1;
    }

    return hasStructuredSegments ? segments.filter((segment) => segment.text) : [];
  }

  function featureValidationMessage(feature) {
    return feature && feature.lastValidation && feature.lastValidation.message;
  }

  function featureReason(feature) {
    if (!feature) {
      return '';
    }
    if (feature.status === 'unsupported' && feature.availability && feature.availability.reason) {
      return feature.availability.reason;
    }
    return feature.error
      || featureValidationMessage(feature)
      || (feature.cache && feature.cache.reason)
      || (feature.runtimeCache && feature.runtimeCache.reason)
      || (feature.availability && feature.availability.reason)
      || '';
  }

  function isSpeakrsPackagedCliMissingMessage(value) {
    const text = String(value || '');
    return /incomplete/i.test(text) && /Reinstall AvaNevis/.test(text);
  }

  function formatDownloadSize(bytes) {
    const value = Number(bytes) || 0;
    if (value <= 0) {
      return '';
    }
    const fmt = typeof formattersOrGetter === 'function' ? formattersOrGetter() : formattersOrGetter;
    if (fmt && typeof fmt.formatBytes === 'function') {
      return fmt.formatBytes(value);
    }
    const mb = Math.round(value / (1024 * 1024));
    return mb >= 1024 ? `${(value / (1024 ** 3)).toFixed(1)} GB` : `${Math.max(1, mb)} MB`;
  }

  function getDiarizationHardwareRequirement({ platform, acceleration, arch, isStoreBuild = false } = {}) {
    void isStoreBuild;
    if (platform === 'win32') {
      return 'NVIDIA GPU and driver (no CUDA Toolkit required)';
    }
    if (
      acceleration === 'mps'
      || acceleration === 'coreml'
      || (platform === 'darwin' && acceleration !== 'unsupported' && (!arch || arch === 'arm64'))
    ) {
      return 'Apple Silicon (CoreML)';
    }
    if (platform === 'linux') {
      return 'NVIDIA GPU and driver (no CUDA Toolkit required)';
    }
    return 'Supported GPU required';
  }

  function getDiarizationDownloadSizeLabel(feature, { platform, fallbackDefault = false } = {}) {
    const estimatedBytes = Number(feature && feature.storage && feature.storage.estimatedDownloadBytes) || 0;
    if (estimatedBytes > 0) {
      return `about ${formatDownloadSize(estimatedBytes)}`;
    }
    const acceleration = feature && feature.availability && feature.availability.acceleration;
    if (platform === 'darwin' || acceleration === 'mps' || acceleration === 'coreml') {
      return 'about 260 MB';
    }
    if (platform === 'win32' || platform === 'linux' || acceleration === 'cuda' || fallbackDefault) {
      return 'about 31 MB';
    }
    return '';
  }

  function getDiarizationErrorRecoveryHint(reason, { platform, isStoreBuild = false } = {}) {
    if (isSpeakrsPackagedCliMissingMessage(reason)) {
      return '';
    }
    const text = String(reason || '').toLowerCase();
    if (text.includes('enable speaker identification again to reinstall')) {
      return '';
    }
    if (platform === 'win32' && isStoreBuild && /driver|nvidia|system cuda|gpu/i.test(text)) {
      return 'Install or update your NVIDIA driver, then click Re-check system CUDA in GPU Acceleration or Check setup.';
    }
    if (platform === 'linux' && /cuda|libcud|driver|nvidia|gpu/i.test(text)) {
      return 'Install or update your NVIDIA driver, then retry or run Check setup.';
    }
    if (/download|network|timeout|checksum|hash|sha256|validat|corrupt|fetch|connect/i.test(text)) {
      return 'Retry Enable speaker identification, run Check setup, or use Disable and remove to start fresh.';
    }
    if (/dependency|runtime|module|import|installed/.test(text)) {
      return 'Enable speaker identification again or check setup, or use Disable and remove to start fresh.';
    }
    return 'Check setup again or enable speaker identification again, or use Disable and remove to start fresh.';
  }

  function getDiarizationSetupMessage(feature, { platform, isStoreBuild = false } = {}) {
    const status = feature && feature.status;
    const reason = featureReason(feature);
    if (isSpeakrsPackagedCliMissingMessage(reason) || (feature && feature.cliPresent === false && isSpeakrsPackagedCliMissingMessage(feature.cliMissingMessage))) {
      return reason || feature.cliMissingMessage;
    }
    if (status === 'ready' && feature && feature.setupComplete) {
      return 'Speaker labels are added automatically to new transcripts.';
    }
    if (status === 'unsupported') {
      return reason || 'Speaker identification is not supported on this platform.';
    }
    if (status === 'notConfigured') {
      if (reason) {
        return reason;
      }
      const acceleration = feature && feature.availability && feature.availability.acceleration;
      const sizeLabel = getDiarizationDownloadSizeLabel(feature, { platform });
      const hasHardwareHint = Boolean(platform || acceleration);
      const details = [
        sizeLabel,
        hasHardwareHint ? getDiarizationHardwareRequirement({ platform, acceleration, isStoreBuild }) : '',
      ].filter(Boolean);
      const detailSummary = details.join(' · ');
      const detailSentence = detailSummary
        ? ` ${detailSummary[0].toUpperCase()}${detailSummary.slice(1)}.`
        : '';
      return `Download Speakrs to enable automatic speaker labels.${detailSentence}`;
    }
    if (status === 'downloading') {
      return 'Downloading Speakrs speaker identification model pack…';
    }
    if (status === 'validating') {
      return 'Checking speaker identification setup…';
    }
    if (status === 'error') {
      const hint = getDiarizationErrorRecoveryHint(reason, { platform, isStoreBuild });
      return `${reason || 'Speaker identification setup failed.'}${hint ? ` ${hint}` : ''}`;
    }
    return reason || 'Speaker identification setup is available only on supported platforms.';
  }

  function resolveGpuStatusHelpers() {
    return typeof gpuStatusHelpersOrGetter === 'function' ? gpuStatusHelpersOrGetter() : gpuStatusHelpersOrGetter;
  }

  function buildAiAddonGpuGuidance({
    featureType = 'diarization',
    feature = null,
    platform = '',
    arch = '',
    isStoreBuild = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
  } = {}) {
    const gpuStatus = resolveGpuStatusHelpers();
    if (!gpuStatus || typeof gpuStatus.buildBackendGpuGuidance !== 'function') {
      return null;
    }
    const backend = featureType === 'summary' ? 'summary' : 'speakrs';
    const availability = feature && feature.availability ? feature.availability : null;
    return gpuStatus.buildBackendGpuGuidance({
      backend,
      platform,
      arch,
      isStoreBuild,
      gpuInfo,
      cudaInfo,
      systemCuda,
      availability,
    });
  }

  function getSummarySetupMessage(feature, { platform = '', isStoreBuild = false } = {}) {
    if (!feature) {
      return 'Summary setup status is unavailable. Open Settings to check setup for the local summary model.';
    }

    const status = feature && feature.status;
    const reason = featureReason(feature);
    if (status === 'ready' && feature && feature.setupComplete) {
      return 'Ready. Generate summaries from any transcript or ask questions in Chat.';
    }
    if (status === 'unsupported') {
      return reason || 'Local summaries are not supported on this platform.';
    }
    if (status === 'downloading') {
      return 'Downloading the local summary model. Wait for setup to finish before using Summaries or Chat.';
    }
    if (status === 'validating') {
      return reason || 'Checking the local summary model. Try again once finished.';
    }
    if (status === 'error') {
      const lower = String(reason || '').toLowerCase();
      if (platform === 'win32' && isStoreBuild && /cuda|driver|nvidia|gpu/i.test(lower)) {
        return `${reason} Install or update your NVIDIA driver and matching CUDA Toolkit, then click Re-check system CUDA in GPU Acceleration or Check setup.`;
      }
      if (platform === 'win32' && /driver|nvidia|gpu/i.test(lower)) {
        return `${reason} Install or update your NVIDIA driver, then try Enable summaries again or Check setup.`;
      }
      if (platform === 'linux' && /cuda|driver|nvidia|gpu/i.test(lower)) {
        return `${reason} Ensure your NVIDIA driver and CUDA runtime are ready in GPU Acceleration, then try Enable summaries again or Check setup.`;
      }
      return `${reason || 'Summary model setup failed.'} Try Enable summaries again, Check setup, or Disable and remove to start fresh.`;
    }
    if (status === 'ready') {
      return reason || 'Setup is incomplete. Run Check setup in Settings.';
    }
    return reason || 'Enable Summaries & Chat in Settings first.';
  }

  function hasPositiveSize(value) {
    return Number(value) > 0;
  }

  function hasDiarizationLocalState(feature) {
    if (!feature) {
      return false;
    }
    return Boolean(
      feature.setupComplete
      || feature.status === 'ready'
      || feature.status === 'downloading'
      || feature.status === 'validating'
      || (feature.packCache && (feature.packCache.installed || feature.packCache.partial))
      || (feature.runtimeCache && (feature.runtimeCache.installed || feature.runtimeCache.partial))
      || (feature.storage && hasPositiveSize(feature.storage.installedBytes))
    );
  }

  function hasSummaryLocalState(feature) {
    if (!feature) {
      return false;
    }
    return Boolean(
      feature.setupComplete
      || feature.status === 'ready'
      || feature.status === 'downloading'
      || feature.status === 'validating'
      || (feature.cache && feature.cache.installed)
      || (feature.cache && feature.cache.partial)
      || (feature.runtimeCache && feature.runtimeCache.installed)
      || (feature.runtimeCache && feature.runtimeCache.partial)
      || (feature.storage && hasPositiveSize(feature.storage.modelBytes))
      || (feature.storage && hasPositiveSize(feature.storage.runtimeBytes))
      || (feature.storage && hasPositiveSize(feature.storage.installedBytes))
    );
  }

  function buildAiAddonControlState({ feature, type, setupActive = false, unsupported = false } = {}) {
    const statusKnown = Boolean(feature && typeof feature.status === 'string');
    const hasLocalState = type === 'summary'
      ? hasSummaryLocalState(feature)
      : hasDiarizationLocalState(feature);
    const isBusy = Boolean(setupActive || (feature && (feature.status === 'downloading' || feature.status === 'validating')));
    const isUnsupported = Boolean(unsupported || (feature && feature.status === 'unsupported'));
    const packagedCliUnrepairable = type !== 'summary'
      && feature
      && feature.cliPresent === false
      && isSpeakrsPackagedCliMissingMessage(feature.cliMissingMessage || feature.error);
    const isReady = Boolean(feature && (feature.setupComplete || feature.status === 'ready'));

    return {
      canConfigure: statusKnown && !isUnsupported && !isBusy && !isReady && !packagedCliUnrepairable,
      canValidate: statusKnown && !isUnsupported && !isBusy && hasLocalState,
      canRemove: statusKnown && !isUnsupported && !isBusy && hasLocalState,
      hasLocalState,
      isBusy,
      isUnsupported,
    };
  }

  function canRunAiAddonControlAction({ action, ...controlOptions } = {}) {
    const controlState = buildAiAddonControlState(controlOptions);
    if (action === 'configure') {
      return controlState.canConfigure;
    }
    if (action === 'validate') {
      return controlState.canValidate;
    }
    if (action === 'remove') {
      return controlState.canRemove;
    }
    return false;
  }

  function getUnsupportedAiAddonFootprintRows(feature) {
    if (!feature || feature.status !== 'unsupported') {
      return null;
    }
    return [
      { label: 'Platform', value: 'unsupported' },
      { label: 'Runtime', value: 'disabled' },
    ];
  }

  function getSummaryActionControlState(feature, { platformSupportsSummaries = true } = {}) {
    if (feature && feature.status === 'unsupported') {
      // Authoritative unsupported (Linux Core Beta): stay disabled with the copy.
      return {
        enabled: false,
        title: getSummarySetupMessage(feature),
      };
    }
    if (!feature) {
      // Status is unknown — either not fetched yet, or the probe threw. On a
      // platform that can run summaries, keep the button live: clicking it
      // re-fetches status and, if setup is needed, offers a button that opens
      // Settings. That beats a permanently dead control after one failed refresh.
      // Where the platform cannot support summaries at all, stay fail-closed.
      return {
        enabled: Boolean(platformSupportsSummaries),
        title: platformSupportsSummaries ? '' : getSummarySetupMessage(feature),
      };
    }
    return {
      enabled: true,
      title: '',
    };
  }

  function getSummaryGenerationButtonView({ active = false, cancelling = false } = {}) {
    if (!active) {
      return {
        active: false,
        label: null,
        hoverLabel: null,
        title: null,
        ariaBusy: false,
      };
    }

    return {
      active: true,
      label: cancelling ? 'Cancelling…' : 'Summarizing…',
      hoverLabel: cancelling ? 'Cancelling…' : 'Cancel summary',
      title: cancelling ? 'Cancelling summary…' : 'Click to cancel summary',
      ariaBusy: true,
    };
  }

  function shouldShowSpeakerSetupPrompt({ diarization, platform, hasNvidiaGpu }) {
    if (!diarization || diarization.status === 'ready' || diarization.setupComplete) {
      return false;
    }
    if (!diarization.availability || diarization.availability.supported !== true) {
      return false;
    }
    if (platform === 'win32' && !hasNvidiaGpu) {
      return false;
    }
    return diarization.status === 'notConfigured' || diarization.status === 'error';
  }

  function shouldShowHomeSpeakerPrompt({ diarization, platform, hasNvidiaGpu, progressActive = false } = {}) {
    if (!diarization || diarization.status === 'ready' || diarization.setupComplete) {
      return false;
    }
    if (!diarization.availability || diarization.availability.supported !== true) {
      return false;
    }
    if (platform === 'win32' && !hasNvidiaGpu) {
      return false;
    }
    if (progressActive && (diarization.status === 'downloading' || diarization.status === 'validating')) {
      return true;
    }
    return diarization.status === 'notConfigured' || diarization.status === 'error';
  }

  function readSummarySetupPromptsDismissed(storage) {
    if (!storage || typeof storage.getItem !== 'function') {
      return false;
    }
    try {
      return storage.getItem(SUMMARY_SETUP_PROMPTS_DISMISSED_STORAGE_KEY) === '1';
    } catch (_error) {
      return false;
    }
  }

  function writeSummarySetupPromptsDismissed(dismissed, storage) {
    if (!storage) {
      return false;
    }
    try {
      if (dismissed) {
        if (typeof storage.setItem === 'function') {
          storage.setItem(SUMMARY_SETUP_PROMPTS_DISMISSED_STORAGE_KEY, '1');
        }
      } else if (typeof storage.removeItem === 'function') {
        storage.removeItem(SUMMARY_SETUP_PROMPTS_DISMISSED_STORAGE_KEY);
      } else if (typeof storage.setItem === 'function') {
        storage.setItem(SUMMARY_SETUP_PROMPTS_DISMISSED_STORAGE_KEY, '0');
      }
      return true;
    } catch (_error) {
      return false;
    }
  }

  function isSummaryHardwareEligible({
    summary = null,
    platform = '',
    arch = '',
    isStoreBuild = false,
    hasNvidiaGpu = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
  } = {}) {
    if (summary && summary.status === 'unsupported') {
      return false;
    }
    if (summary && summary.availability && summary.availability.supported === false) {
      return false;
    }
    const normalizedPlatform = String(platform || '').trim().toLowerCase();
    if (!normalizedPlatform) {
      return Boolean(summary && summary.availability && summary.availability.supported === true);
    }
    if (normalizedPlatform === 'darwin') {
      if (arch) {
        return arch === 'arm64';
      }
      const accel = summary && summary.availability && summary.availability.acceleration;
      if (accel === 'metal' || accel === 'mps' || accel === 'coreml') {
        return true;
      }
      if (accel === 'unsupported') {
        return false;
      }
      return Boolean(summary && summary.availability && summary.availability.supported === true);
    }
    const effectiveGpuInfo = gpuInfo || { hasGPU: Boolean(hasNvidiaGpu) };
    const guidance = buildAiAddonGpuGuidance({
      featureType: 'summary',
      feature: summary,
      platform: normalizedPlatform,
      arch,
      isStoreBuild,
      gpuInfo: effectiveGpuInfo,
      cudaInfo,
      systemCuda,
    });
    if (!guidance) {
      return Boolean(hasNvidiaGpu);
    }
    return !guidance.missingComponent;
  }

  function hasSummaryBrokenInstall({ summary = null, summaryLibrary = null } = {}) {
    if (summaryLibrary && Array.isArray(summaryLibrary.models)) {
      const hasBrokenLibraryModel = summaryLibrary.models.some((model) => {
        if (!model) {
          return false;
        }
        const installed = Boolean(
          model.installed
          || (model.cache && (model.cache.installed || model.cache.partial))
          || (model.runtimeCache && (model.runtimeCache.installed || model.runtimeCache.partial)),
        );
        if (!installed) {
          return false;
        }
        return model.status === 'error'
          || Boolean(model.error)
          || Boolean(model.repairAvailable)
          || Boolean(model.runtimeOutdated);
      });
      if (hasBrokenLibraryModel) {
        return true;
      }
    }
    return Boolean(summary && summary.status === 'error' && hasSummaryLocalState(summary));
  }

  function shouldShowSummarySetupPrompt(summaryOrOptions, maybeOptions = null) {
    const isOptionsObj = summaryOrOptions
      && typeof summaryOrOptions === 'object'
      && Object.prototype.hasOwnProperty.call(summaryOrOptions, 'summary');
    const summary = isOptionsObj ? summaryOrOptions.summary : summaryOrOptions;
    const options = isOptionsObj ? summaryOrOptions : (maybeOptions || {});
    const {
      platform = '',
      arch = '',
      isStoreBuild = false,
      hasNvidiaGpu = false,
      gpuInfo = null,
      cudaInfo = null,
      systemCuda = null,
      dismissed = false,
      summaryLibrary = null,
    } = options;

    if (!summary || summary.status === 'ready' || summary.setupComplete) {
      return false;
    }
    if (!summary.availability || summary.availability.supported !== true) {
      return false;
    }
    if (summary.status !== 'notConfigured' && summary.status !== 'error') {
      return false;
    }
    if (!isSummaryHardwareEligible({
      summary,
      platform,
      arch,
      isStoreBuild,
      hasNvidiaGpu,
      gpuInfo,
      cudaInfo,
      systemCuda,
    })) {
      return false;
    }
    if (dismissed && !hasSummaryBrokenInstall({ summary, summaryLibrary })) {
      return false;
    }
    return true;
  }

  function shouldShowChatOnboardingPrompt({
    eligible = false,
    resettingRemovedOverride = false,
    summary = null,
    summaryLibrary = null,
    platform = '',
    arch = '',
    isStoreBuild = false,
    hasNvidiaGpu = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    dismissed = false,
  } = {}) {
    void summary;
    void summaryLibrary;
    void platform;
    void arch;
    void isStoreBuild;
    void hasNvidiaGpu;
    void gpuInfo;
    void cudaInfo;
    void systemCuda;
    void dismissed;
    if (eligible || resettingRemovedOverride) {
      return false;
    }
    return true;
  }

  function ensureSentencePunctuation(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) {
      return '';
    }
    return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
  }

  function appendHistorySearchHint(text) {
    const base = ensureSentencePunctuation(text);
    if (!base) {
      return 'Keyword search in History still works anytime.';
    }
    if (/keyword search in history/i.test(base)) {
      return base;
    }
    return `${base} Keyword search in History still works anytime.`;
  }

  function isUsableSummaryLibraryModel(model) {
    return Boolean(model && model.installed && model.setupComplete && model.status === 'ready');
  }

  function buildChatEmptyStateView({
    eligible = false,
    resettingRemovedOverride = false,
    summary = null,
    summaryLibrary = null,
    selectedModelId = null,
    eligibilityReason = '',
    platform = '',
    arch = '',
    isStoreBuild = false,
    hasNvidiaGpu = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    dismissed = false,
  } = {}) {
    const hardwareSupported = isSummaryHardwareEligible({
      summary,
      platform,
      arch,
      isStoreBuild,
      hasNvidiaGpu,
      gpuInfo,
      cudaInfo,
      systemCuda,
    });
    const showCard = shouldShowChatOnboardingPrompt({
      eligible,
      resettingRemovedOverride,
      summary,
      summaryLibrary,
      platform,
      arch,
      isStoreBuild,
      hasNvidiaGpu,
      gpuInfo,
      cudaInfo,
      systemCuda,
      dismissed,
    });

    if (!showCard) {
      return {
        showCard: false,
        composerDisabled: Boolean(!eligible || resettingRemovedOverride),
        hardwareSupported: eligible ? true : hardwareSupported,
        isUnsupportedHardware: false,
        isBrokenInstall: false,
        showSetupButton: false,
        title: '',
        reason: '',
        buttonLabel: '',
        inputPlaceholder: '',
      };
    }

    const models = summaryLibrary && Array.isArray(summaryLibrary.models) ? summaryLibrary.models : [];
    const usableModels = models.filter(isUsableSummaryLibraryModel);
    const hasUsableModelInLibrary = usableModels.length > 0;
    const effectiveModelId = selectedModelId || (summaryLibrary && summaryLibrary.defaultModelId) || null;
    const selectedModel = effectiveModelId
      ? models.find((model) => model && model.modelId === effectiveModelId) || null
      : null;
    const isBrokenInstall = hasSummaryBrokenInstall({ summary, summaryLibrary });

    if (!hardwareSupported) {
      const normalizedPlatform = String(platform || '').trim().toLowerCase();
      const effectiveGpuInfo = gpuInfo || { hasGPU: Boolean(hasNvidiaGpu) };
      const guidance = normalizedPlatform
        ? buildAiAddonGpuGuidance({
          featureType: 'summary',
          feature: summary,
          platform: normalizedPlatform,
          arch,
          isStoreBuild,
          gpuInfo: effectiveGpuInfo,
          cudaInfo,
          systemCuda,
        })
        : null;
      const missingCudaToolkit = Boolean(
        isStoreBuild
        && normalizedPlatform === 'win32'
        && guidance
        && (guidance.missingComponent === 'CUDA 13 Toolkit' || guidance.missingComponent === 'CUDA 12 Toolkit'),
      );
      const explicitUnsupportedReason = summary && summary.availability && summary.availability.supported === false && summary.availability.reason
        ? String(summary.availability.reason).trim()
        : '';
      let baseReason = explicitUnsupportedReason
        || (guidance && guidance.message ? String(guidance.message).trim() : '')
        || 'Local Summaries & Chat requires Apple Silicon or a supported NVIDIA GPU with CUDA 13.';
      if (missingCudaToolkit && /select Re-check\.?$/i.test(baseReason)) {
        baseReason = baseReason.replace(/select Re-check\.?$/i, 'select Re-check in Settings > GPU Acceleration.');
      }
      return {
        showCard: true,
        composerDisabled: true,
        hardwareSupported: false,
        isUnsupportedHardware: true,
        isBrokenInstall: false,
        showSetupButton: false,
        title: missingCudaToolkit
          ? `${guidance.missingComponent} required for Chat`
          : 'Chat isn’t available on this device',
        reason: appendHistorySearchHint(baseReason),
        buttonLabel: '',
        inputPlaceholder: missingCudaToolkit
          ? `Install ${guidance.missingComponent} to use Chat`
          : 'Chat isn’t available on this device',
      };
    }

    if (summary && (summary.status === 'downloading' || summary.status === 'validating')) {
      const isDownloading = summary.status === 'downloading';
      return {
        showCard: true,
        composerDisabled: true,
        hardwareSupported: true,
        isUnsupportedHardware: false,
        isBrokenInstall: false,
        showSetupButton: true,
        title: isDownloading ? 'Setting up a Chat model…' : 'Checking your Chat model…',
        reason: appendHistorySearchHint(
          isDownloading
            ? 'Downloading the local Summaries & Chat model. Chat will unlock as soon as setup finishes.'
            : 'Checking the local Summaries & Chat model. Chat will unlock once validation finishes.',
        ),
        buttonLabel: 'View setup in Settings',
        inputPlaceholder: isDownloading
          ? 'Waiting for Chat model setup to finish…'
          : 'Waiting for Chat model check to finish…',
      };
    }

    if (isBrokenInstall) {
      const brokenReason = (selectedModel && selectedModel.error)
        || (summary && summary.error)
        || eligibilityReason
        || 'Your local Summaries & Chat model needs repair before you can use Chat.';
      return {
        showCard: true,
        composerDisabled: true,
        hardwareSupported: true,
        isUnsupportedHardware: false,
        isBrokenInstall: true,
        showSetupButton: true,
        title: 'Repair Summaries & Chat',
        reason: appendHistorySearchHint(brokenReason),
        buttonLabel: 'Repair in Settings',
        inputPlaceholder: 'Repair Summaries & Chat in Settings to ask questions…',
      };
    }

    if (hasUsableModelInLibrary) {
      const selectionReason = (selectedModel && (selectedModel.error || (selectedModel.fit && selectedModel.fit.reason)))
        || eligibilityReason
        || 'Choose an available model below or manage models in Settings.';
      return {
        showCard: true,
        composerDisabled: true,
        hardwareSupported: true,
        isUnsupportedHardware: false,
        isBrokenInstall: false,
        showSetupButton: true,
        title: 'Selected Chat model is unavailable',
        reason: appendHistorySearchHint(selectionReason),
        buttonLabel: 'Manage models',
        inputPlaceholder: 'Choose an available model to ask questions…',
      };
    }

    return {
      showCard: true,
      composerDisabled: true,
      hardwareSupported: true,
      isUnsupportedHardware: false,
      isBrokenInstall: false,
      showSetupButton: true,
      title: 'Set up a Chat model',
      reason: appendHistorySearchHint(
        'Chat uses a local Summaries & Chat model. Set one up in Settings to ask questions about your recordings.',
      ),
      buttonLabel: 'Set up a Chat model',
      inputPlaceholder: 'Set up a Chat model to ask questions…',
    };
  }

  function getEmptySummaryPlaceholderMessage({
    hasUsableModel = false,
    hardwareSupported = true,
    dismissed = false,
  } = {}) {
    if (hasUsableModel) {
      return 'No summary yet. Click Generate summary to create one.';
    }
    if (!hardwareSupported) {
      return 'No summary yet. Local summaries require a supported NVIDIA GPU or Apple Silicon.';
    }
    if (dismissed) {
      return 'No summary yet.';
    }
    return 'No summary yet. Click Generate summary once Summaries & Chat is set up in Settings.';
  }

  function buildHomeAiAddonPrompt({
    aiStatus,
    platform,
    arch = '',
    cudaInstalled = false,
    hasNvidiaGpu = false,
    gpuInfo = null,
    cudaInfo = null,
    systemCuda = null,
    progressActive = false,
    isStoreBuild = false,
    summarySetupPromptDismissed = false,
  } = {}) {
    void cudaInstalled;
    const diarization = aiStatus && aiStatus.features && aiStatus.features.diarization;
    const summary = aiStatus && aiStatus.features && aiStatus.features.summary;
    const summaryLibrary = aiStatus && aiStatus.summaryLibrary ? aiStatus.summaryLibrary : null;

    if (shouldShowHomeSpeakerPrompt({ diarization, platform, hasNvidiaGpu, progressActive })) {
      const missingCliMessage = diarization
        && diarization.cliPresent === false
        && (diarization.cliMissingMessage || diarization.error);
      let message = missingCliMessage;
      if (!message) {
        if (diarization.status === 'error') {
          message = getDiarizationSetupMessage(diarization, { platform, isStoreBuild });
        } else {
          const acceleration = diarization && diarization.availability && diarization.availability.acceleration;
          const sizeLabel = getDiarizationDownloadSizeLabel(diarization, { platform });
          const hasHardwareHint = Boolean(platform || acceleration);
          const details = [
            sizeLabel,
            hasHardwareHint ? getDiarizationHardwareRequirement({ platform, acceleration, isStoreBuild }) : '',
          ].filter(Boolean);
          const detailSummary = details.join(' · ');
          const detailSentence = detailSummary
            ? ` ${detailSummary[0].toUpperCase()}${detailSummary.slice(1)}.`
            : '';
          message = `Download Speakrs once to label speakers in new transcripts.${detailSentence}`;
        }
      }
      return {
        feature: 'diarization',
        engine: 'speakrs',
        title: 'Label speakers automatically',
        message,
      };
    }

    if (shouldShowSummarySetupPrompt({
      summary,
      summaryLibrary,
      platform,
      arch,
      isStoreBuild,
      hasNvidiaGpu,
      gpuInfo,
      cudaInfo,
      systemCuda,
      dismissed: summarySetupPromptDismissed,
    })) {
      const isBrokenInstall = hasSummaryBrokenInstall({ summary, summaryLibrary });
      return {
        feature: 'summary',
        title: isBrokenInstall ? 'Repair Summaries & Chat' : 'Summarize recordings & use Chat',
        message: isBrokenInstall
          ? getSummarySetupMessage(summary, { platform, isStoreBuild })
          : 'Set up the local summary model to generate summaries on demand and ask questions in Chat.',
        dismissible: !isBrokenInstall,
        isError: isBrokenInstall,
      };
    }

    return null;
  }

  function buildRecordingSpeakerSetupGuidance({
    meeting,
    diarization,
    platform,
    hasNvidiaGpu = false,
    isStoreBuild = false,
  } = {}) {
    if (!meeting || meeting.transcriptionStatus === 'pending') {
      return null;
    }
    const meetingDiarization = meeting.ai && meeting.ai.diarization;
    const speakerNames = meetingDiarization && meetingDiarization.speakerNames;
    const hasSpeakerNames = Boolean(
      speakerNames
      && typeof speakerNames === 'object'
      && Object.values(speakerNames).some((name) => Boolean(normalizeSpeakerName(name))),
    );
    const transcript = String(meeting.transcript || '');
    const hasSpeakerSegments = Boolean(
      transcript.trim()
      && parseTranscriptMarkdownSegments(transcript, speakerNames || {}).some((segment) => Boolean(segment && segment.speaker)),
    );
    if (hasSpeakerNames || hasSpeakerSegments) {
      return null;
    }

    if (meetingDiarization && meetingDiarization.status === 'error') {
      const rawError = String(meetingDiarization.error || '').trim();
      const recoveryHint = diarization && diarization.status === 'ready'
        ? 'Speaker identification is set up on this device. Retry transcription or check available GPU memory if it fails again.'
        : (diarization
          ? getDiarizationSetupMessage(diarization, { platform, isStoreBuild })
          : 'Open Settings to review speaker identification setup.');
      const combinedErrorText = `${rawError} ${featureReason(diarization)}`.toLowerCase();
      let links = [];
      if ((platform === 'win32' || platform === 'linux') && /driver|nvidia|cuda|gpu/i.test(combinedErrorText)) {
        const gpuGuidance = buildAiAddonGpuGuidance({
          featureType: 'diarization',
          feature: diarization,
          platform,
          isStoreBuild,
          gpuInfo: { hasGPU: false },
          cudaInfo: { installed: false },
        });
        links = (gpuGuidance && Array.isArray(gpuGuidance.links)) ? gpuGuidance.links : [];
      }
      return {
        kind: 'error',
        message: `Speaker identification failed for this recording. ${rawError || 'The transcript was saved without speaker labels.'}`,
        actionLabel: 'Open speaker setup',
        recoveryHint,
        ...(links.length > 0 ? { links } : {}),
      };
    }

    const isAwaitingPlaceholder = /^# Recording Awaiting Transcription\s*\n/.test(transcript)
      && transcript.includes('The recording was saved successfully, but a transcript is not available yet.');
    const hasCompletedTranscript = Boolean(transcript.trim())
      && !isAwaitingPlaceholder
      && meeting.transcriptionStatus !== 'pending'
      && meeting.transcriptionStatus !== 'failed';
    if (!hasCompletedTranscript) {
      return null;
    }

    if (!shouldShowSpeakerSetupPrompt({ diarization, platform, hasNvidiaGpu })) {
      return null;
    }

    const requirement = getDiarizationHardwareRequirement({
      platform,
      acceleration: diarization && diarization.availability && diarization.availability.acceleration,
      isStoreBuild,
    });
    return {
      kind: 'setup-hint',
      message: `Enable Speakrs speaker identification to add speaker labels automatically to new recordings (${requirement}).`,
      actionLabel: 'Set up speaker labels',
    };
  }

  function isUnownedDocumentFocus(activeElement, doc = null) {
    if (!activeElement) {
      return true;
    }
    if (!doc) {
      return false;
    }
    return activeElement === doc.body || activeElement === doc.documentElement;
  }

  /**
   * Windows Chromium/Electron often moves keyboard focus to <body> when a
   * sibling tree is rebuilt (History transcript hydrate, Activity queue ticks).
   * Restore only when the editor is open and focus was lost, not when another
   * control (search, a different input) is genuinely focused.
   */
  function shouldRestoreInlineEditorFocus({
    editorOpen = false,
    activeElement = null,
    isEditorControl = false,
    doc = null,
  } = {}) {
    if (!editorOpen) {
      return false;
    }
    if (isEditorControl) {
      return true;
    }
    return isUnownedDocumentFocus(activeElement, doc);
  }

  function shouldSkipMeetingReselect({
    currentMeetingId = null,
    nextMeetingId = null,
    titleEditorOpen = false,
  } = {}) {
    if (!titleEditorOpen) {
      return false;
    }
    const current = String(currentMeetingId == null ? '' : currentMeetingId).trim();
    const next = String(nextMeetingId == null ? '' : nextMeetingId).trim();
    return Boolean(current) && current === next;
  }

  return {
    SUMMARY_SETUP_PROMPTS_DISMISSED_STORAGE_KEY,
    buildAiAddonControlState,
    buildAiAddonGpuGuidance,
    buildChatEmptyStateView,
    buildHomeAiAddonPrompt,
    buildRecordingSpeakerSetupGuidance,
    canRunAiAddonControlAction,
    cleanMarkdownText,
    hasDiarizationLocalState,
    hasSummaryBrokenInstall,
    hasSummaryLocalState,
    getDiarizationDownloadSizeLabel,
    getDiarizationHardwareRequirement,
    getDiarizationSetupMessage,
    getEmptySummaryPlaceholderMessage,
    getSummaryActionControlState,
    getSummaryGenerationButtonView,
    getSummarySetupMessage,
    getUnsupportedAiAddonFootprintRows,
    isSummaryHardwareEligible,
    isUnownedDocumentFocus,
    normalizeHistoryDetailTab,
    parseTranscriptMarkdownSegments,
    readSummarySetupPromptsDismissed,
    shouldRestoreInlineEditorFocus,
    shouldShowChatOnboardingPrompt,
    shouldSkipMeetingReselect,
    shouldShowHomeSpeakerPrompt,
    shouldShowSpeakerSetupPrompt,
    shouldShowSummarySetupPrompt,
    writeSummarySetupPromptsDismissed,
  };
}));
