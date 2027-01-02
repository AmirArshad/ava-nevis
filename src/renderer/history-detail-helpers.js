(function initHistoryDetailHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./speaker-label-helpers'),
      () => require('./gpu-status-helpers'),
      () => require('./transcript-header-helpers'),
      () => require('./download-facts-helpers'),
      () => require('./ai-addon-error-helpers'),
    );
    return;
  }

  root.historyDetailHelpers = factory(
    root.speakerLabelHelpers,
    () => root.gpuStatusHelpers,
    () => root.transcriptHeaderHelpers,
    () => root.downloadFactsHelpers,
    () => root.aiAddonErrorHelpers,
  );
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildHistoryDetailHelpers({ isCanonicalSpeakerKey, normalizeSpeakerName }, gpuStatusHelpersOrGetter, getTranscriptHeaderHelpers, getDownloadFactsHelpers, getAiAddonErrorHelpers) {
  const HISTORY_DETAIL_TABS = new Set(['transcript', 'summary']);
  const SUMMARY_SETUP_PROMPTS_DISMISSED_STORAGE_KEY = 'avanevis-summary-setup-prompts-dismissed';
  const TRANSCRIPT_TIMESTAMP_LINE_RE = /^(?:\*\*)?\[(\d{1,3}:\d{2}(?::\d{2})?)\s+-\s+(\d{1,3}:\d{2}(?::\d{2})?)\](?:\*\*)?\s*(.*)$/;
  const SPEAKER_PREFIX_RE = /^(Speaker\s+\d+|SPEAKER_\d{2}|Unknown):\s*(.*)$/i;
  const UNTIMED_SPEAKER_RE = /^\*\*([^*\n:]{1,64}):\*\*\s*(.*)$/;
  // Underscore emphasis (_x_, __x__, ___x___) only counts outside a word, so file names and
  // SPEAKER_00 keep their underscores. The text inside may hold intraword underscores of its own.
  const UNDERSCORE_EMPHASIS_RE = /(^|[^\p{L}\p{N}_])(_{1,3})([^_\s](?:(?:[^_]|(?<=[\p{L}\p{N}])_+(?=[\p{L}\p{N}]))*[^_\s])?)\2(?![\p{L}\p{N}_])/gu;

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
      .replace(UNDERSCORE_EMPHASIS_RE, '$1$3')
      .replace(/\*([^*]+)\*/g, '$1')
      // Second pass for emphasis nested inside the runs stripped above.
      .replace(UNDERSCORE_EMPHASIS_RE, '$1$3')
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

  /**
   * The segments of a transcript. The lines of the header the app writes at its top look like untimed speakers.
   * `withoutHeader` leaves that header out, for everything that shows or counts who spoke.
   */
  function parseTranscriptMarkdownSegments(markdown, speakerNames = {}, { withoutHeader = false } = {}) {
    const source = withoutHeader ? getTranscriptHeaderHelpers().splitTranscriptHeader(markdown).body : markdown;
    const lines = String(source || '').replace(/\r\n/g, '\n').split('\n');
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
        // The header's File line holds a file name, not markdown: __init__.py stays as it is.
        const isFileLine = Boolean(untimed) && untimed[1] === 'File';
        const textParts = [isFileLine ? untimed[2].trim() : cleanMarkdownText(untimed ? untimed[2] : line)];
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
    return /^Speaker Identification components are missing\./.test(String(value || ''));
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

  /** The exact size of the download from its facts. `fallbackDefault` is for a place that must name one. */
  function getDiarizationDownloadSizeLabel(feature, { fallbackDefault = false } = {}) {
    const total = getDownloadFactsHelpers().formatDownloadTotal(feature?.storage?.downloadFacts);
    if (total) return total;
    return fallbackDefault ? 'download size unavailable' : '';
  }

  /**
   * Why an add-on does not work, for a person: `{ known, message, details }`, empty without a reason. Main stores
   * its own texts, also those of earlier versions; `details` keeps them for the card in Settings.
   */
  function describeFeatureReason(feature, type, { isStoreBuild, platform } = {}) {
    return getAiAddonErrorHelpers().describeAddonError(featureReason(feature), { feature: type, isStoreBuild, platform });
  }

  function getDiarizationSetupMessage(feature, { platform, isStoreBuild } = {}) {
    const status = feature && feature.status;
    if (feature && feature.cliPresent === false && isSpeakrsPackagedCliMissingMessage(feature.cliMissingMessage)) {
      return feature.cliMissingMessage;
    }
    const { known, message } = describeFeatureReason(feature, 'diarization', { isStoreBuild, platform });
    const reason = known ? message : '';
    if (status === 'ready' && feature && feature.setupComplete) {
      return 'Speaker labels are added automatically to new transcripts, except with Qwen3-ASR.';
    }
    if (status === 'unsupported') {
      return reason || 'Speaker Identification needs an NVIDIA GPU and its driver, or a Mac with Apple Silicon.';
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
      return `Adds speaker labels to new transcripts.${detailSentence}`;
    }
    if (status === 'downloading') {
      return 'Downloading Speaker Identification files…';
    }
    if (status === 'validating') {
      return 'Checking Speaker Identification setup…';
    }
    if (status === 'error') {
      return reason || 'Speaker Identification does not work at the moment. Select Check setup. If that does not help, select Set up Speaker Identification.';
    }
    return reason || 'Speaker Identification setup is available only on supported platforms.';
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

  function isSummaryModelMissingReason(reason) {
    return /^Summary model artifact is not installed\.?$/i.test(String(reason || '').trim());
  }

  function getSummarySetupMessage(feature, { platform, isStoreBuild } = {}) {
    if (!feature) {
      return 'The Summaries & Chat setup status is unavailable. Check it in Settings > AI Add-ons.';
    }

    const status = feature && feature.status;
    const { known, message } = describeFeatureReason(feature, 'summary', { isStoreBuild, platform });
    const reason = known ? message : '';
    if (status === 'ready' && feature && feature.setupComplete) {
      return 'Ready. Generate summaries from transcripts or ask questions in Chat.';
    }
    if (status === 'unsupported') {
      return reason || 'Summaries & Chat is not supported on this platform.';
    }
    if (status === 'downloading') {
      return 'Downloading the Summaries & Chat model. Summaries and Chat are available after setup finishes.';
    }
    if (status === 'validating') {
      return reason || 'Checking the Summaries & Chat model. Try again after the check finishes.';
    }
    if (status === 'error') {
      return reason || 'Summaries & Chat does not work at the moment. Select Check setup. If that does not help, set up the model again.';
    }
    if (status === 'ready') {
      return reason || 'Setup is incomplete. Run Check setup in Settings.';
    }
    // No model yet is the ordinary first-run state, not an error to report by artifact name.
    return reason && !isSummaryModelMissingReason(featureReason(feature))
      ? reason
      : 'Set up Summaries & Chat to generate a summary.';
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
        title: null,
        ariaBusy: false,
      };
    }

    return {
      active: true,
      label: cancelling ? 'Cancelling…' : 'Cancel',
      title: cancelling ? 'Cancelling summary…' : 'Cancel summary',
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

  const HISTORY_SEARCH_HINT = 'You can still search transcripts in Library.';

  /** What main says about the model that Chat uses, in plain words. */
  function describeModelReason(model, reason) {
    return getAiAddonErrorHelpers().describeAddonError(reason, { feature: 'summary', name: model?.modelName || '' });
  }

  function describeFitReason(name, fit) {
    return getAiAddonErrorHelpers().describeFitReason(name, fit);
  }

  function appendHistorySearchHint(text) {
    const base = ensureSentencePunctuation(text);
    if (!base) {
      return HISTORY_SEARCH_HINT;
    }
    if (base.includes(HISTORY_SEARCH_HINT)) {
      return base;
    }
    return `${base} ${HISTORY_SEARCH_HINT}`;
  }

  // An earlier runtime blocks a model only when Repair is reachable for it.
  // A retired model (whose runtime-only Repair stays optional) and a device that
  // cannot take the pinned runtime keep running on the runtime they have.
  function summaryModelNeedsRepair(model) {
    return Boolean(
      model
      && model.runtimeOutdated === true
      && model.retired !== true
      && model.repairAvailable !== false,
    );
  }

  function isUsableSummaryLibraryModel(model) {
    return Boolean(model && model.installed && model.setupComplete && model.status === 'ready' && !summaryModelNeedsRepair(model));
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
        showSearchButton: false,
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
        ? describeFeatureReason({ status: 'unsupported', availability: summary.availability }, 'summary', { isStoreBuild, platform }).message
        : '';
      let baseReason = explicitUnsupportedReason
        || (guidance && guidance.message ? String(guidance.message).trim() : '')
        || describeSummaryHardware(platform, isStoreBuild);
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
        showSearchButton: true,
        title: missingCudaToolkit
          ? `${guidance.missingComponent} required for Chat`
          : 'Chat isn’t available on this computer',
        reason: appendHistorySearchHint(baseReason),
        buttonLabel: '',
        inputPlaceholder: missingCudaToolkit
          ? `Install ${guidance.missingComponent} to use Chat`
          : 'Chat isn’t available on this computer',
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
        title: isDownloading ? 'Setting up Summaries & Chat…' : 'Checking Summaries & Chat…',
        reason: appendHistorySearchHint(
          isDownloading
            ? 'Summaries & Chat is downloading. Chat will be ready once setup finishes.'
            : 'Checking Summaries & Chat. Chat will be ready once the check finishes.',
        ),
        buttonLabel: 'View progress',
        inputPlaceholder: isDownloading
          ? 'Chat is available after setup finishes'
          : 'Chat is available after the check finishes',
      };
    }

    if (isBrokenInstall) {
      const needsRuntimeRepair = Boolean(
        (selectedModel && summaryModelNeedsRepair(selectedModel))
        || (!selectedModel && summary && summary.runtimeOutdated === true),
      );
      const broken = describeModelReason(selectedModel, selectedModel?.error || summary?.error || eligibilityReason);
      const brokenReason = needsRuntimeRepair
        ? 'This model needs Repair before it can run.'
        : (broken.known ? broken.message.replace(/Select Repair\.$/, 'Select Repair in Settings.') : 'The Summaries & Chat model needs repair before you can use Chat.');
      return {
        showCard: true,
        composerDisabled: true,
        hardwareSupported: true,
        isUnsupportedHardware: false,
        isBrokenInstall: true,
        showSetupButton: true,
        title: 'Repair Summaries & Chat',
        reason: appendHistorySearchHint(brokenReason),
        errorDetails: needsRuntimeRepair ? '' : broken.details,
        buttonLabel: 'Repair in Settings',
        inputPlaceholder: 'Repair Summaries & Chat first',
      };
    }

    if (hasUsableModelInLibrary) {
      const chosen = describeModelReason(selectedModel, selectedModel?.error || (selectedModel?.fit?.reason ? '' : eligibilityReason));
      const selectionReason = (chosen.known && chosen.message)
        || (!chosen.message && describeFitReason(selectedModel?.modelName || 'This model', selectedModel?.fit))
        || 'Choose another model below, or open Settings > AI Add-ons.';
      return {
        showCard: true,
        composerDisabled: true,
        hardwareSupported: true,
        isUnsupportedHardware: false,
        isBrokenInstall: false,
        showSetupButton: true,
        title: 'This model isn’t available',
        reason: appendHistorySearchHint(selectionReason),
        errorDetails: chosen.details,
        buttonLabel: 'Manage models',
        inputPlaceholder: 'Choose another model to ask questions',
      };
    }

    return {
      showCard: true,
      composerDisabled: true,
      hardwareSupported: true,
      isUnsupportedHardware: false,
      isBrokenInstall: false,
      showSetupButton: true,
      title: 'Set up Summaries & Chat',
      reason: appendHistorySearchHint(
        'Set up Summaries & Chat to ask questions about your recordings.',
      ),
      buttonLabel: 'Set up Summaries & Chat',
      inputPlaceholder: 'Set up Summaries & Chat first',
    };
  }

  /** What Summaries & Chat needs, where no check of the card says it more exactly. */
  function describeSummaryHardware(platform, isStoreBuild) {
    if (platform === 'darwin') return 'Summaries & Chat needs a Mac with Apple Silicon.';
    return `Summaries & Chat needs a compatible NVIDIA graphics card (Turing or newer)${isStoreBuild ? ' and CUDA 13 Toolkit' : ''}.`;
  }

  function getEmptySummaryPlaceholderMessage({
    hasUsableModel = false,
    hardwareSupported = true,
    dismissed = false,
    transcriptMessage = '',
    platform = '',
  } = {}) {
    if (!hasUsableModel && !hardwareSupported) {
      return platform === 'darwin'
        ? 'No summary yet. Summaries need a Mac with Apple Silicon.'
        : 'No summary yet. Summaries need a compatible NVIDIA graphics card (Turing or newer).';
    }
    if (transcriptMessage) {
      return transcriptMessage;
    }
    // With a model, "Generate summary" stands right under the sentence.
    if (hasUsableModel || dismissed) {
      return 'No summary yet.';
    }
    return 'No summary yet. Set up Summaries & Chat to make one.';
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
        && diarization.cliMissingMessage;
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
          message = `Adds speaker labels to new transcripts.${detailSentence}`;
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
        title: isBrokenInstall ? 'Repair Summaries & Chat' : 'Set up Summaries & Chat',
        message: isBrokenInstall
          ? getSummarySetupMessage(summary, { platform, isStoreBuild })
          : 'Download a Summaries & Chat model to summarize recordings and ask questions about them on this device.',
        dismissible: !isBrokenInstall,
        isError: isBrokenInstall,
      };
    }

    return null;
  }

  /** Whether the speaker program worked and found nobody. Until v0.5.5 the app stored this result as an error. */
  function hasNoSpeakers(diarization) {
    return (diarization?.status === 'completed' && diarization.speakerCount === 0)
      || (diarization?.status === 'error'
        && String(diarization.error || '').trim() === 'Speaker Identification produced no usable transcription windows.');
  }

  /** True only for a transcript the app wrote with nothing below its header but the "no speech" notice. */
  function isTranscriptWithoutSpeech(markdown) {
    const { header, body, isNote } = getTranscriptHeaderHelpers().splitTranscriptHeader(markdown);
    return Boolean(header) && !isNote && ['', 'No speech transcribed.'].includes(body.trim());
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
      && parseTranscriptMarkdownSegments(transcript, speakerNames || {}, { withoutHeader: true }).some((segment) => Boolean(segment && segment.speaker)),
    );
    if (hasSpeakerNames || hasSpeakerSegments) {
      return null;
    }

    if (hasNoSpeakers(meetingDiarization)) {
      return {
        kind: 'notice',
        message: isTranscriptWithoutSpeech(transcript) ? 'No speech found.' : 'No speakers were found.',
      };
    }

    if (meetingDiarization && meetingDiarization.status === 'error') {
      const rawError = String(meetingDiarization.error || '').trim();
      const recoveryHint = diarization && diarization.status === 'ready'
        ? 'It is set up on this device now. To get speaker labels for this recording, import its audio as a new recording. Close other programs that use the GPU first.'
        : (diarization
          ? getDiarizationSetupMessage(diarization, { platform, isStoreBuild })
          : 'Open Settings to review Speaker Identification setup.');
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
        message: 'Speaker Identification failed for this recording. The transcript was saved without speaker labels.',
        details: rawError,
        actionLabel: 'Open Speaker Identification',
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

    // The set-up would change nothing for this engine.
    if (meeting.transcriptionResult?.engine === 'qwen3-asr') {
      return { kind: 'notice', message: 'Speaker names can’t be added to this transcript. Transcribe again with another model to get them.' };
    }

    if (!shouldShowSpeakerSetupPrompt({ diarization, platform, hasNvidiaGpu })) {
      return null;
    }

    return {
      kind: 'setup-hint',
      message: 'Set up Speaker Identification to label speakers in new recordings.',
      actionLabel: 'Set up Speaker Identification',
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
    summaryModelNeedsRepair,
    buildHomeAiAddonPrompt,
    buildRecordingSpeakerSetupGuidance,
    canRunAiAddonControlAction,
    cleanMarkdownText,
    hasDiarizationLocalState,
    hasSummaryBrokenInstall,
    hasSummaryLocalState,
    getDiarizationDownloadSizeLabel,
    getDiarizationHardwareRequirement,
    describeFeatureReason,
    getDiarizationSetupMessage,
    getEmptySummaryPlaceholderMessage,
    getSummaryActionControlState,
    getSummaryGenerationButtonView,
    getSummarySetupMessage,
    getUnsupportedAiAddonFootprintRows,
    isSummaryHardwareEligible,
    isTranscriptWithoutSpeech,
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
