(function initSummaryLanguageHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.summaryLanguageHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildSummaryLanguageHelpers() {
  // Primary names match the transcription control and summary language policy.
  // Region and script tags are displayed separately and are never rewritten.
  const PRIMARY_LANGUAGE_NAMES = Object.freeze({
    en: 'English', es: 'Spanish', fr: 'French', de: 'German',
    zh: 'Chinese', ja: 'Japanese', it: 'Italian', pa: 'Punjabi',
    hi: 'Hindi', ko: 'Korean', pt: 'Portuguese',
  });
  const UNIDENTIFIED_LANGUAGE = /^(?:auto|und|undetermined|unknown|zxx|mul|mis|none|null|na|n\/a)$/i;
  const SUMMARY_RECORD_FIELDS = [
    'markdownPath', 'jsonPath', 'language', 'languageSource', 'status',
    'modelId', 'sourceTranscriptHash', 'languagePolicyVersion',
  ];

  // "Same as the recording", as the setting `summaryLanguage` and as a choice in the summary window.
  const SAME_AS_RECORDING = 'recording';

  // Every sentence of the rules below. Names go in the braces; nothing else is put together.
  const SUMMARY_LANGUAGE_TEXTS = Object.freeze({
    sameAsRecording: 'Same as the recording',
    sameAsRecordingNamed: 'Same as the recording ({language})',
    replacesSummary: 'This replaces the summary in {oldLanguage}.',
    differentLanguage: 'The summary will be written in {language}. The transcript stays in {recordingLanguage}.',
    differentLanguageUnknownRecording: 'The summary will be written in {language}. The transcript stays as it is.',
    modelBestInEnglish: '{model} works best in English.',
    modelBestInEnglishBetter: '{model} works best in English. {betterModel} may write better {language}.',
    modelMayVary: '{model} may write weaker {language}.',
    modelMayVaryBetter: '{model} may write weaker {language}. {betterModel} may write better {language}.',
    useBetterModel: 'Use {betterModel}',
    showModels: 'See the models',
    unsureLanguage: 'Parts of this summary may not be in {language}. Try again or use another model.',
    labelMany: 'Many languages',
    labelEnglish: 'Best in English',
    labelUnstated: 'Other languages may vary',
    labelChatOnly: 'Chat only on this device',
  });

  /** One sentence of a table with its values: `{ key, values, text }`. */
  function buildMessage(texts, key, values = {}) {
    const text = texts[key].replace(/\{(\w+)\}/g, (_match, name) => values[name]);
    return { key, values, text };
  }

  const summaryMessage = (key, values) => buildMessage(SUMMARY_LANGUAGE_TEXTS, key, values);
  const languageName = (code) => resolveLanguageDisplayName(code) || String(code).toUpperCase();

  function reusableSummaryLanguage(meeting, sourceTranscriptHash, policy) {
    const summary = meeting?.ai?.summary;
    return summary?.languageSource === 'userConfirmed'
      && summary.sourceTranscriptHash === sourceTranscriptHash
      && summary.languagePolicyVersion === policy?.version
      && summary.modelId === policy?.modelId
      && policy?.languages?.includes(summary.language)
      ? summary.language : null;
  }

  // The language a recording counts as: the words of its transcript (`textLanguage`, which
  // only `getMeeting(id, { textLanguage: true })` and the Python read return), then the
  // language chosen on Record or reported by the engine, then English. `languages` is the
  // list of the summary language policy. The window and the main process both use this.
  function resolveRecordingLanguage(meeting, languages) {
    return findRecordingLanguage(meeting, languages) || 'en';
  }

  function findSummaryLanguage(value, languages) {
    const code = typeof value === 'string' ? value.trim().toLowerCase().split(/[-_]/)[0] : '';
    return code && Array.isArray(languages) && languages.includes(code) ? code : null;
  }

  /** The same without the fallback: null when nothing says which language it is. */
  function findRecordingLanguage(meeting, languages) {
    return findSummaryLanguage(meeting?.textLanguage, languages) || findSummaryLanguage(meeting?.language, languages);
  }

  /**
   * What the summary window starts with: 'recording' or a language code. A recording that has a summary
   * starts with the language of that summary, so making it again never changes the language by itself.
   * A summary that followed the recording follows it again. Older summaries only say `userConfirmed`.
   */
  function getStartingSummaryChoice(meeting, { setting, policy } = {}) {
    const languages = policy?.languages;
    const summary = summaryOutputExists(meeting) ? meeting.ai?.summary : null;
    const summaryLanguage = findSummaryLanguage(summary?.language, languages);
    if (summaryLanguage) {
      if (summary.languageSource === 'chosen') return summaryLanguage;
      const followsRecording = summary.languageSource === SAME_AS_RECORDING
        || summaryLanguage === resolveRecordingLanguage(meeting, languages);
      return followsRecording ? SAME_AS_RECORDING : summaryLanguage;
    }
    return findSummaryLanguage(setting, languages) || SAME_AS_RECORDING;
  }

  /** The language a choice of the window stands for. */
  function resolveSummaryChoice(meeting, choice, policy) {
    const chosen = findSummaryLanguage(choice, policy?.languages);
    return {
      language: chosen || resolveRecordingLanguage(meeting, policy?.languages),
      source: chosen ? 'chosen' : SAME_AS_RECORDING,
      recordingLanguage: findRecordingLanguage(meeting, policy?.languages),
    };
  }

  /** The language fields of the `generate-summary` request. Main finds the language of the recording itself. */
  function buildSummaryLanguageRequest(meeting, choice, policy) {
    const { language, source } = resolveSummaryChoice(meeting, choice, policy);
    return { summaryLanguage: language, summaryLanguageSource: source };
  }

  /** What the window says about the choice before it starts. */
  function getSummaryChoiceMessages(meeting, choice, policy) {
    const { language, source, recordingLanguage } = resolveSummaryChoice(meeting, choice, policy);
    const messages = [];
    if (recordingLanguage && language !== recordingLanguage) {
      messages.push(summaryMessage('differentLanguage', {
        language: languageName(language), recordingLanguage: languageName(recordingLanguage),
      }));
    } else if (!recordingLanguage && source === 'chosen') {
      messages.push(summaryMessage('differentLanguageUnknownRecording', { language: languageName(language) }));
    }
    const oldLanguage = summaryOutputExists(meeting)
      ? findSummaryLanguage(meeting.ai?.summary?.language, policy?.languages)
      : null;
    if (oldLanguage && oldLanguage !== language) {
      messages.push(summaryMessage('replacesSummary', { oldLanguage: languageName(oldLanguage) }));
    }
    return messages;
  }

  function canWriteSummariesIn(model, language) {
    return Boolean(model?.languagePolicy?.languages?.includes(language));
  }

  /**
   * The note for a model that may be weak in the language of the summary, or null. `usableModels` are the
   * installed models that can run now. `betterModel` is for this one summary: the setting stays as it is.
   * It is a note and never a gate.
   */
  function getWeakLanguageNote({ model, language, usableModels = [], defaultModelId = '' } = {}) {
    const isWeak = model?.languageSupport === 'english' || model?.languageSupport === 'unstated';
    if (!isWeak || !language || language === 'en') return null;
    const rank = (item) => (item.modelId === defaultModelId ? 0 : (item.retired ? 2 : 1));
    const better = usableModels
      .filter((item) => item.modelId !== model.modelId && item.languageSupport === 'many' && canWriteSummariesIn(item, language))
      .sort((left, right) => rank(left) - rank(right))[0] || null;
    const values = {
      model: model.modelName,
      language: languageName(language),
      ...(better ? { betterModel: better.modelName } : {}),
    };
    const key = model.languageSupport === 'english' ? 'modelBestInEnglish' : 'modelMayVary';
    return {
      ...summaryMessage(better ? `${key}Better` : key, values),
      betterModelId: better ? better.modelId : null,
      action: better
        ? summaryMessage('useBetterModel', { betterModel: better.modelName })
        : summaryMessage('showModels'),
    };
  }

  /** The note on a finished summary that may be partly in another language, or null. */
  function getUnsureSummaryNote(meeting) {
    const summary = meeting?.ai?.summary;
    return summary?.languageCheck === 'unsure' && summary.language
      ? summaryMessage('unsureLanguage', { language: languageName(summary.language) })
      : null;
  }

  /** What the card of a model says about languages, with the link to its maker, or null. */
  function describeSummaryModelLanguages(model) {
    const languages = model?.languagePolicy?.languages;
    if (!Array.isArray(languages) || model.fit?.status === 'unavailable') return null;
    const key = languages.length === 0
      ? 'labelChatOnly'
      : { many: 'labelMany', english: 'labelEnglish', unstated: 'labelUnstated' }[model.languageSupport];
    return key ? { ...summaryMessage(key), makerUrl: model.makerUrl || '' } : null;
  }

  function languageDisplayNames() {
    try {
      return new Intl.DisplayNames(['en'], {
        type: 'language',
        languageDisplay: 'standard',
        fallback: 'none',
      });
    } catch (error) {
      return new Intl.DisplayNames(['en'], { type: 'language' });
    }
  }

  function resolveLanguageDisplayName(code) {
    if (typeof code !== 'string') return null;
    const trimmed = code.trim();
    if (!trimmed || UNIDENTIFIED_LANGUAGE.test(trimmed)) return null;
    const hyphenated = trimmed.replace(/_/g, '-');
    if (!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{2,8})*$/.test(hyphenated)) return null;

    let canonical;
    try {
      canonical = Intl.getCanonicalLocales(hyphenated)[0];
    } catch (error) {
      return null;
    }
    if (!canonical) return null;
    const primary = canonical.split('-')[0].toLowerCase();
    if (UNIDENTIFIED_LANGUAGE.test(primary)) return null;
    if (!canonical.includes('-') && Object.hasOwn(PRIMARY_LANGUAGE_NAMES, primary)) {
      return PRIMARY_LANGUAGE_NAMES[primary];
    }

    let display;
    try {
      display = languageDisplayNames().of(canonical);
    } catch (error) {
      return null;
    }
    if (typeof display !== 'string') return null;
    const name = display.trim();
    if (!name) return null;
    if (name.toLowerCase() === canonical.toLowerCase() || name.toLowerCase() === trimmed.toLowerCase()) {
      return null;
    }
    if (/^(?:unknown|undetermined|unidentified)(?:\s+language)?$/i.test(name)) return null;
    return name;
  }

  function formatTranscriptLanguageCaption(language) {
    const name = resolveLanguageDisplayName(language);
    return {
      visible: true,
      label: 'Language',
      value: name || 'Not identified',
    };
  }

  function summaryOutputExists(meeting) {
    if (!meeting || typeof meeting !== 'object') return false;
    if (typeof meeting.summary === 'string' && meeting.summary.trim()) return true;
    const meta = meeting.ai && meeting.ai.summary;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
    return SUMMARY_RECORD_FIELDS.some((field) => typeof meta[field] === 'string' && meta[field].trim());
  }

  function formatSummaryLanguageCaption(meeting) {
    if (!summaryOutputExists(meeting)) {
      return { visible: false, label: '', value: '' };
    }
    const name = resolveLanguageDisplayName(meeting?.ai?.summary?.language);
    if (!name) {
      return { visible: true, label: 'Summary language', value: 'Not recorded' };
    }
    return { visible: true, label: 'Summary language', value: name };
  }

  function resolveSummaryLanguageHandoff(meetingLanguage, policy = null) {
    const raw = typeof meetingLanguage === 'string' ? meetingLanguage.trim().toLowerCase() : '';
    const supported = Array.isArray(policy?.languages) && policy.languages.length > 0
      ? policy.languages
      : Object.keys(PRIMARY_LANGUAGE_NAMES);
    const primary = raw ? raw.split(/[-_]/)[0] : '';
    if (primary && supported.includes(primary)) {
      return {
        supported: true,
        detectedLanguage: primary,
        detectedLanguageName: PRIMARY_LANGUAGE_NAMES[primary] || resolveLanguageDisplayName(primary),
        message: null,
      };
    }
    const detectedLanguageName = resolveLanguageDisplayName(meetingLanguage);
    if (detectedLanguageName) {
      return {
        supported: false,
        detectedLanguage: primary || raw,
        detectedLanguageName,
        message: `Detected transcript language: ${detectedLanguageName}. Summaries currently support ${supported.length} languages — choose a supported summary output language.`,
      };
    }
    return {
      supported: false,
      detectedLanguage: null,
      detectedLanguageName: null,
      message: `Transcript language was not identified. Summaries currently support ${supported.length} languages — choose a supported summary output language.`,
    };
  }

  return {
    SAME_AS_RECORDING,
    SUMMARY_LANGUAGE_TEXTS,
    buildMessage,
    getStartingSummaryChoice,
    resolveSummaryChoice,
    buildSummaryLanguageRequest,
    getSummaryChoiceMessages,
    getWeakLanguageNote,
    getUnsureSummaryNote,
    describeSummaryModelLanguages,
    reusableSummaryLanguage,
    resolveRecordingLanguage,
    resolveLanguageDisplayName,
    resolveSummaryLanguageHandoff,
    formatTranscriptLanguageCaption,
    formatSummaryLanguageCaption,
  };
}));
