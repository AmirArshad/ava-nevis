'use strict';

/**
 * The language of the answers in a chat. Python reads the texts and the model says when the user
 * asks for a language (`backend/history_qa/answer_language.py`). This file picks what a question
 * takes along, because the model itself only sees the last turns, and reads what comes back.
 */

const { SUMMARY_LANGUAGE_NAMES } = require('../../summary-language-policy');

const MAX_SAMPLE_TURNS = 3;
const MAX_SAMPLE_CHARS = 1000;
const MAX_UNSEEN = 3;
const MAX_NAMED = 5;
// Chinese, Japanese and Thai have no spaces between words, and Korean adds endings to a word.
const NO_WORD_BORDERS = /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const MODEL_HINTS = { english: 'model_best_in_english', unstated: 'model_language_unstated' };
const MODEL_LANGUAGE_HINTS = Object.values(MODEL_HINTS);

const toWords = (text) => ` ${(text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || []).join(' ')} `;

let languageNames = null;

/**
 * What to look for in a message to see that it names a language, in any language. The names are
 * from the Intl of the app. It answers in English for the few languages that it lacks, so a name
 * in one of those is not noticed.
 */
function getLanguageNames() {
  if (languageNames) return languageNames;
  const codes = Object.keys(SUMMARY_LANGUAGE_NAMES);
  const parts = new Map(codes.map((code) => [code, new Set()]));
  for (const locale of codes) {
    const inLocale = new Intl.DisplayNames([locale], { type: 'language' });
    for (const code of codes) {
      const name = toWords(inLocale.of(code)).trim();
      if (NO_WORD_BORDERS.test(name)) parts.get(code).add(name);
      // Arabic joins short words like "in" to the article.
      else if (locale === 'ar') parts.get(code).add(name.replace(/^ال/, ''));
      // Endings change: "русский" and "по-русски", "englanti" and "englanniksi".
      else parts.get(code).add(name.length < 6 || name.includes(' ') ? ` ${name} ` : ` ${name.slice(0, Math.max(5, name.length - 2))}`);
    }
  }
  languageNames = [...parts].map(([code, set]) => [code, [...set]]);
  return languageNames;
}

/** The languages that a message names. Whether one is asked for is for the model to say. */
function findNamedLanguages(text) {
  const words = toWords(text);
  return getLanguageNames().filter(([, names]) => names.some((name) => words.includes(name))).map(([code]) => code).slice(0, MAX_NAMED);
}

/** The `chatLanguage` of a question, or null when there is nothing to say about its language. */
function buildChatLanguage(thread, question) {
  const messages = Array.isArray(thread?.messages) ? thread.messages : [];
  const requested = thread?.answerLanguage;
  const samples = [];
  const unseen = [];
  let read = false;
  for (let i = messages.length - 1, turns = 0; i > 0 && turns < MAX_SAMPLE_TURNS; i -= 1) {
    const [question, answer] = [messages[i - 1], messages[i]];
    if (answer.role !== 'assistant' || question.role !== 'user') continue;
    turns += 1;
    // Only an answer is text of the model. The others can be the app's own English.
    const answered = answer.status === 'answered';
    samples.push(question.content.slice(0, MAX_SAMPLE_CHARS));
    if (answered) samples.push(answer.content.slice(0, MAX_SAMPLE_CHARS));
    // Without a match no model ran. After a refused answer the request may be lost, but not when one holds:
    // the message was then checked, and it can be the one that asked.
    read ||= answered || answer.status === 'insufficient_evidence' || (answer.status === 'verification_failed' && Boolean(requested));
    if (!read && unseen.length < MAX_UNSEEN) unseen.unshift(question.content);
  }
  const named = findNamedLanguages(question);
  // One list for each unseen message, because the newest message that asks for a language wins.
  const unseenNamed = unseen.map(findNamedLanguages);
  if (!requested && samples.length === 0 && named.length === 0) return null;
  return {
    ...(requested ? { requested } : {}),
    samples,
    ...(unseen.length > 0 ? { unseen } : {}),
    ...(named.length > 0 ? { named } : {}),
    ...(unseenNamed.some((codes) => codes.length > 0) ? { unseenNamed } : {}),
  };
}

/** Which hint an answer carries: once per chat, for a model that may be weak outside English. */
function pickLanguageHint({ thread, model, qaResult }) {
  const hint = MODEL_HINTS[model?.languageSupport];
  const spoken = [qaResult.messageLanguage, qaResult.answerLanguage].filter(Boolean);
  if (!hint || spoken.every((language) => language === 'en')) return null;
  const shown = (thread?.messages || []).some((message) => MODEL_LANGUAGE_HINTS.includes(message.languageHint));
  return shown ? null : hint;
}

module.exports = { MODEL_LANGUAGE_HINTS, buildChatLanguage, pickLanguageHint };
