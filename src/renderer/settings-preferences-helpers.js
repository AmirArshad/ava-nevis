(function initSettingsPreferencesHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(() => require('./formatters'), () => require('./language-model-helpers'));
    return;
  }

  root.settingsPreferencesHelpers = factory(() => root.formatters, () => root.languageModelHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildSettingsPreferencesHelpers(getFormatters, getLanguageModels) {
  'use strict';

  const ONBOARDING_VERSION = 1;

  const VALID_CAPTURE_MODES = Object.freeze([
    'mic-and-desktop',
    'mic-only',
    'desktop-only',
  ]);

  const VALID_DEFAULT_EXPORT_FORMATS = Object.freeze([
    'md',
    'txt',
    'json',
    'srt',
    'vtt',
  ]);

  const VALID_WHISPER_MODELS = Object.freeze([
    'small',
    'medium',
    'large-v3',
  ]);

  const DEFAULT_SETTINGS_PREFERENCES = Object.freeze({
    defaultCaptureMode: 'mic-and-desktop',
    language: 'en',
    model: 'small',
    defaultExportFormat: 'md',
    exportIncludeTimestamps: true,
    exportIncludeSpeakers: true,
    // Same as the recording. Any other value is a language code.
    summaryLanguage: 'recording',
  });

  const SENSITIVE_OR_PATH_KEY_RE = /(?:token|secret|password|passwd|credential|auth|apikey|api_key|path|dir|directory|folder|filepath|file_path|filename|file_name|home|appdata|userdata)/i;

  const LANGUAGE_CODE_RE = /^[a-z]{2,3}$/;
  // A recording can also be in a language with its script, such as `sr-Latn`.
  const RECORDING_LANGUAGE_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?$/;

  function normalizeCaptureModePreference(value) {
    const normalized = String(value == null ? '' : value).trim().toLowerCase();
    if (normalized === 'mic+desktop' || normalized === 'mic_and_desktop') {
      return 'mic-and-desktop';
    }
    if (VALID_CAPTURE_MODES.includes(normalized)) {
      return normalized;
    }
    return DEFAULT_SETTINGS_PREFERENCES.defaultCaptureMode;
  }

  function normalizeExportFormatPreference(value) {
    const normalized = String(value == null ? '' : value).trim().toLowerCase().replace(/^\./, '');
    if (VALID_DEFAULT_EXPORT_FORMATS.includes(normalized)) {
      return normalized;
    }
    return DEFAULT_SETTINGS_PREFERENCES.defaultExportFormat;
  }

  function normalizeModelPreference(value) {
    const normalized = String(value == null ? '' : value).trim().toLowerCase();
    if (VALID_WHISPER_MODELS.includes(normalized)) {
      return normalized;
    }
    if (normalized === 'large') {
      return 'large-v3';
    }
    return DEFAULT_SETTINGS_PREFERENCES.model;
  }

  function normalizeLanguagePreference(value) {
    const normalized = String(value == null ? '' : value).trim().toLowerCase();
    return normalized || DEFAULT_SETTINGS_PREFERENCES.language;
  }

  function normalizeSummaryLanguagePreference(value) {
    const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return LANGUAGE_CODE_RE.test(normalized) ? normalized : DEFAULT_SETTINGS_PREFERENCES.summaryLanguage;
  }

  // "Your languages". A missing list was never filled in; an empty one was emptied by the user.
  function normalizeRecordingLanguagesPreference(value) {
    if (!Array.isArray(value)) return undefined;
    const codes = value.map((code) => (typeof code === 'string' ? getLanguageModels().normalizeLanguageCode(code) : ''));
    return [...new Set(codes)].filter((code) => RECORDING_LANGUAGE_RE.test(code));
  }

  function normalizeBooleanPreference(value, fallback) {
    if (typeof value === 'boolean') {
      return value;
    }
    return fallback;
  }

  function normalizeOnboardingVersionPreference(value) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
      return value;
    }
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      const parsed = Number(value.trim());
      if (Number.isInteger(parsed) && parsed >= 0) {
        return parsed;
      }
    }
    return 0;
  }

  function normalizeSettingsPreferences(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const whisperSource = source.whisper && typeof source.whisper === 'object' ? source.whisper : null;

    const rawLanguage = source.transcriptionLanguage != null
      ? source.transcriptionLanguage
      : (source.language != null
        ? source.language
        : (whisperSource && whisperSource.language != null ? whisperSource.language : DEFAULT_SETTINGS_PREFERENCES.language));

    const rawModel = source.model != null
      ? source.model
      : (source.modelSize != null
        ? source.modelSize
        : (whisperSource && whisperSource.modelSize != null ? whisperSource.modelSize : DEFAULT_SETTINGS_PREFERENCES.model));

    const { recordingLanguages: rawRecordingLanguages, ...otherSettings } = source;
    const recordingLanguages = normalizeRecordingLanguagesPreference(rawRecordingLanguages);

    return {
      ...otherSettings,
      ...(recordingLanguages ? { recordingLanguages } : {}),
      summaryLanguage: normalizeSummaryLanguagePreference(source.summaryLanguage),
      defaultCaptureMode: normalizeCaptureModePreference(source.defaultCaptureMode),
      language: normalizeLanguagePreference(rawLanguage),
      model: normalizeModelPreference(rawModel),
      defaultExportFormat: normalizeExportFormatPreference(source.defaultExportFormat),
      exportIncludeTimestamps: normalizeBooleanPreference(
        source.exportIncludeTimestamps,
        DEFAULT_SETTINGS_PREFERENCES.exportIncludeTimestamps,
      ),
      exportIncludeSpeakers: normalizeBooleanPreference(
        source.exportIncludeSpeakers,
        DEFAULT_SETTINGS_PREFERENCES.exportIncludeSpeakers,
      ),
      onboardingCompleted: normalizeBooleanPreference(source.onboardingCompleted, false),
      onboardingVersion: normalizeOnboardingVersionPreference(source.onboardingVersion),
      recordingReminderSeen: normalizeBooleanPreference(source.recordingReminderSeen, false),
    };
  }

  function stripSensitiveAndPathFields(value, depth = 0) {
    if (depth > 6 || value == null) {
      return value;
    }
    if (Array.isArray(value)) {
      return value
        .map((item) => stripSensitiveAndPathFields(item, depth + 1))
        .filter((item) => item !== undefined);
    }
    if (typeof value !== 'object') {
      return value;
    }
    const clean = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_OR_PATH_KEY_RE.test(key)) {
        continue;
      }
      if (entry === undefined) {
        continue;
      }
      const cleanedEntry = stripSensitiveAndPathFields(entry, depth + 1);
      if (cleanedEntry !== undefined) {
        clean[key] = cleanedEntry;
      }
    }
    return clean;
  }

  function buildPortableSettingsSnapshot(rawSettings) {
    const normalized = normalizeSettingsPreferences(rawSettings);
    const cleaned = stripSensitiveAndPathFields(normalized);
    // Strip machine-local audio device IDs and what this user has already been shown; keep portable user preferences.
    delete cleaned.micId;
    delete cleaned.desktopId;
    delete cleaned.micDevice;
    delete cleaned.desktopDevice;
    delete cleaned.onboardingCompleted;
    delete cleaned.onboardingVersion;
    delete cleaned.onboardingOpenStep;
    delete cleaned.onboardingDownloadStarted;
    delete cleaned.lastAppVersion;
    delete cleaned.modelUpdateReview;
    delete cleaned.modelUpdateRemovals;
    delete cleaned.startedDownloads;
    delete cleaned.recordingReminderSeen;
    delete cleaned.savedFileGoneTold;
    delete cleaned.libraryCopyNoteSeen;
    return {
      ...cleaned,
      defaultCaptureMode: normalized.defaultCaptureMode,
      language: normalized.language,
      model: normalized.model,
      defaultExportFormat: normalized.defaultExportFormat,
      exportIncludeTimestamps: normalized.exportIncludeTimestamps,
      exportIncludeSpeakers: normalized.exportIncludeSpeakers,
    };
  }

  function formatStorageBytes(bytes) {
    return Number(bytes) > 0 ? getFormatters().formatBytes(bytes) : '0 B';
  }

  function readUsageBytes(entry) {
    if (typeof entry === 'number') {
      return Number.isFinite(entry) && entry > 0 ? entry : 0;
    }
    if (entry && typeof entry === 'object' && entry.bytes != null) {
      const value = Number(entry.bytes);
      return Number.isFinite(value) && value > 0 ? value : 0;
    }
    return 0;
  }

  function buildStorageBreakdownRows(usage) {
    const source = usage && typeof usage === 'object' ? usage : {};
    const definitions = [
      {
        id: 'recordings',
        label: 'Recordings',
        description: 'Audio, transcripts, summaries, and speaker data',
      },
      {
        id: 'chat',
        label: 'Chat history',
        description: 'Chats and their sources',
      },
      {
        id: 'searchIndex',
        label: 'Search index',
        description: 'Rebuilt automatically',
      },
      {
        id: 'aiModels',
        label: 'AI models & runtimes',
        description: 'Downloaded Parakeet v3, Speaker Identification, and Summaries & Chat models',
      },
      {
        id: 'startCopy',
        label: 'Faster transcription start',
        description: 'A second copy of the speech model, prepared for this computer so that transcriptions start sooner. AvaNevis deletes it when it no longer helps, or when you remove the model.',
        isHiddenWhenEmpty: true,
      },
      {
        id: 'transientCaches',
        label: 'Temporary files',
        description: 'Leftover download and working files, safe to clear',
      },
    ];

    return definitions.map((def) => {
      const bytes = readUsageBytes(source[def.id]);
      return {
        id: def.id,
        label: def.label,
        description: def.description,
        isHidden: Boolean(def.isHiddenWhenEmpty) && bytes === 0,
        bytes,
        formattedBytes: formatStorageBytes(bytes),
      };
    });
  }

  // Retired Whisper model folders an earlier AvaNevis may have downloaded into
  // the shared Hugging Face cache. Only exact repo names are accepted; the id
  // is sent back as-is and validated again in main before anything is removed.
  const RETIRED_WHISPER_REPO_PATTERN = /^models--(Systran|guillaumekln)--faster-whisper-(tiny|base|small|medium|large-v3)$/;

  function buildRetiredWhisperCacheRows(usage) {
    const items = usage && Array.isArray(usage.retiredWhisperCaches) ? usage.retiredWhisperCaches : [];
    const rows = [];
    for (const item of items) {
      const id = item && typeof item.id === 'string' ? item.id : '';
      const match = RETIRED_WHISPER_REPO_PATTERN.exec(id);
      if (!match) continue;
      const bytes = readUsageBytes(item);
      rows.push({
        id,
        label: `Whisper ${match[2]} (${match[1]})`,
        path: typeof item.path === 'string' ? item.path : '',
        bytes,
        formattedBytes: formatStorageBytes(bytes),
      });
    }
    return rows;
  }

  return {
    ONBOARDING_VERSION,
    VALID_CAPTURE_MODES,
    VALID_DEFAULT_EXPORT_FORMATS,
    DEFAULT_SETTINGS_PREFERENCES,
    normalizeSettingsPreferences,
    buildPortableSettingsSnapshot,
    formatStorageBytes,
    buildStorageBreakdownRows,
    buildRetiredWhisperCacheRows,
  };
}));
