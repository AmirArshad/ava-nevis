(function attachTranscriptionEngineHelpers(root) {
  const helpers = buildTranscriptionEngineHelpers();

  if (typeof module === 'object' && module.exports) {
    module.exports = helpers;
  }
  root.transcriptionEngineHelpers = helpers;

  function buildTranscriptionEngineHelpers() {
    'use strict';

    const ENGINE_NAMES = Object.freeze(['whisper', 'parakeet']);
    // Decision T1 (H-1): Parakeet v3 is the only engine for new work. Saved
    // Whisper preferences stay readable but no longer select the engine.
    const ACTIVE_ENGINE = 'parakeet';
    // Decision T2 (H-2): Parakeet v3's 25 languages plus Auto-detect. This list
    // must match PARAKEET_SUPPORTED_LANGUAGES in
    // src/main/transcription-engine-catalog.js (tests/js pins them together).
    const AUTO_DETECT_LANGUAGE = 'auto';
    const PARAKEET_LANGUAGE_NAMES = Object.freeze({
      bg: 'Bulgarian',
      hr: 'Croatian',
      cs: 'Czech',
      da: 'Danish',
      nl: 'Dutch',
      en: 'English',
      et: 'Estonian',
      fi: 'Finnish',
      fr: 'French',
      de: 'German',
      el: 'Greek',
      hu: 'Hungarian',
      it: 'Italian',
      lv: 'Latvian',
      lt: 'Lithuanian',
      mt: 'Maltese',
      pl: 'Polish',
      pt: 'Portuguese',
      ro: 'Romanian',
      sk: 'Slovak',
      sl: 'Slovenian',
      es: 'Spanish',
      sv: 'Swedish',
      ru: 'Russian',
      uk: 'Ukrainian',
    });
    const PARAKEET_SUPPORTED_LANGUAGES = Object.freeze(Object.keys(PARAKEET_LANGUAGE_NAMES));
    // Names for languages saved by older versions that Parakeet v3 cannot transcribe.
    const RETIRED_LANGUAGE_NAMES = Object.freeze({
      zh: 'Chinese',
      ja: 'Japanese',
      pa: 'Panjabi',
      hi: 'Hindi',
      ko: 'Korean',
      fa: 'Persian',
    });
    const ACTIVE_SETUP_STATES = new Set([
      'downloading',
      'verifying',
      'waiting-for-validation',
      'validating',
    ]);

    function sanitizeParakeetPreference(value) {
      if (!value || typeof value !== 'object') return null;
      const adapterId = typeof value.adapterId === 'string' && value.adapterId.trim()
        ? value.adapterId.trim()
        : '';
      const device = typeof value.device === 'string' && value.device.trim()
        ? value.device.trim().toLowerCase()
        : '';
      if (!adapterId && !device) return null;
      return {
        ...(adapterId ? { adapterId } : {}),
        ...(device ? { device } : {}),
      };
    }

    function normalizeTranscriptionEnginePreferences(savedSettings = {}) {
      const settings = savedSettings && typeof savedSettings === 'object' ? savedSettings : {};
      // Legacy Whisper fields stay readable in saved settings; they no longer
      // select an engine or a model (Whisper was removed in H-3).
      const migrated = fallbackMigration(settings);
      const whisperSource = settings.whisper && typeof settings.whisper === 'object'
        ? settings.whisper
        : settings;
      const rawLanguage = String(whisperSource.language == null ? '' : whisperSource.language)
        .trim()
        .toLowerCase();
      const normalizedParakeet = sanitizeParakeetPreference(settings.parakeet);
      const languagePreference = resolveTranscriptionLanguagePreference(settings);
      const preferences = {
        schemaVersion: 1,
        activeEngine: ACTIVE_ENGINE,
        transcriptionLanguage: languagePreference.language,
        whisper: {
          // Keep a retired value durable instead of treating an empty saved
          // value as a fresh default.
          language: migrated.requiresChoice && rawLanguage
            ? rawLanguage
            : (migrated.whisper?.language == null ? 'en' : migrated.whisper.language),
          modelSize: migrated.whisper?.modelSize == null ? 'small' : migrated.whisper.modelSize,
        },
        ...(normalizedParakeet ? { parakeet: normalizedParakeet } : {}),
      };
      const alreadyVersioned = Number(settings.schemaVersion) === 1
        && settings.whisper
        && typeof settings.whisper === 'object';
      const shouldPersist = !alreadyVersioned
        || Boolean(migrated.whisperMigrated)
        || settings.activeEngine !== ACTIVE_ENGINE
        || settings.whisper.language !== preferences.whisper.language
        || settings.whisper.modelSize !== preferences.whisper.modelSize
        || languagePreference.shouldPersist;

      return {
        preferences,
        shouldPersist,
        languageMigrated: languagePreference.migrated,
        previousLanguage: languagePreference.previousLanguage,
        requiresChoice: Boolean(migrated.requiresChoice),
        normalizedLarge: Boolean(migrated.normalizedLarge),
        whisperMigrated: Boolean(migrated.whisperMigrated),
      };
    }

    function fallbackMigration(settings) {
      const versioned = Number(settings.schemaVersion) === 1
        && settings.whisper && typeof settings.whisper === 'object';
      const source = versioned ? settings.whisper : settings;
      const rawModel = String(source.modelSize || source.model || '').trim().toLowerCase();
      // Whisper is retired; preserve any legacy saved modelSize verbatim so
      // startup does not rewrite settings (e.g., large-v3) unnecessarily.
      const modelSize = rawModel || 'small';
      return {
        activeEngine: versioned && settings.activeEngine === 'parakeet' ? 'parakeet' : 'whisper',
        whisper: {
          language: String(source.language || 'en').trim().toLowerCase(),
          modelSize,
        },
        requiresChoice: false,
        normalizedLarge: false,
        whisperMigrated: false,
      };
    }

    function updateTranscriptionEnginePreferences(current = {}, updates = {}) {
      const activeEngine = ACTIVE_ENGINE;
      const currentWhisper = current.whisper && typeof current.whisper === 'object'
        ? current.whisper
        : {};
      const updateWhisper = updates.whisper && typeof updates.whisper === 'object'
        ? updates.whisper
        : {};
      const nextParakeet = Object.prototype.hasOwnProperty.call(updates, 'parakeet')
        ? sanitizeParakeetPreference(updates.parakeet)
        : sanitizeParakeetPreference(current.parakeet);
      const requestedLanguage = Object.prototype.hasOwnProperty.call(updates, 'transcriptionLanguage')
        ? normalizeTranscriptionLanguage(updates.transcriptionLanguage)
        : null;
      const currentLanguage = normalizeTranscriptionLanguage(current.transcriptionLanguage);
      let transcriptionLanguage = AUTO_DETECT_LANGUAGE;
      if (requestedLanguage !== null) {
        transcriptionLanguage = requestedLanguage && isSupportedTranscriptionLanguage(requestedLanguage)
          ? requestedLanguage
          : AUTO_DETECT_LANGUAGE;
      } else if (currentLanguage && isSupportedTranscriptionLanguage(currentLanguage)) {
        transcriptionLanguage = currentLanguage;
      }
      return {
        schemaVersion: 1,
        activeEngine,
        transcriptionLanguage,
        whisper: {
          language: updateWhisper.language == null
            ? (currentWhisper.language == null ? 'en' : String(currentWhisper.language))
            : String(updateWhisper.language),
          modelSize: updateWhisper.modelSize == null
            ? (currentWhisper.modelSize == null ? 'small' : String(currentWhisper.modelSize))
            : String(updateWhisper.modelSize),
        },
        ...(nextParakeet ? { parakeet: nextParakeet } : {}),
      };
    }

    function snapshotTranscriptionSelection(preferences = {}) {
      // New work is always Parakeet v3 with the saved language (Auto-detect by
      // default; main validates it). Main picks the GPU adapter only when its
      // runtime is ready, unless a saved adapter or device names one explicitly.
      const parakeet = preferences.parakeet && typeof preferences.parakeet === 'object'
        ? preferences.parakeet
        : {};
      const language = normalizeTranscriptionLanguage(preferences.transcriptionLanguage);
      return {
        engine: 'parakeet',
        language: isSupportedTranscriptionLanguage(language) && language ? language : AUTO_DETECT_LANGUAGE,
        ...(parakeet.adapterId ? { adapterId: String(parakeet.adapterId) } : {}),
        ...(parakeet.device ? { device: String(parakeet.device) } : {}),
      };
    }

    function buildOrdinaryRetryOptions(meetingId) {
      return { meetingId: String(meetingId || '').trim() };
    }

    function normalizeTranscriptionLanguage(value) {
      return String(value == null ? '' : value).trim().toLowerCase();
    }

    // '' is accepted like main does: an empty stored language means Auto-detect.
    function isSupportedTranscriptionLanguage(value) {
      const language = normalizeTranscriptionLanguage(value);
      return language === ''
        || language === AUTO_DETECT_LANGUAGE
        || PARAKEET_SUPPORTED_LANGUAGES.includes(language);
    }

    let languageDisplayNames = null;
    function lookupDisplayLanguageName(code) {
      if (typeof Intl === 'undefined' || typeof Intl.DisplayNames !== 'function') {
        return '';
      }
      try {
        if (!languageDisplayNames) {
          languageDisplayNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
        }
        return languageDisplayNames.of(code) || '';
      } catch (_error) {
        return '';
      }
    }

    function getTranscriptionLanguageLabel(value) {
      const language = normalizeTranscriptionLanguage(value);
      if (!language || language === AUTO_DETECT_LANGUAGE) return 'Auto-detect';
      return PARAKEET_LANGUAGE_NAMES[language]
        || RETIRED_LANGUAGE_NAMES[language]
        || lookupDisplayLanguageName(language)
        || language.toUpperCase();
    }

    // One picker for recording defaults, import and Settings.
    function buildTranscriptionLanguageOptions() {
      const languages = PARAKEET_SUPPORTED_LANGUAGES
        .map((code) => ({ value: code, label: PARAKEET_LANGUAGE_NAMES[code] }))
        .sort((left, right) => left.label.localeCompare(right.label, 'en'));
      return [{ value: AUTO_DETECT_LANGUAGE, label: 'Auto-detect' }, ...languages];
    }

    // Reads the saved language preference. A missing preference is derived
    // once from the legacy Whisper language; a language Parakeet v3 cannot
    // transcribe becomes Auto-detect. Only transcriptionLanguage is written;
    // the legacy Whisper fields are left as they are.
    function resolveTranscriptionLanguagePreference(savedSettings = {}) {
      const settings = savedSettings && typeof savedSettings === 'object' ? savedSettings : {};
      const hasSaved = Object.prototype.hasOwnProperty.call(settings, 'transcriptionLanguage')
        && settings.transcriptionLanguage != null;
      let source;
      if (hasSaved) {
        source = settings.transcriptionLanguage;
      } else if (settings.whisper && typeof settings.whisper === 'object') {
        source = settings.whisper.language;
      } else {
        source = settings.language;
      }
      const raw = normalizeTranscriptionLanguage(source);
      const supported = Boolean(raw) && isSupportedTranscriptionLanguage(raw);
      const language = supported ? raw : AUTO_DETECT_LANGUAGE;
      return {
        language,
        shouldPersist: !hasSaved || settings.transcriptionLanguage !== language,
        migrated: Boolean(raw) && !supported,
        previousLanguage: Boolean(raw) && !supported ? raw : null,
      };
    }

    function unsupportedLanguageReason(language) {
      return `Parakeet v3 can't transcribe ${getTranscriptionLanguageLabel(language)}, the language saved with this recording. It supports 25 European languages. Existing transcripts stay readable, searchable and exportable.`;
    }

    // Mirrors main's Retry and startup-resume rule: a saved Parakeet request is
    // reused as is; otherwise the saved request language (or the recording
    // language) must be one Parakeet v3 can transcribe.
    function resolveTranscriptionRetryAvailability(meeting) {
      if (!meeting || typeof meeting !== 'object') {
        return { available: false, code: null, reason: '' };
      }
      const request = meeting.transcriptionRequest && typeof meeting.transcriptionRequest === 'object'
        ? meeting.transcriptionRequest
        : null;
      if (request && normalizeTranscriptionLanguage(request.engine) === 'parakeet') {
        const requestLanguage = normalizeTranscriptionLanguage(request.language);
        if (!isSupportedTranscriptionLanguage(requestLanguage)) {
          return {
            available: false,
            code: 'PARAKEET_UNSUPPORTED_LANGUAGE',
            reason: unsupportedLanguageReason(requestLanguage),
            language: requestLanguage,
          };
        }
        return { available: true, code: null, reason: '', language: requestLanguage };
      }
      const language = normalizeTranscriptionLanguage((request && request.language) || meeting.language || '');
      if (isSupportedTranscriptionLanguage(language)) {
        return { available: true, code: null, reason: '', language };
      }
      return {
        available: false,
        code: 'PARAKEET_UNSUPPORTED_LANGUAGE',
        reason: unsupportedLanguageReason(language),
        language,
      };
    }

    function describeDevice(device) {
      if (device === 'cpu') return 'CPU (int8)';
      if (device === 'cuda') return 'NVIDIA GPU (CUDA, fp32)';
      if (device === 'metal') return 'Apple Silicon GPU (Metal)';
      return '';
    }

    function buildSetupCancellationOptions(operationId) {
      return { operationId: operationId || null };
    }

    function buildParakeetGpuGuidance({
      platform = '',
      arch = '',
      isStoreBuild = false,
      gpuInfo = null,
      cudaInfo = null,
      systemCuda = null,
    } = {}) {
      let gpuStatus = root.gpuStatusHelpers || null;
      if (!gpuStatus && typeof require === 'function') {
        try {
          gpuStatus = require('./gpu-status-helpers');
        } catch (_error) {
          gpuStatus = null;
        }
      }
      if (!gpuStatus || typeof gpuStatus.buildBackendGpuGuidance !== 'function') {
        return null;
      }
      return gpuStatus.buildBackendGpuGuidance({
        backend: 'parakeet',
        platform,
        arch,
        isStoreBuild,
        gpuInfo,
        cudaInfo,
        systemCuda,
      });
    }

    function buildParakeetSettingsView({
      status = null,
      operation = null,
      progress = null,
      error = null,
      formatBytes = formatBytesFallback,
      isStoreBuild = false,
      platform = '',
      arch = '',
      gpuInfo = null,
      cudaInfo = null,
      systemCuda = null,
    } = {}) {
      const sourceStatus = status && typeof status === 'object' ? status : {};
      const runtimeBundled = Boolean(
        isStoreBuild === true
        || sourceStatus.bundledRuntime === true
        || sourceStatus.runtimeBundled === true,
      );
      const phase = String(progress && progress.phase || '').toLowerCase();
      let state = String(sourceStatus.status || 'checking').toLowerCase();

      if (operation === 'remove' || operation === 'removing') {
        state = 'removing';
      } else if (operation === 'validate' || operation === 'validating') {
        state = 'validating';
      } else if (ACTIVE_SETUP_STATES.has(phase)) {
        state = phase;
      } else if ((operation === 'install' || operation === 'repair') && !phase) {
        state = 'downloading';
      }

      const isCpuMode = sourceStatus.device === 'cpu';
      const labels = {
        checking: 'Checking',
        unsupported: 'Unsupported',
        'device-unavailable': isCpuMode ? 'CPU unavailable' : 'GPU unavailable',
        'not-installed': 'Not set up',
        downloading: 'Downloading',
        verifying: 'Verifying',
        'waiting-for-validation': 'Waiting for AI work',
        validating: isCpuMode ? 'Testing CPU' : 'Testing GPU',
        ready: 'Ready',
        'repair-required': 'Repair required',
        removing: 'Removing',
      };
      const readyModeLabel = sourceStatus.device === 'cpu'
        ? 'Ready (CPU int8). Auto-detects 25 European languages.'
        : (sourceStatus.device === 'metal'
          ? 'Ready (Apple Silicon). Auto-detects 25 European languages.'
          : (sourceStatus.device === 'cuda'
            ? 'Ready (CUDA). Auto-detects 25 European languages.'
            : 'Ready. Auto-detects 25 European languages.'));
      const statusTexts = {
        checking: 'Checking Parakeet…',
        unsupported: sourceStatus.message || 'Parakeet is not supported on this system.',
        'device-unavailable': isCpuMode
          ? 'CPU runtime unavailable. Recheck or repair Parakeet to use it.'
          : 'Compatible GPU not found. Recheck or repair Parakeet to use it.',
        'not-installed': runtimeBundled
          ? 'Download the Parakeet v3 model to use it on this device.'
          : (isCpuMode
            ? 'Download the Parakeet v3 CPU (int8) model and runtime to use it on this device.'
            : 'Download the Parakeet v3 model and runtime to use it on this device.'),
        downloading: runtimeBundled
          ? 'Downloading Parakeet v3 model…'
          : 'Downloading Parakeet v3 model and runtime…',
        verifying: 'Verifying downloaded files…',
        'waiting-for-validation': 'Waiting for current transcription or AI work to finish…',
        validating: isCpuMode
          ? 'Testing Parakeet v3 on your CPU…'
          : 'Testing Parakeet v3 on your GPU…',
        ready: readyModeLabel,
        'repair-required': sourceStatus.message || (runtimeBundled
          ? 'Parakeet model files are missing or damaged. Run Repair to re-download the model.'
          : 'Parakeet files are missing or damaged. Run Repair to reinstall them.'),
        removing: 'Removing Parakeet…',
      };
      if (!Object.hasOwn(statusTexts, state)) {
        state = 'unknown';
      }

      const actions = [];
      if (state === 'device-unavailable') {
        actions.push('recheck');
        if (sourceStatus.installed) actions.push('repair', 'remove');
      } else if (state === 'not-installed') {
        actions.push('setup');
      } else if (ACTIVE_SETUP_STATES.has(state)) {
        actions.push('cancel');
      } else if (state === 'ready') {
        actions.push('validate', 'repair', 'remove');
      } else if (state === 'repair-required') {
        actions.push('repair', 'remove');
      } else if (state === 'unknown') {
        actions.push('recheck');
      }

      const downloadedBytes = Number(progress && progress.downloadedBytes);
      const totalBytes = Number(progress && progress.totalBytes);
      const hasDownloaded = progress && progress.downloadedBytes != null && progress.downloadedBytes !== ''
        && Number.isFinite(downloadedBytes) && downloadedBytes >= 0;
      const hasTotal = progress && progress.totalBytes != null && progress.totalBytes !== ''
        && Number.isFinite(totalBytes) && totalBytes > 0;
      const hasDownloadProgress = state === 'downloading'
        && hasDownloaded
        && hasTotal;
      const explicitPercent = progress && progress.percent != null && progress.percent !== ''
        && Number.isFinite(Number(progress.percent))
        ? Math.max(0, Math.min(100, Math.round(Number(progress.percent))))
        : null;
      const progressPercent = hasDownloadProgress
        ? Math.max(0, Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)))
        : (state === 'downloading' ? explicitPercent : null);
      const speedBytesPerSec = Number(progress && progress.speedBytesPerSec);
      const etaSeconds = Number(progress && progress.etaSeconds);
      const hasSpeed = progress && progress.speedBytesPerSec != null && progress.speedBytesPerSec !== ''
        && Number.isFinite(speedBytesPerSec) && speedBytesPerSec > 0;
      const hasEta = progress && progress.etaSeconds != null && progress.etaSeconds !== ''
        && Number.isFinite(etaSeconds) && etaSeconds >= 0;
      let progressText = statusTexts[state] || 'Could not check Parakeet. Recheck its status.';
      if (state === 'downloading' && (hasSpeed || hasEta || (hasDownloaded && !hasTotal))) {
        const stats = formatParakeetTransferStats({
          downloadedBytes: hasDownloaded ? downloadedBytes : null,
          totalBytes: hasTotal ? totalBytes : null,
          speedBytesPerSec: hasSpeed ? speedBytesPerSec : null,
          etaSeconds: hasEta ? etaSeconds : null,
        });
        if (stats) {
          progressText = progressPercent != null ? `${stats} (${progressPercent}%)` : stats;
        }
      } else if (hasDownloadProgress) {
        progressText = `${formatBytes(downloadedBytes)} of ${formatBytes(totalBytes)} downloaded (${progressPercent}%)`;
      }
      // Parakeet v3 is the only engine (T1), so any settled state other than
      // ready means new recordings cannot be transcribed yet.
      const activeUnavailable = state !== 'ready'
        && state !== 'checking'
        && !ACTIVE_SETUP_STATES.has(state)
        && state !== 'removing';
      const runsOn = describeDevice(sourceStatus.device);
      const storageBytes = Number(sourceStatus.storageBytes);
      const hasStorage = sourceStatus.storageBytes != null && sourceStatus.storageBytes !== ''
        && Number.isFinite(storageBytes) && storageBytes >= 0;
      const storageText = hasStorage
        ? (storageBytes > 0 ? `${formatBytes(storageBytes)} on this device` : 'Nothing downloaded yet')
        : '';
      const setupClarityText = buildParakeetSetupClarityText({
        state,
        status: sourceStatus,
        runtimeBundled,
        formatBytes,
      });

      const legacyV2Installed = Boolean(sourceStatus.legacyV2Installed);
      const legacyV2Bytes = Number.isFinite(Number(sourceStatus.legacyV2Bytes))
        ? Math.max(0, Number(sourceStatus.legacyV2Bytes))
        : 0;
      const legacyV2Notice = legacyV2Installed
        ? `Legacy Parakeet v2 files (${formatBytes(legacyV2Bytes)}) are still on disk and will be cleaned up automatically after upgrading to Parakeet v3 or removing Parakeet.`
        : '';

      const gpuGuidance = (platform && (state === 'device-unavailable' || state === 'unsupported'))
        ? buildParakeetGpuGuidance({
          platform,
          arch,
          isStoreBuild,
          gpuInfo,
          cudaInfo,
          systemCuda,
        })
        : null;

      return {
        state,
        statusLabel: labels[state] || 'Unavailable',
        statusText: error && state === 'unknown'
          ? String(error.message || error)
          : (statusTexts[state] || 'Could not check Parakeet. Recheck its status.'),
        progressText,
        progressPercent,
        downloadBytes: Number.isFinite(Number(sourceStatus.downloadBytes))
          ? Number(sourceStatus.downloadBytes)
          : null,
        requiredFreeBytes: resolveParakeetRequiredFreeBytes(sourceStatus),
        setupClarityText,
        runtimeBundled,
        runsOn,
        storageText,
        activeUnavailable,
        legacyV2Installed,
        legacyV2Bytes,
        legacyV2Notice,
        gpuGuidance,
        actions,
      };
    }

    function resolveParakeetRequiredFreeBytes(status = {}) {
      const candidate = status && (status.requiredFreeBytes ?? status.peakFreeBytes ?? status.diskSpaceBytes);
      if (candidate == null || candidate === '') return null;
      const num = Number(candidate);
      return Number.isFinite(num) && num > 0 ? num : null;
    }

    function formatParakeetTransferStats(stats) {
      if (root.aiAddonUiHelpers && typeof root.aiAddonUiHelpers.formatTransferStats === 'function') {
        return root.aiAddonUiHelpers.formatTransferStats(stats);
      }
      const downloaded = Number(stats && stats.downloadedBytes);
      const total = Number(stats && stats.totalBytes);
      const hasDownloaded = stats && stats.downloadedBytes != null && Number.isFinite(downloaded) && downloaded >= 0;
      const hasTotal = stats && stats.totalBytes != null && Number.isFinite(total) && total > 0;
      if (!hasDownloaded && !hasTotal) return '';
      const fmtCompact = (value) => {
        const bytes = Math.max(0, Number(value) || 0);
        if (bytes < 1024) return `${Math.round(bytes)} B`;
        if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
        if (bytes < 1024 * 1024 * 1024) {
          const mb = bytes / (1024 * 1024);
          return mb < 10 ? `${mb.toFixed(1)} MB` : `${Math.round(mb)} MB`;
        }
        return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
      };
      const parts = [
        hasTotal ? `${fmtCompact(hasDownloaded ? downloaded : 0)} / ${fmtCompact(total)}` : fmtCompact(downloaded),
      ];
      const speed = Number(stats && stats.speedBytesPerSec);
      if (Number.isFinite(speed) && speed > 0) {
        if (speed < 1024) parts.push(`${Math.round(speed)} B/s`);
        else if (speed < 1024 * 1024) parts.push(`${Math.round(speed / 1024)} KB/s`);
        else if (speed < 1024 * 1024 * 1024) parts.push(`${(speed / (1024 * 1024)).toFixed(1)} MB/s`);
        else parts.push(`${(speed / (1024 * 1024 * 1024)).toFixed(2)} GB/s`);
      }
      const eta = Number(stats && stats.etaSeconds);
      if (hasTotal && stats && stats.etaSeconds != null && Number.isFinite(eta) && eta >= 0) {
        if (eta < 1) parts.push('< 1s left');
        else {
          const totalSec = Math.round(eta);
          const h = Math.floor(totalSec / 3600);
          const m = Math.floor((totalSec % 3600) / 60);
          const s = totalSec % 60;
          if (h > 0) parts.push(m > 0 ? `${h}h ${m}m left` : `${h}h left`);
          else if (m > 0) parts.push(s > 0 ? `${m}m ${s}s left` : `${m}m left`);
          else parts.push(`${s}s left`);
        }
      }
      return parts.join(' · ');
    }

    function buildParakeetSetupClarityText({
      state = 'checking',
      status = null,
      runtimeBundled = false,
      formatBytes = formatBytesFallback,
    } = {}) {
      const sourceStatus = status && typeof status === 'object' ? status : {};
      const requiredFreeBytes = resolveParakeetRequiredFreeBytes(sourceStatus);
      const diskNote = requiredFreeBytes != null
        ? `Requires about ${formatBytes(requiredFreeBytes)} free disk space. `
        : '';

      if (ACTIVE_SETUP_STATES.has(state)) {
        return 'Runs locally on this device — no cloud upload. Cancel stops setup and cleans up partial files without affecting saved recordings or any prior Ready install.';
      }
      if (state === 'not-installed' || state === 'repair-required') {
        const isCpuMode = sourceStatus.device === 'cpu';
        const scope = runtimeBundled
          ? 'model files'
          : (isCpuMode ? 'CPU (int8) model and runtime files' : 'model and runtime files');
        return `${diskNote}Downloads ${scope} to this device and runs locally with no cloud upload. You can cancel or retry at any time; saved recordings and any prior Ready install stay untouched.`;
      }
      if (state === 'ready') {
        return 'Runs locally on this device with no cloud upload. Existing recordings stay in History.';
      }
      return '';
    }

    function getParakeetDownloadConsentMessage({
      status = null,
      runtimeBundled = false,
      formatBytes = formatBytesFallback,
    } = {}) {
      const sourceStatus = status && typeof status === 'object' ? status : {};
      const downloadBytes = Number.isFinite(Number(sourceStatus.downloadBytes)) && Number(sourceStatus.downloadBytes) > 0
        ? Number(sourceStatus.downloadBytes)
        : null;
      const requiredFreeBytes = resolveParakeetRequiredFreeBytes(sourceStatus);
      const isCpuMode = sourceStatus.device === 'cpu';
      const lines = [
        runtimeBundled
          ? 'Download the Parakeet v3 model to this device?'
          : (isCpuMode
            ? 'Download the Parakeet v3 CPU (int8) model and runtime to this device?'
            : 'Download the Parakeet v3 model and runtime to this device?'),
        '',
      ];
      if (downloadBytes != null) {
        lines.push(
          runtimeBundled
            ? `Model download: ${formatBytes(downloadBytes)} (runtime included with app)`
            : `Model and runtime download: ${formatBytes(downloadBytes)}`,
        );
      }
      if (requiredFreeBytes != null) {
        lines.push(`Free disk space needed: ${formatBytes(requiredFreeBytes)}`);
      }
      if (sourceStatus.legacyV2Installed) {
        lines.push('Legacy Parakeet v2 model files will be cleaned up automatically after v3 is activated.');
      }
      lines.push('Auto-detects 25 European languages locally on this device — no account or cloud upload.');
      lines.push('You can cancel or retry at any time. Existing recordings and any prior Ready install remain untouched.');
      return lines.join('\n');
    }

    function formatBytesFallback(value) {
      const bytes = Math.max(0, Number(value) || 0);
      if (bytes < 1024) return `${bytes} B`;
      if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }

    return {
      ENGINE_NAMES,
      AUTO_DETECT_LANGUAGE,
      PARAKEET_SUPPORTED_LANGUAGES,
      normalizeTranscriptionEnginePreferences,
      updateTranscriptionEnginePreferences,
      snapshotTranscriptionSelection,
      normalizeTranscriptionLanguage,
      isSupportedTranscriptionLanguage,
      getTranscriptionLanguageLabel,
      buildTranscriptionLanguageOptions,
      resolveTranscriptionLanguagePreference,
      resolveTranscriptionRetryAvailability,
      buildOrdinaryRetryOptions,
      buildSetupCancellationOptions,
      buildParakeetGpuGuidance,
      buildParakeetSettingsView,
      buildParakeetSetupClarityText,
      getParakeetDownloadConsentMessage,
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
