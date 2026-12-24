'use strict';

/**
 * The language of the answers in a chat. Python reads the texts and the model says when the user
 * asks for a language (`backend/history_qa/answer_language.py`). This file picks what a question
 * takes along, because the model itself only sees the last turns, and reads what comes back.
 */

const MAX_SAMPLE_TURNS = 3;
const MAX_SAMPLE_CHARS = 1000;
const MAX_UNSEEN = 3;
const MODEL_HINTS = { english: 'model_best_in_english', unstated: 'model_language_unstated' };
const MODEL_LANGUAGE_HINTS = Object.values(MODEL_HINTS);

/** The `chatLanguage` of a question, or null when the chat says nothing yet. */
function buildChatLanguage(thread) {
  const messages = Array.isArray(thread?.messages) ? thread.messages : [];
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
    // Without a match no model ran, and after a failed check its request may be lost.
    read ||= answered || answer.status === 'insufficient_evidence';
    if (!read && unseen.length < MAX_UNSEEN) unseen.unshift(question.content);
  }
  const requested = thread?.answerLanguage;
  if (!requested && samples.length === 0) return null;
  return { ...(requested ? { requested } : {}), samples, ...(unseen.length > 0 ? { unseen } : {}) };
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
