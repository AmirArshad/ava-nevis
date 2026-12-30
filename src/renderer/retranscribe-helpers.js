/**
 * What the Retranscribe window offers and says: the languages, the models for one of them with a reason each, and what
 * the choice loses. No page access. The choice counts for one recording and changes no setting.
 */
(function initRetranscribeHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./language-model-helpers'), require('./language-choice-helpers'), require('./transcription-retry-helpers'));
    return;
  }
  root.retranscribeHelpers = factory(root.languageModelHelpers, root.languageChoiceHelpers, root.transcriptionRetryHelpers);
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildRetranscribeHelpers(models, languageChoices, retryHelpers) {
  'use strict';

  const { ENGINE_PARAKEET, ENGINE_QWEN3_ASR, ENGINE_TINYASR, PARAKEET_MODEL_ID } = models;
  const AUTO = 'auto';
  // TinyASR gives the time of whole parts only in these languages, not of words.
  const COARSE_SPEAKER_LANGUAGES = Object.freeze(['ja', 'ko', 'th', 'lo', 'my', 'yue', 'zh', 'zh-Hant']);
  const REASONS = Object.freeze({
    [ENGINE_PARAKEET]: 'Detects the language automatically for 25 European languages.',
    [ENGINE_TINYASR]: 'Small download that uses little storage and needs no graphics card.',
    'qwen3-asr-0.6b': 'Smaller download and uses less memory than Qwen3-ASR 1.7B.',
    'qwen3-asr-1.7b': 'More accurate transcripts when this device has enough memory.',
  });

  /** Whether the recording has a transcript. A row of the list comes without its text. */
  const hasTranscript = (meeting) => Boolean(meeting?.transcriptionStatus === 'completed' || meeting?.transcriptionResult || meeting?.ai?.diarization);

  /** Whether the last try kept the transcript because the file is damaged. Only then main lets a new one miss words. */
  function isPartlyReadable(meeting, readCode) {
    return hasTranscript(meeting) && meeting.transcriptionStatus === 'failed' && readCode(meeting.transcriptionError) === 'RECORDING_PARTLY_READABLE';
  }

  const getChoiceContext = (context) => retryHelpers.getChoiceContext(context);

  /** The languages of the list in the order of the app. Auto-detect comes first where the rules allow it. */
  function listLanguages(context) {
    const choice = getChoiceContext(context);
    const codes = models.listOfferedLanguages(choice);
    return languageChoices.allowsAutoDetect(context.preferences || {}, choice) ? [AUTO, ...codes] : codes;
  }

  /** The language that the transcript was made in, else the one saved with the recording, else the usual one. */
  function getFirstLanguage(meeting, context) {
    const offered = listLanguages(context);
    const result = meeting.transcriptionResult;
    // A recording that a scan found has a guessed language, which says nothing.
    const known = meeting.model === 'unknown' ? [] : [
      result && meeting.detectedLanguage, result?.detectedLanguage, result?.language, meeting.transcriptionRequest?.language, meeting.language,
    ];
    const code = known.map(models.normalizeLanguageCode).find((language) => language && language !== AUTO && offered.includes(language));
    if (code) return code;
    const usual = languageChoices.getUsualLanguage(context.preferences || {}, getChoiceContext(context));
    return offered.includes(usual) ? usual : offered[0];
  }

  /** The models for a language, the recommended one first: `[{ modelId, name, isRecommended, reason }]`. */
  function listModels(language, context) {
    const choice = getChoiceContext(context);
    const build = { ...choice, qwenModelId: languageChoices.getQwenModelId(context.preferences || {}, choice) };
    const listed = language === AUTO ? [{ modelId: PARAKEET_MODEL_ID, isRecommended: true }] : models.listLanguageModels(language, build);
    return listed.map(({ modelId, isRecommended }) => ({
      modelId, isRecommended, name: models.getModelName(modelId), reason: REASONS[modelId] || REASONS[models.getModelEngine(modelId)],
    }));
  }

  /**
   * What a person must know before the start. `canFindSpeakers` is false when no model of this computer adds speaker
   * names, and `isPartlyReadable` true when an earlier try found the file damaged.
   */
  function listNotes({ meeting, modelId, language, context, canFindSpeakers = true, isPartlyReadable: missesWords = false }) {
    const engine = models.getModelEngine(modelId);
    const notes = [];
    if (missesWords) notes.push('Only a part of this recording can be read, because its file is damaged. The new transcript will miss words that the current one has.');
    if (!canFindSpeakers) {
      notes.push('On a computer without an NVIDIA graphics card, no model adds speaker names.');
    } else if (engine === ENGINE_QWEN3_ASR) {
      notes.push(`Qwen3-ASR doesn’t add speaker names.${['zh', 'yue'].includes(language) ? ' Choose TinyASR for speaker names.' : ''}`);
    } else if (engine === ENGINE_TINYASR && COARSE_SPEAKER_LANGUAGES.includes(language)) {
      notes.push('Speaker names are less exact in this language: the text in one part can belong to more than one person.');
    }
    const { note } = retryHelpers.describeNewChoice(meeting, context, { modelId, language });
    return note ? [...notes, note] : notes;
  }

  return { AUTO, getFirstLanguage, hasTranscript, isPartlyReadable, listLanguages, listModels, listNotes };
}));
