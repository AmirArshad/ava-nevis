(function attachTranscriptionEngineHelpers(root) {
  const helpers = buildTranscriptionEngineHelpers();

  if (typeof module === 'object' && module.exports) {
    module.exports = helpers;
  }
  root.transcriptionEngineHelpers = helpers;

  function buildTranscriptionEngineHelpers() {
    'use strict';

    // Read when used: in Node it is a module, on the page a script that may load later.
    const downloadFactsHelpers = () => root.downloadFactsHelpers || require('./download-facts-helpers');
    const formatters = () => root.formatters || require('./formatters');
    const errorMessageHelpers = () => root.errorMessageHelpers || require('./error-message-helpers');
    /** The sentence for what main says about the state of an engine, and the text of main as its details. */
    const describeEngineStatus = (engine, status) => {
      if (!status.message && !status.code) return { message: '', details: '' };
      const view = (root.transcriptionErrorHelpers || require('./transcription-error-helpers')).describeEngineError(status, { engine, action: '' });
      // The state has its own sentence, so a text that nobody knows only gives its details.
      return { message: view.known ? view.message : '', details: view.details };
    };
    const ENGINE_PARAKEET = 'parakeet';
    const ENGINE_QWEN3_ASR = 'qwen3-asr';
    // Main knows its languages and its models (src/main/tinyasr-catalog.js). No setting of the page chooses it.
    const ENGINE_TINYASR = 'tinyasr';
    const ENGINE_NAMES = Object.freeze(['whisper', ENGINE_PARAKEET, ENGINE_QWEN3_ASR, ENGINE_TINYASR]);
    // Parakeet v3 is the default engine; Qwen3-ASR is selectable after setup.
    // Saved Whisper preferences stay readable but no longer select an engine.
    const ACTIVE_ENGINE = ENGINE_PARAKEET;
    const QWEN3_ASR_MODELS = Object.freeze(['qwen3-asr-0.6b', 'qwen3-asr-1.7b']);
    const QWEN3_ASR_DEFAULT_MODEL_ID = 'qwen3-asr-0.6b';
    const QWEN3_ASR_MAX_CONTEXT_CHARS = 1000;
    // Decision T2 (H-2): Parakeet v3's 25 languages plus Auto-detect. This list
    // must match PARAKEET_SUPPORTED_LANGUAGES in
    // src/main/transcription-engine-catalog.js (tests/js pins them together).
    const AUTO_DETECT_LANGUAGE = 'auto';
    // Main refuses with this sentence too: a request for the graphics card never moves to the processor.
    const NVIDIA_NOT_READY_MESSAGE = 'Parakeet v3 is not ready on the NVIDIA graphics card. Check it in Settings > Transcription, or choose CPU (int8) there.';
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
    // 30 base ISO language codes supported by Qwen3-ASR (30 languages + 22
    // Chinese dialects, including Persian/Farsi `fa`). Must match
    // QWEN3_ASR_SUPPORTED_LANGUAGES in src/main/qwen3-asr-catalog.js.
    const QWEN3_ASR_LANGUAGE_NAMES = Object.freeze({
      ar: 'Arabic',
      cs: 'Czech',
      da: 'Danish',
      de: 'German',
      el: 'Greek',
      en: 'English',
      es: 'Spanish',
      fa: 'Persian',
      fi: 'Finnish',
      fil: 'Filipino',
      fr: 'French',
      hi: 'Hindi',
      hu: 'Hungarian',
      id: 'Indonesian',
      it: 'Italian',
      ja: 'Japanese',
      ko: 'Korean',
      mk: 'Macedonian',
      ms: 'Malay',
      nl: 'Dutch',
      pl: 'Polish',
      pt: 'Portuguese',
      ro: 'Romanian',
      ru: 'Russian',
      sv: 'Swedish',
      th: 'Thai',
      tr: 'Turkish',
      vi: 'Vietnamese',
      yue: 'Cantonese',
      zh: 'Chinese',
    });
    const QWEN3_ASR_SUPPORTED_LANGUAGES = Object.freeze(Object.keys(QWEN3_ASR_LANGUAGE_NAMES));
    // The one order of every language list in the app. English comes first, then the other languages of
    // Parakeet v3, the best first: by the word error rate for the FLEURS test set on its maker's model card
    // (nvidia/parakeet-tdt-0.6b-v3, read 2026-12-24). The languages that Parakeet v3 does not transcribe follow
    // by their English name, because no published figure compares them with each other.
    const LANGUAGE_ORDER = Object.freeze([
      'en', 'it', 'es', 'pt', 'de', 'fr', 'ru', 'uk', 'pl', 'nl', 'sk', 'cs', 'ro',
      'hr', 'bg', 'fi', 'sv', 'hu', 'et', 'da', 'lt', 'mt', 'el', 'lv', 'sl',
      'ar', 'yue', 'zh', 'fil', 'hi', 'id', 'ja', 'ko', 'mk', 'ms', 'fa', 'pa', 'th', 'tr', 'vi',
    ]);
    const QWEN3_ASR_MODEL_METADATA = Object.freeze({
      'qwen3-asr-0.6b': Object.freeze({
        id: 'qwen3-asr-0.6b',
        variant: '0.6b',
        shortLabel: '0.6B',
        title: '0.6B — Smaller and faster',
        description: 'For computers with 8 GB memory or more',
      }),
      'qwen3-asr-1.7b': Object.freeze({
        id: 'qwen3-asr-1.7b',
        variant: '1.7b',
        shortLabel: '1.7B',
        title: '1.7B — More accurate',
        description: 'Best with a graphics card or 16 GB+ memory',
      }),
    });
    // Names for languages saved by older versions that Parakeet v3 cannot transcribe.
    const RETIRED_LANGUAGE_NAMES = Object.freeze({
      zh: 'Chinese',
      ja: 'Japanese',
      pa: 'Punjabi',
      hi: 'Hindi',
      ko: 'Korean',
      fa: 'Persian',
    });
    const ACTIVE_SETUP_STATES = new Set([
      'checking-device',
      'downloading',
      'verifying',
      'waiting-for-validation',
      'validating',
    ]);

    function normalizeActiveEngine(value) {
      const normalized = String(value == null ? '' : value).trim().toLowerCase();
      if (normalized === ENGINE_QWEN3_ASR) return ENGINE_QWEN3_ASR;
      return ENGINE_PARAKEET;
    }

    function normalizeQwenModelId(value) {
      const token = String(value == null ? '' : value).trim().toLowerCase();
      if (token === 'qwen3-asr-1.7b' || token === '1.7b') return 'qwen3-asr-1.7b';
      if (token === 'qwen3-asr-0.6b' || token === '0.6b') return 'qwen3-asr-0.6b';
      return QWEN3_ASR_DEFAULT_MODEL_ID;
    }

    function clampQwenContextTerms(raw) {
      if (typeof raw !== 'string') return '';
      // Strip NUL and non-whitespace ASCII control characters while preserving
      // Persian characters, ZWNJ (\u200C), newlines, and mixed-language punctuation.
      // eslint-disable-next-line no-control-regex
      const cleaned = raw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, '');
      const chars = Array.from(cleaned);
      if (chars.length <= QWEN3_ASR_MAX_CONTEXT_CHARS) return cleaned;
      return chars.slice(0, QWEN3_ASR_MAX_CONTEXT_CHARS).join('');
    }

    function sanitizeQwenContextTermsForRequest(raw) {
      if (typeof raw !== 'string') return '';
      const cleaned = raw
        .replace(/[\r\n\t]+/g, ' ')
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x1F\x7F]+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!cleaned) return '';
      const chars = Array.from(cleaned);
      if (chars.length <= QWEN3_ASR_MAX_CONTEXT_CHARS) return cleaned;
      return chars.slice(0, QWEN3_ASR_MAX_CONTEXT_CHARS).join('').trimEnd();
    }

    function sanitizeQwen3AsrPreference(value) {
      if (!value || typeof value !== 'object') return null;
      const hasModelId = typeof value.modelId === 'string' && value.modelId.trim() !== '';
      const modelId = hasModelId ? normalizeQwenModelId(value.modelId) : '';
      const hasContextTerms = typeof value.contextTerms === 'string';
      const contextTerms = hasContextTerms ? clampQwenContextTerms(value.contextTerms) : '';
      const device = typeof value.device === 'string' && value.device.trim()
        ? value.device.trim().toLowerCase()
        : '';
      if (!modelId && !contextTerms && !device) return null;
      return {
        modelId: modelId || QWEN3_ASR_DEFAULT_MODEL_ID,
        ...(contextTerms ? { contextTerms } : {}),
        ...(device ? { device } : {}),
      };
    }

    function sanitizeEngineLanguages(value) {
      if (!value || typeof value !== 'object') return null;
      const result = {};
      for (const engineId of [ENGINE_PARAKEET, ENGINE_QWEN3_ASR]) {
        if (!Object.prototype.hasOwnProperty.call(value, engineId)) continue;
        const lang = normalizeTranscriptionLanguage(value[engineId]);
        if (lang && isSupportedTranscriptionLanguage(lang, engineId)) {
          result[engineId] = lang;
        }
      }
      return Object.keys(result).length > 0 ? result : null;
    }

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
      const activeEngine = normalizeActiveEngine(settings.activeEngine);
      const normalizedParakeet = sanitizeParakeetPreference(settings.parakeet);
      const normalizedQwen3Asr = sanitizeQwen3AsrPreference(settings.qwen3Asr);
      const normalizedEngineLanguages = sanitizeEngineLanguages(settings.engineLanguages);
      const languagePreference = resolveTranscriptionLanguagePreference(settings, activeEngine);
      const preferences = {
        schemaVersion: 1,
        activeEngine,
        transcriptionLanguage: languagePreference.language,
        whisper: {
          language: migrated.whisper?.language == null ? 'en' : migrated.whisper.language,
          modelSize: migrated.whisper?.modelSize == null ? 'small' : migrated.whisper.modelSize,
        },
        ...(normalizedParakeet ? { parakeet: normalizedParakeet } : {}),
        ...(normalizedQwen3Asr ? { qwen3Asr: normalizedQwen3Asr } : {}),
        ...(normalizedEngineLanguages ? { engineLanguages: normalizedEngineLanguages } : {}),
      };
      const alreadyVersioned = Number(settings.schemaVersion) === 1
        && settings.whisper
        && typeof settings.whisper === 'object';
      const shouldPersist = !alreadyVersioned
        || settings.activeEngine !== activeEngine
        || settings.whisper.language !== preferences.whisper.language
        || settings.whisper.modelSize !== preferences.whisper.modelSize
        || languagePreference.shouldPersist;

      return {
        preferences,
        shouldPersist,
        languageMigrated: languagePreference.migrated,
        previousLanguage: languagePreference.previousLanguage,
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
        activeEngine: versioned && (settings.activeEngine === ENGINE_PARAKEET || settings.activeEngine === ENGINE_QWEN3_ASR)
          ? settings.activeEngine
          : 'whisper',
        whisper: {
          language: String(source.language || 'en').trim().toLowerCase(),
          modelSize,
        },
      };
    }

    function updateTranscriptionEnginePreferences(current = {}, updates = {}) {
      const previousEngine = normalizeActiveEngine(current.activeEngine);
      const hasEngineUpdate = Object.prototype.hasOwnProperty.call(updates, 'activeEngine');
      const activeEngine = hasEngineUpdate
        ? normalizeActiveEngine(updates.activeEngine)
        : previousEngine;
      const currentWhisper = current.whisper && typeof current.whisper === 'object'
        ? current.whisper
        : {};
      const updateWhisper = updates.whisper && typeof updates.whisper === 'object'
        ? updates.whisper
        : {};
      const nextParakeet = Object.prototype.hasOwnProperty.call(updates, 'parakeet')
        ? sanitizeParakeetPreference(updates.parakeet)
        : sanitizeParakeetPreference(current.parakeet);
      const mergedQwen = Object.prototype.hasOwnProperty.call(updates, 'qwen3Asr')
        ? (updates.qwen3Asr === null
          ? null
          : sanitizeQwen3AsrPreference({
            ...(current.qwen3Asr && typeof current.qwen3Asr === 'object' ? current.qwen3Asr : {}),
            ...(updates.qwen3Asr && typeof updates.qwen3Asr === 'object' ? updates.qwen3Asr : {}),
          }))
        : sanitizeQwen3AsrPreference(current.qwen3Asr);

      const baseEngineLanguages = sanitizeEngineLanguages(current.engineLanguages) || {};
      const updatedEngineLanguages = Object.prototype.hasOwnProperty.call(updates, 'engineLanguages')
        ? (sanitizeEngineLanguages(updates.engineLanguages) || {})
        : {};
      const nextEngineLanguages = { ...baseEngineLanguages, ...updatedEngineLanguages };

      const currentLanguage = normalizeTranscriptionLanguage(current.transcriptionLanguage);
      const hasLanguageUpdate = Object.prototype.hasOwnProperty.call(updates, 'transcriptionLanguage');
      const requestedLanguage = hasLanguageUpdate
        ? normalizeTranscriptionLanguage(updates.transcriptionLanguage)
        : null;

      let transcriptionLanguage = AUTO_DETECT_LANGUAGE;
      if (hasEngineUpdate && activeEngine !== previousEngine) {
        if (currentLanguage && isSupportedTranscriptionLanguage(currentLanguage, previousEngine)) {
          nextEngineLanguages[previousEngine] = currentLanguage;
        } else if (!nextEngineLanguages[previousEngine]) {
          nextEngineLanguages[previousEngine] = AUTO_DETECT_LANGUAGE;
        }
        if (requestedLanguage !== null) {
          transcriptionLanguage = requestedLanguage && isSupportedTranscriptionLanguage(requestedLanguage, activeEngine)
            ? requestedLanguage
            : AUTO_DETECT_LANGUAGE;
        } else if (
          nextEngineLanguages[activeEngine]
          && isSupportedTranscriptionLanguage(nextEngineLanguages[activeEngine], activeEngine)
        ) {
          transcriptionLanguage = nextEngineLanguages[activeEngine];
        } else if (currentLanguage && isSupportedTranscriptionLanguage(currentLanguage, activeEngine)) {
          transcriptionLanguage = currentLanguage;
        }
        nextEngineLanguages[activeEngine] = transcriptionLanguage;
      } else if (requestedLanguage !== null) {
        transcriptionLanguage = requestedLanguage && isSupportedTranscriptionLanguage(requestedLanguage, activeEngine)
          ? requestedLanguage
          : AUTO_DETECT_LANGUAGE;
        if (Object.keys(nextEngineLanguages).length > 0 || activeEngine === ENGINE_QWEN3_ASR) {
          nextEngineLanguages[activeEngine] = transcriptionLanguage;
        }
      } else if (currentLanguage && isSupportedTranscriptionLanguage(currentLanguage, activeEngine)) {
        transcriptionLanguage = currentLanguage;
      }

      const finalEngineLanguages = sanitizeEngineLanguages(nextEngineLanguages);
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
        ...(mergedQwen ? { qwen3Asr: mergedQwen } : {}),
        ...(finalEngineLanguages ? { engineLanguages: finalEngineLanguages } : {}),
      };
    }

    function snapshotTranscriptionSelection(preferences = {}) {
      const activeEngine = normalizeActiveEngine(preferences.activeEngine);
      const language = normalizeTranscriptionLanguage(preferences.transcriptionLanguage);
      if (activeEngine === ENGINE_QWEN3_ASR) {
        const qwen = preferences.qwen3Asr && typeof preferences.qwen3Asr === 'object'
          ? preferences.qwen3Asr
          : {};
        const modelId = normalizeQwenModelId(qwen.modelId);
        const contextTerms = sanitizeQwenContextTermsForRequest(qwen.contextTerms);
        const device = typeof qwen.device === 'string' && qwen.device.trim()
          ? qwen.device.trim().toLowerCase()
          : '';
        return {
          engine: ENGINE_QWEN3_ASR,
          modelId,
          language: isSupportedTranscriptionLanguage(language, ENGINE_QWEN3_ASR) && language
            ? language
            : AUTO_DETECT_LANGUAGE,
          ...(contextTerms ? { contextTerms } : {}),
          ...(device ? { device } : {}),
        };
      }
      // Parakeet v3 with the saved language (Auto-detect by default; main validates it).
      const parakeet = preferences.parakeet && typeof preferences.parakeet === 'object'
        ? preferences.parakeet
        : {};
      return {
        engine: ENGINE_PARAKEET,
        language: isSupportedTranscriptionLanguage(language, ENGINE_PARAKEET) && language
          ? language
          : AUTO_DETECT_LANGUAGE,
        ...(parakeet.adapterId ? { adapterId: String(parakeet.adapterId) } : {}),
        ...(parakeet.device ? { device: String(parakeet.device) } : {}),
      };
    }

    /** The choice of Parakeet for NVIDIA saved in Settings, or null when nothing or the processor is chosen. */
    function getChosenNvidiaVersion(preferences) {
      const { adapterId = '', device = '' } = sanitizeParakeetPreference(preferences?.parakeet) || {};
      if (device !== 'cuda' && !/cuda/i.test(adapterId)) return null;
      return { ...(adapterId ? { adapterId } : {}), ...(device ? { device } : {}) };
    }

    // Without a selection main uses the request saved with the recording. A selection without an engine only says
    // how Parakeet v3 runs when nothing is saved. `replacementStamp` is main's own, sent
    // back once the user agreed to lose what it stands for.
    function buildOrdinaryRetryOptions(meetingId, retry = null, replacementStamp = '') {
      return {
        meetingId: String(meetingId || '').trim(),
        ...(retry && (retry.selection || retry.parakeetChoice) ? { transcriptionSelection: retry.selection || retry.parakeetChoice } : {}),
        ...(replacementStamp ? { replacementStamp } : {}),
      };
    }

    function normalizeTranscriptionLanguage(value) {
      return String(value == null ? '' : value).trim().toLowerCase();
    }

    // '' is accepted like main does: an empty stored language means Auto-detect.
    function isSupportedTranscriptionLanguage(value, engine = ENGINE_PARAKEET) {
      const language = normalizeTranscriptionLanguage(value);
      if (language === '' || language === AUTO_DETECT_LANGUAGE) return true;
      if (normalizeActiveEngine(engine) === ENGINE_QWEN3_ASR) {
        return QWEN3_ASR_SUPPORTED_LANGUAGES.includes(language);
      }
      return PARAKEET_SUPPORTED_LANGUAGES.includes(language);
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
        || QWEN3_ASR_LANGUAGE_NAMES[language]
        || RETIRED_LANGUAGE_NAMES[language]
        || lookupDisplayLanguageName(language)
        || language.toUpperCase();
    }

    // Engine-aware language picker for recording defaults, import, onboarding, and Settings.
    function buildTranscriptionLanguageOptions(engine = ENGINE_PARAKEET) {
      const isQwen = normalizeActiveEngine(engine) === ENGINE_QWEN3_ASR;
      const languages = sortLanguages(isQwen ? QWEN3_ASR_SUPPORTED_LANGUAGES : PARAKEET_SUPPORTED_LANGUAGES);
      return [
        { value: AUTO_DETECT_LANGUAGE, label: 'Auto-detect' },
        ...languages.map((code) => ({
          value: code,
          label: getTranscriptionLanguageLabel(code),
        })),
      ];
    }

    /** Language codes in the order of LANGUAGE_ORDER. A code that is missing there comes last. */
    function sortLanguages(codes) {
      return [...LANGUAGE_ORDER.filter((code) => codes.includes(code)), ...codes.filter((code) => !LANGUAGE_ORDER.includes(code))];
    }

    // Reads the saved language preference. A missing preference is derived
    // once from the legacy Whisper language; a language the active engine cannot
    // transcribe becomes Auto-detect. Only transcriptionLanguage is written;
    // the legacy Whisper fields are left as they are.
    function resolveTranscriptionLanguagePreference(savedSettings = {}, engine = null) {
      const settings = savedSettings && typeof savedSettings === 'object' ? savedSettings : {};
      const activeEngine = engine ? normalizeActiveEngine(engine) : normalizeActiveEngine(settings.activeEngine);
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
      const supported = Boolean(raw) && isSupportedTranscriptionLanguage(raw, activeEngine);
      const language = supported ? raw : AUTO_DETECT_LANGUAGE;
      return {
        language,
        shouldPersist: !hasSaved || settings.transcriptionLanguage !== language,
        migrated: Boolean(raw) && !supported,
        previousLanguage: Boolean(raw) && !supported ? raw : null,
      };
    }

    function unsupportedLanguageReason(language, engine = ENGINE_PARAKEET) {
      if (normalizeActiveEngine(engine) === ENGINE_QWEN3_ASR) {
        return `Qwen3-ASR doesn’t transcribe ${getTranscriptionLanguageLabel(language)}.`;
      }
      return `Parakeet v3 only transcribes 25 European languages, not ${getTranscriptionLanguageLabel(language)}.`;
    }

    // Mirrors main's start-up resume, and a Retry without a selection: a saved Parakeet or Qwen3-ASR request
    // is checked against its engine, and any other recording goes to Parakeet v3. With only Qwen3-ASR installed
    // such a recording waits for the user (waitsForTranscribe in transcription-retry-helpers.js).
    // The engine chosen in Settings is the business of transcription-retry-helpers.js.
    function resolveTranscriptionResumeAvailability(meeting) {
      if (!meeting || typeof meeting !== 'object') {
        return { available: false, code: null, reason: '' };
      }
      const request = meeting.transcriptionRequest && typeof meeting.transcriptionRequest === 'object'
        ? meeting.transcriptionRequest
        : null;
      const requestEngine = request ? normalizeTranscriptionLanguage(request.engine) : '';
      if (requestEngine === ENGINE_TINYASR) {
        return { available: true, code: null, reason: '', language: request.language };
      }
      const isSaved = requestEngine === ENGINE_QWEN3_ASR || requestEngine === ENGINE_PARAKEET;
      const engine = isSaved ? requestEngine : ENGINE_PARAKEET;
      const language = normalizeTranscriptionLanguage(isSaved
        ? request.language
        : ((request && request.language) || meeting.language || ''));
      if (isSupportedTranscriptionLanguage(language, engine)) {
        return { available: true, code: null, reason: '', language };
      }
      return {
        available: false,
        code: engine === ENGINE_QWEN3_ASR ? 'QWEN3_ASR_UNSUPPORTED_LANGUAGE' : 'PARAKEET_UNSUPPORTED_LANGUAGE',
        reason: unsupportedLanguageReason(language, engine),
        language,
      };
    }

    function describeQwen3AsrModel(modelId) {
      const normalizedId = normalizeQwenModelId(modelId);
      return QWEN3_ASR_MODEL_METADATA[normalizedId] || QWEN3_ASR_MODEL_METADATA[QWEN3_ASR_DEFAULT_MODEL_ID];
    }

    function describeQwenDeviceShort(device) {
      const normalized = String(device || '').trim().toLowerCase();
      if (normalized === 'cuda') return 'graphics card';
      if (normalized === 'metal' || normalized === 'mps') return 'Apple Silicon';
      if (normalized === 'cpu') return 'processor (CPU)';
      return 'this device';
    }

    function formatActiveTranscriptionEngineLabel(preferences = {}) {
      const activeEngine = normalizeActiveEngine(preferences && preferences.activeEngine);
      if (activeEngine === ENGINE_QWEN3_ASR) {
        const meta = describeQwen3AsrModel(preferences && preferences.qwen3Asr && preferences.qwen3Asr.modelId);
        return `Using Qwen3-ASR ${meta.shortLabel}`;
      }
      return 'Using Parakeet v3';
    }

    function getQwen3AsrRemoveConfirmMessage(modelId, { isActive = false } = {}) {
      const meta = describeQwen3AsrModel(modelId);
      if (isActive) {
        return `Remove Qwen3-ASR ${meta.shortLabel}? New audio cannot be transcribed with this model until you download it again. Saved recordings and transcripts will stay in Library.`;
      }
      return `Remove Qwen3-ASR ${meta.shortLabel} from this device? Saved recordings and transcripts will stay in Library.`;
    }

    function buildQwen3AsrSettingsView({
      status = null,
      activeEngine = ENGINE_PARAKEET,
      activeModelId = '',
      operation = null,
      operationModelId = '',
      progress = null,
      error = '',
      errorModelId = '',
      cancelRequested = false,
      actionBlocked = false,
      formatBytes = formatters().formatBytes,
    } = {}) {
      const fmt = typeof formatBytes === 'function' ? formatBytes : formatters().formatBytes;
      const sourceStatus = status && typeof status === 'object' ? status : null;
      const isChecking = !sourceStatus || String(sourceStatus.status || '').toLowerCase() === 'checking';
      // A failed status check: nothing is known about the models, so nothing is offered but another check.
      const isUnknown = String((sourceStatus && sourceStatus.status) || '').toLowerCase() === 'unknown';
      const supported = sourceStatus ? sourceStatus.supported !== false && String(sourceStatus.status || '').toLowerCase() !== 'unsupported' : true;
      const unsupportedMessage = !supported
        ? (describeEngineStatus(ENGINE_QWEN3_ASR, sourceStatus).message || 'Qwen3-ASR can’t run on this device.')
        : '';
      const device = (sourceStatus && sourceStatus.device) || 'cpu';
      const deviceLabel = describeQwenDeviceShort(device);
      const recommendedModelId = sourceStatus && sourceStatus.recommendedModelId
        ? normalizeQwenModelId(sourceStatus.recommendedModelId)
        : QWEN3_ASR_DEFAULT_MODEL_ID;
      const isEngineActive = normalizeActiveEngine(activeEngine) === ENGINE_QWEN3_ASR;
      const normalizedActiveModelId = activeModelId ? normalizeQwenModelId(activeModelId) : '';
      const normalizedOpModelId = operationModelId ? normalizeQwenModelId(operationModelId) : '';
      const normalizedErrorModelId = errorModelId ? normalizeQwenModelId(errorModelId) : '';
      const phase = String((progress && progress.phase) || '').toLowerCase();
      const statusModels = Array.isArray(sourceStatus && sourceStatus.models) ? sourceStatus.models : [];

      const models = QWEN3_ASR_MODELS.map((id) => {
        const meta = describeQwen3AsrModel(id);
        const rawModel = statusModels.find((entry) => entry && entry.id === id) || null;
        const fit = rawModel && rawModel.fit && typeof rawModel.fit === 'object' ? rawModel.fit : null;
        const fitStatus = !supported
          ? 'unsupported'
          : (isChecking ? 'checking' : String((fit && fit.status) || 'fits').toLowerCase());
        const hardBlocked = Boolean(!supported || fitStatus === 'needs_more_memory' || (fit && fit.hardBlocked === true));
        const isRecommended = Boolean(supported && !isChecking && !isUnknown && !hardBlocked && fitStatus === 'fits' && id === recommendedModelId);

        let fitBadge = '';
        let fitBadgeTone = '';
        let fitNote = '';
        if (!supported) {
          fitBadge = 'Unavailable';
          fitBadgeTone = 'muted';
          fitNote = unsupportedMessage;
        } else if (isChecking) {
          fitBadge = 'Checking device…';
          fitBadgeTone = 'muted';
        } else if (hardBlocked) {
          fitBadge = 'Needs more memory';
          fitBadgeTone = 'warn';
          fitNote = (fit && fit.reason) || `This device doesn’t have enough free memory for Qwen3-ASR ${meta.shortLabel}. Choose 0.6B instead.`;
        } else if (fitStatus === 'tight') {
          fitBadge = 'Low memory';
          fitBadgeTone = 'warn';
          fitNote = (fit && fit.reason) || 'Qwen3-ASR 1.7B may slow down other apps. Choose 0.6B to use less memory.';
        } else if (isRecommended) {
          fitBadge = 'Recommended';
          fitBadgeTone = 'accent';
        }

        const installed = Boolean(rawModel && rawModel.installed);
        const ready = Boolean(rawModel && rawModel.ready);
        const needsRepair = Boolean(rawModel && (rawModel.needsRepair || rawModel.status === 'repair-required'));
        const isThisModelOp = Boolean(operation && (!normalizedOpModelId || normalizedOpModelId === id));
        const isActive = Boolean(isEngineActive && normalizedActiveModelId === id && ready);

        let state = 'available';
        if (!supported) {
          state = 'unsupported';
        } else if (isChecking) {
          state = 'checking';
        } else if (isThisModelOp && operation === 'remove') {
          state = 'removing';
        } else if (isThisModelOp && ACTIVE_SETUP_STATES.has(phase)) {
          state = phase;
        } else if (isThisModelOp && (operation === 'install' || operation === 'repair')) {
          state = 'downloading';
        } else if (isThisModelOp && operation === 'validate') {
          state = 'validating';
        } else if (ready) {
          state = 'ready';
        } else if (needsRepair) {
          state = 'repair-required';
        } else if (hardBlocked) {
          state = 'blocked';
        } else if (isUnknown) {
          state = 'unknown';
        }

        const isBusy = ACTIVE_SETUP_STATES.has(state) || state === 'removing';
        let statusBadge = '';
        let statusBadgeTone = '';
        if (isBusy) {
          statusBadgeTone = 'installing';
          if (state === 'verifying') statusBadge = 'Checking files…';
          else if (state === 'waiting-for-validation') statusBadge = 'Waiting…';
          else if (state === 'validating') statusBadge = 'Verifying';
          else if (state === 'removing') statusBadge = 'Removing';
          else statusBadge = 'Downloading';
        } else if (isActive) {
          statusBadge = 'In use';
          statusBadgeTone = 'enabled';
        } else if (ready) {
          statusBadge = 'Ready';
          statusBadgeTone = 'enabled';
        } else if (needsRepair) {
          statusBadge = 'Needs repair';
          statusBadgeTone = 'disabled';
        }

        const rawDownloadBytes = rawModel && rawModel.downloadBytes != null ? Number(rawModel.downloadBytes) : NaN;
        const downloadBytes = Number.isFinite(rawDownloadBytes) && rawDownloadBytes > 0 ? rawDownloadBytes : null;
        const rawModelBytes = rawModel && rawModel.modelBytes != null ? Number(rawModel.modelBytes) : NaN;
        const modelBytes = Number.isFinite(rawModelBytes) && rawModelBytes > 0 ? rawModelBytes : null;
        const rawRequiredFreeBytes = rawModel && rawModel.requiredFreeBytes != null ? Number(rawModel.requiredFreeBytes) : NaN;
        const requiredFreeBytes = Number.isFinite(rawRequiredFreeBytes) && rawRequiredFreeBytes > 0 ? rawRequiredFreeBytes : null;

        const downloadFacts = rawModel?.downloadFacts || null;
        let metaLine = meta.description;
        if (ready && modelBytes) {
          metaLine = `${fmt(modelBytes)} on this device · ${deviceLabel}`;
        } else if (ready) {
          metaLine = `Ready on this device · ${deviceLabel}`;
        } else if (downloadFacts || (supported && !isChecking && !isUnknown && !hardBlocked)) {
          const view = downloadFactsHelpers().describeDownloadFacts(downloadFacts);
          // The row shows each source and its licence on a line of its own (white-space: pre-line).
          metaLine = [`${view.total.text} · ${meta.description}`, ...view.sources].join('\n');
        }

        const downloadedBytes = Number(progress && progress.downloadedBytes);
        const totalBytes = Number(progress && progress.totalBytes);
        const hasDownloaded = isThisModelOp && progress && progress.downloadedBytes != null && Number.isFinite(downloadedBytes) && downloadedBytes >= 0;
        const hasTotal = isThisModelOp && progress && progress.totalBytes != null && Number.isFinite(totalBytes) && totalBytes > 0;
        const explicitPercent = isThisModelOp && progress && progress.percent != null && Number.isFinite(Number(progress.percent))
          ? Math.max(0, Math.min(100, Math.round(Number(progress.percent))))
          : null;
        const progressPercent = state === 'downloading'
          ? (hasDownloaded && hasTotal
            ? Math.max(0, Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)))
            : explicitPercent)
          : null;

        let progressText = '';
        if (state === 'downloading') {
          const stats = formatParakeetTransferStats({
            downloadedBytes: hasDownloaded ? downloadedBytes : null,
            totalBytes: hasTotal ? totalBytes : null,
            speedBytesPerSec: progress && progress.speedBytesPerSec,
            etaSeconds: progress && progress.etaSeconds,
          });
          progressText = stats
            ? (progressPercent != null ? `${stats} (${progressPercent}%)` : stats)
            : `Downloading Qwen3-ASR ${meta.shortLabel}…`;
        } else if (state === 'verifying') {
          progressText = 'Checking files…';
        } else if (state === 'waiting-for-validation') {
          progressText = 'Waiting for other work to finish…';
        } else if (state === 'validating') {
          progressText = `Verifying Qwen3-ASR ${meta.shortLabel}…`;
        } else if (state === 'removing') {
          progressText = `Removing Qwen3-ASR ${meta.shortLabel}…`;
        }

        const { message: rowError, details: errorDetails } = errorMessageHelpers()
          .shownError(!normalizedErrorModelId || normalizedErrorModelId === id ? error : '');
        const otherBusy = Boolean(actionBlocked || (operation && !isThisModelOp));
        const actions = [];
        if (ACTIVE_SETUP_STATES.has(state)) {
          actions.push({
            id: 'cancel',
            label: cancelRequested ? 'Cancelling…' : 'Cancel',
            variant: 'secondary',
            disabled: Boolean(cancelRequested),
          });
        } else if (state === 'unsupported' && installed) {
          actions.push({ id: 'remove', label: 'Remove', variant: 'danger', disabled: Boolean(actionBlocked || operation) });
        } else if (state === 'removing' || state === 'checking' || state === 'unsupported') {
          // No actions while removing or checking, or for unsupported models that are not installed.
        } else if (ready) {
          if (!isActive) {
            actions.push({
              id: 'use',
              label: `Use ${meta.shortLabel}`,
              variant: 'primary',
              disabled: otherBusy,
            });
          }
          actions.push({
            id: 'repair',
            label: 'Repair',
            variant: 'secondary',
            disabled: otherBusy,
          });
          actions.push({
            id: 'remove',
            label: 'Remove',
            variant: 'danger',
            disabled: otherBusy,
          });
        } else if (needsRepair) {
          actions.push({
            id: 'repair',
            label: 'Repair',
            variant: 'primary',
            disabled: otherBusy,
          });
          if (installed) {
            actions.push({
              id: 'remove',
              label: 'Remove',
              variant: 'danger',
              disabled: otherBusy,
            });
          }
        } else if (hardBlocked) {
          if (installed) {
            actions.push({
              id: 'remove',
              label: 'Remove',
              variant: 'danger',
              disabled: otherBusy,
            });
          }
        } else if (state === 'unknown') {
          actions.push({ id: 'recheck', label: 'Re-check', variant: 'secondary', disabled: otherBusy });
        } else {
          actions.push({
            id: 'download',
            label: rowError ? 'Retry' : 'Download',
            variant: 'primary',
            disabled: otherBusy,
          });
        }

        return {
          id,
          variant: meta.variant,
          shortLabel: meta.shortLabel,
          title: meta.title,
          description: meta.description,
          installed,
          ready,
          needsRepair,
          isActive,
          isRecommended,
          hardBlocked,
          fitStatus,
          fitBadge,
          fitBadgeTone,
          fitNote,
          state,
          isBusy,
          statusBadge,
          statusBadgeTone,
          downloadBytes,
          modelBytes,
          requiredFreeBytes,
          sizeLabel: downloadFactsHelpers().formatDownloadSize(downloadFacts?.totalBytes) || '',
          downloadFacts,
          metaLine,
          progress: {
            visible: isBusy,
            percent: progressPercent,
            indeterminate: isBusy && progressPercent == null,
            text: progressText,
          },
          errorText: rowError,
          errorDetails,
          actions,
        };
      });

      return {
        supported,
        unsupportedMessage,
        checking: isChecking,
        device,
        deviceLabel,
        recommendedModelId,
        activeModelId: normalizedActiveModelId,
        isEngineActive,
        storageBytes: sourceStatus && sourceStatus.storageBytes != null && Number.isFinite(Number(sourceStatus.storageBytes))
          ? Number(sourceStatus.storageBytes)
          : null,
        models,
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
      formatBytes = formatters().formatBytes,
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
        state = phase === 'waiting-for-validation' ? phase : 'validating';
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
        'checking-device': 'Checking GPU',
        downloading: 'Downloading',
        verifying: 'Verifying',
        'waiting-for-validation': 'Waiting for AI work',
        validating: isCpuMode ? 'Testing CPU' : 'Testing GPU',
        ready: 'Ready',
        'repair-required': 'Needs repair',
        removing: 'Removing',
      };
      const statusReason = state === 'unsupported' || state === 'repair-required'
        ? describeEngineStatus(ENGINE_PARAKEET, sourceStatus)
        : { message: '', details: '' };
      const statusTexts = {
        checking: 'Checking Parakeet v3…',
        unsupported: statusReason.message || 'Parakeet v3 is not supported on this system.',
        'device-unavailable': isCpuMode
          ? 'CPU runtime unavailable. Re-check or repair Parakeet v3.'
          : 'Compatible GPU not found. Re-check or repair Parakeet v3.',
        'not-installed': runtimeBundled
          ? 'Download the Parakeet v3 model to use it on this device.'
          : (isCpuMode
            ? 'Download the Parakeet v3 CPU (int8) model and runtime to use it on this device.'
            : 'Download the Parakeet v3 model and runtime to use it on this device.'),
        'checking-device': 'Checking NVIDIA GPU and CUDA 13 driver…',
        downloading: runtimeBundled
          ? 'Downloading Parakeet v3 model…'
          : 'Downloading Parakeet v3 model and runtime…',
        verifying: 'Verifying downloaded files…',
        'waiting-for-validation': 'Waiting for current transcription or AI work to finish…',
        validating: isCpuMode
          ? 'Testing Parakeet v3 on your CPU…'
          : 'Testing Parakeet v3 on your GPU…',
        ready: 'Ready',
        'repair-required': statusReason.message || (runtimeBundled
          ? 'Parakeet v3 model files are missing or damaged. Run Repair to download the model again.'
          : 'Parakeet v3 files are missing or damaged. Run Repair to reinstall them.'),
        removing: 'Removing Parakeet v3…',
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

      const downloadFacts = sourceStatus.downloadFacts || null;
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
      let progressText = statusTexts[state] || 'Could not check Parakeet v3. Re-check its status.';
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
      // Any settled state other than ready means that Parakeet cannot transcribe new recordings yet.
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
        ? `Parakeet v2 files (${formatBytes(legacyV2Bytes)}) are still on this device. They are removed after you set up Parakeet v3 or remove Parakeet v3.`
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
        statusFailed: Boolean(error && state === 'unknown'),
        statusDetails: error && state === 'unknown' ? errorMessageHelpers().shownError(error).details : statusReason.details,
        statusText: error && state === 'unknown'
          ? errorMessageHelpers().shownError(error).message
          : (statusTexts[state] || 'Could not check Parakeet v3. Re-check its status.'),
        progressText,
        progressPercent,
        downloadFacts,
        downloadOffered: state === 'not-installed' || state === 'repair-required'
          || (state === 'device-unavailable' && actions.includes('repair') && Boolean(downloadFacts)),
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
      const fmtCompact = formatters().formatCompactBytesForProgress;
      const parts = [
        hasTotal ? `${fmtCompact(hasDownloaded ? downloaded : 0)} / ${fmtCompact(total)}` : fmtCompact(downloaded),
      ];
      const speed = Number(stats && stats.speedBytesPerSec);
      if (Number.isFinite(speed) && speed > 0) {
        if (speed < 1000) parts.push(`${Math.round(speed)} B/s`);
        else if (speed < 1000 * 1000) parts.push(`${Math.round(speed / 1000)} KB/s`);
        else if (speed < 1000 * 1000 * 1000) parts.push(`${(speed / (1000 * 1000)).toFixed(1)} MB/s`);
        else parts.push(`${(speed / (1000 * 1000 * 1000)).toFixed(2)} GB/s`);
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
      formatBytes = formatters().formatBytes,
    } = {}) {
      const sourceStatus = status && typeof status === 'object' ? status : {};
      const requiredFreeBytes = resolveParakeetRequiredFreeBytes(sourceStatus);
      const diskNote = requiredFreeBytes != null
        ? `Requires about ${formatters().formatBytesRoundedUp(requiredFreeBytes)} free disk space. `
        : '';

      if (ACTIVE_SETUP_STATES.has(state)) {
        return 'Transcription runs on this device. Cancelling removes partial files and keeps saved recordings and any working Parakeet v3 setup.';
      }
      if (state === 'not-installed' || state === 'repair-required') {
        const isCpuMode = sourceStatus.device === 'cpu';
        const scope = runtimeBundled
          ? 'model files'
          : (isCpuMode ? 'CPU (int8) model and runtime files' : 'model and runtime files');
        return `${diskNote}Downloads ${scope}. Audio stays on this device. Cancelling keeps saved recordings and any working Parakeet v3 setup.`;
      }
      if (state === 'ready') {
        return '';
      }
      return '';
    }

    function getParakeetDownloadConsentMessage({
      status = null,
      runtimeBundled = false,
      formatBytes = formatters().formatBytes,
    } = {}) {
      const sourceStatus = status && typeof status === 'object' ? status : {};
      const total = downloadFactsHelpers().formatDownloadTotal(sourceStatus.downloadFacts) || 'size unavailable';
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
      lines.push(
        runtimeBundled
          ? `Model download: ${total}, runtime included with AvaNevis`
          : `Model and runtime download: ${total}`,
      );
      if (requiredFreeBytes != null) {
        lines.push(`Free disk space needed: ${formatters().formatBytesRoundedUp(requiredFreeBytes)}`);
      }
      if (sourceStatus.legacyV2Installed) {
        lines.push('Parakeet v2 files are removed after Parakeet v3 is ready.');
      }
      lines.push('Audio stays on this device.');
      lines.push('You can cancel at any time. Saved recordings and any working Parakeet v3 setup are kept.');
      return lines.join('\n');
    }

    /**
     * The question before a repair of a ready Parakeet, which downloads its runtime again. Null when
     * this repair downloads nothing or the card already shows its download.
     */
    function getParakeetRepairConsentMessage({ status = null, runtimeBundled = false } = {}) {
      if (status?.status !== 'ready' || runtimeBundled) return null;
      const { describeDownloadFacts, formatDownloadTotal } = downloadFactsHelpers();
      const { parts } = describeDownloadFacts(status.repairFacts);
      return [
        'Repair Parakeet v3 and download its runtime again?',
        '',
        `Runtime download: ${formatDownloadTotal(status.repairFacts) || 'size unavailable'}`,
        ...parts.flatMap((part) => part.lines.map((line) => `${line.text}${line.code}`)),
        '',
        'The model is kept. If a model or voice detection file needs to be downloaded again, AvaNevis will ask first.',
        'Audio stays on this device.',
        'You can cancel at any time. Saved recordings and any working Parakeet v3 setup are kept.',
      ].join('\n');
    }

    /**
     * What a yes to these facts covers, for main: the model and voice detection bytes that were shown. Null
     * when they name none. Main asks again when it would fetch more.
     */
    function getAcceptedParakeetDownload(downloadFacts) {
      const accepted = {};
      for (const { kind, bytes } of downloadFacts?.parts || []) {
        if ((kind === 'model' || kind === 'vad') && Number.isSafeInteger(bytes)) accepted[kind] = (accepted[kind] || 0) + bytes;
      }
      return Object.keys(accepted).length > 0 ? accepted : null;
    }

    /** The question when a repair finds model or voice detection files that must be downloaded again. */
    function getParakeetReplacementConsentMessage({ downloadFacts = null } = {}) {
      const { describeDownloadFacts, formatDownloadTotal } = downloadFactsHelpers();
      const { parts } = describeDownloadFacts(downloadFacts);
      const lines = [
        'Download Parakeet v3 files to finish Repair?',
        '',
        'Some installed files could not be reused.',
        `Download: ${formatDownloadTotal(downloadFacts) || 'size unavailable'}`,
      ];
      for (const part of parts) {
        lines.push('', part.heading);
        for (const line of part.lines) {
          lines.push(`${line.text}${line.code}`);
        }
      }
      lines.push(
        '',
        'Audio stays on this device.',
        'You can cancel at any time. Saved recordings and any working Parakeet v3 setup are kept.',
      );
      return lines.join('\n');
    }

    return {
      ENGINE_PARAKEET,
      NVIDIA_NOT_READY_MESSAGE,
      ENGINE_QWEN3_ASR,
      ENGINE_TINYASR,
      ENGINE_NAMES,
      AUTO_DETECT_LANGUAGE,
      PARAKEET_SUPPORTED_LANGUAGES,
      QWEN3_ASR_MODELS,
      QWEN3_ASR_DEFAULT_MODEL_ID,
      QWEN3_ASR_MAX_CONTEXT_CHARS,
      QWEN3_ASR_SUPPORTED_LANGUAGES,
      LANGUAGE_ORDER,
      sortLanguages,
      normalizeActiveEngine,
      normalizeQwenModelId,
      clampQwenContextTerms,
      sanitizeQwenContextTermsForRequest,
      normalizeTranscriptionEnginePreferences,
      updateTranscriptionEnginePreferences,
      snapshotTranscriptionSelection,
      normalizeTranscriptionLanguage,
      isSupportedTranscriptionLanguage,
      getTranscriptionLanguageLabel,
      buildTranscriptionLanguageOptions,
      resolveTranscriptionLanguagePreference,
      resolveTranscriptionResumeAvailability,
      unsupportedLanguageReason,
      buildOrdinaryRetryOptions,
      getChosenNvidiaVersion,
      buildSetupCancellationOptions,
      buildParakeetGpuGuidance,
      buildParakeetSettingsView,
      buildParakeetSetupClarityText,
      getParakeetDownloadConsentMessage,
      getParakeetRepairConsentMessage,
      getAcceptedParakeetDownload,
      getParakeetReplacementConsentMessage,
      describeQwen3AsrModel,
      describeQwenDeviceShort,
      formatActiveTranscriptionEngineLabel,
      getQwen3AsrRemoveConfirmMessage,
      buildQwen3AsrSettingsView,
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
