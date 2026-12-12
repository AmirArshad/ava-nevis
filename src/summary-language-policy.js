'use strict';

// Keep this matrix aligned with backend/summaries/summary_language.py.
const SUMMARY_LANGUAGE_POLICY_VERSION = 'summary-language-v5';
const SUMMARY_LANGUAGE_NAMES = Object.freeze({
  en: 'English', es: 'Spanish', fr: 'French', de: 'German',
  zh: 'Chinese', ja: 'Japanese', it: 'Italian', pa: 'Panjabi',
  hi: 'Hindi', ko: 'Korean', pt: 'Portuguese',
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
