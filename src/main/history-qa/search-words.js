'use strict';

/**
 * A question in another language than its recordings. The first search says so with a
 * `wordRequest` (`backend/history_qa/search_words.py`). Once the server for the answer runs, one
 * short call asks it for the search words in those languages, and the search runs again with them.
 * Whatever goes wrong here, the first search stands. Only a Stop ends the question.
 */

const { buildClearedHuggingFaceTokenEnv, buildHuggingFaceOfflineEnv } = require('../../main-process-helpers');

// Python gives up on the server after 8 seconds. This also covers its own start.
const WORDS_TIMEOUT_MS = 10 * 1000;
const RECORDINGS_LANGUAGE_HINT = 'recordings_in_other_language';
const MAX_HINT_LANGUAGES = 2;

const isLanguageCode = (value) => typeof value === 'string' && /^[a-z]{2,3}$/.test(value);

/** The languages of a hint, as far as they are codes. At most two. */
function readHintLanguages(value) {
  return Array.isArray(value) ? value.filter(isLanguageCode).slice(0, MAX_HINT_LANGUAGES) : [];
}

/** The hint of an answer that found nothing in recordings that are mostly in other languages. */
function buildRecordingsLanguageHint(retrieved) {
  const hintLanguages = readHintLanguages(retrieved?.mostlyIn);
  return hintLanguages.length > 0 ? { languageHint: RECORDINGS_LANGUAGE_HINT, hintLanguages } : {};
}

/** True until the model was asked, once for every question. */
function needsSearchWords({ chatTurn }) {
  return Boolean(chatTurn.retrieved?.wordRequest && !chatTurn.search?.extraSearchWords);
}

function createSearchWords({ runPythonStdinJson, searchWithWords }) {
  return async function addSearchWords({ chatTurn, question, registrar, signal, serverUrl, serverToken, inferenceDescriptor }) {
    let words = [];
    try {
      const reply = await runPythonStdinJson({
        moduleName: 'history_qa.search_words',
        args: ['--stdin-json'],
        payload: { question: question.replace(/\s+/g, ' '), ...chatTurn.retrieved.wordRequest, serverUrl, serverToken, inferenceDescriptor },
        env: buildClearedHuggingFaceTokenEnv(buildHuggingFaceOfflineEnv()),
        timeoutMs: WORDS_TIMEOUT_MS,
        registrar,
        threadId: chatTurn.thread.id,
      });
      if (Array.isArray(reply?.words)) words = reply.words;
    } catch (error) {
      registrar.throwIfCancelled();
      console.warn('Could not get search words in the language of the recordings:', error?.message || error);
    }
    registrar.throwIfCancelled();
    // That process has ended. A later cancel must not signal its number again.
    registrar.register(null);
    await searchWithWords({ chatTurn, words, signal });
    registrar.throwIfCancelled();
  };
}

module.exports = {
  RECORDINGS_LANGUAGE_HINT, buildRecordingsLanguageHint, createSearchWords, needsSearchWords, readHintLanguages,
};
