'use strict';

// Keep these lists aligned with backend/summaries/summary_language.py (a test compares them).
// A summary can be written in every language of Parakeet v3 and Qwen3-ASR, and in Punjabi for
// recordings of the retired Whisper engine. Sorted by name.
const SUMMARY_LANGUAGE_POLICY_VERSION = 'summary-language-v6';
const SUMMARY_LANGUAGE_NAMES = Object.freeze({
  ar: 'Arabic', bg: 'Bulgarian', yue: 'Cantonese', zh: 'Chinese',
  hr: 'Croatian', cs: 'Czech', da: 'Danish', nl: 'Dutch',
  en: 'English', et: 'Estonian', fil: 'Filipino', fi: 'Finnish',
  fr: 'French', de: 'German', el: 'Greek', hi: 'Hindi',
  hu: 'Hungarian', id: 'Indonesian', it: 'Italian', ja: 'Japanese',
  ko: 'Korean', lv: 'Latvian', lt: 'Lithuanian', mk: 'Macedonian',
  ms: 'Malay', mt: 'Maltese', fa: 'Persian', pl: 'Polish',
  pt: 'Portuguese', pa: 'Punjabi', ro: 'Romanian', ru: 'Russian',
  sk: 'Slovak', sl: 'Slovenian', es: 'Spanish', sv: 'Swedish',
  th: 'Thai', tr: 'Turkish', uk: 'Ukrainian', vi: 'Vietnamese',
});

const CHAT_MODELS = new Set([
  'qwen3.5-9b-q4-k-m', 'qwen3.5-4b-q4-k-m', 'gemma-4-e4b', 'gemma-4-12b',
  'bonsai-2-9b-q2-0', 'bonsai-2-27b-q2-0', 'bonsai-2.5-27b-q2-0', 'ministral-3-14b',
  'gemma-4-26b-a4b', 'qwen3.8-27b', 'qwen4-35b-a3b', 'inkling-2-mini',
]);

function getSummaryLanguagePolicy(modelId, platform, arch) {
  const supportedRuntime = (platform === 'win32' && arch === 'x64')
    || (platform === 'darwin' && arch === 'arm64')
    || (platform === 'linux' && arch === 'x64');
  const chatReady = supportedRuntime && CHAT_MODELS.has(modelId);
  const languages = chatReady ? Object.keys(SUMMARY_LANGUAGE_NAMES) : [];
  return {
    version: SUMMARY_LANGUAGE_POLICY_VERSION,
    modelId,
    chatReady,
    languages,
    names: { ...SUMMARY_LANGUAGE_NAMES },
  };
}

module.exports = { SUMMARY_LANGUAGE_POLICY_VERSION, SUMMARY_LANGUAGE_NAMES, getSummaryLanguagePolicy };
