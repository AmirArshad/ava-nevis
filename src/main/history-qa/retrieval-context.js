'use strict';

// What the earlier turns of a chat contribute to the next retrieval.

const { summarizeAssistantForContext } = require('./chat-history');

const GENERIC_SPEAKER_RE = /^(?:speaker(?:\s+|_)\d+|unknown)$/i;

/** Keeps the turns that fit the scope: a turn counts only when every recording it cites does. */
function filterMessagesToScope(modeIsolatedMessages, effectiveScope) {
  const scopedSelectedIds = effectiveScope && effectiveScope.type === 'selected_meetings'
    ? new Set((effectiveScope.meetingIds || []).map(String))
    : null;
  const scopedTags = Array.isArray(effectiveScope?.tags) && effectiveScope.tags.length
    ? new Set(effectiveScope.tags)
    : null;
  const dateFrom = effectiveScope?.dateFrom || '';
  const dateTo = effectiveScope?.dateTo || '';
  const hasScopeFilter = scopedSelectedIds || scopedTags || dateFrom || dateTo;
  const turnMatchesScope = (assistant) => {
    if (!hasScopeFilter) return true;
    if (!Array.isArray(assistant.citations) || !assistant.citations.length) return false;
    return assistant.citations.every((citation) => {
      if (!citation || typeof citation !== 'object') return false;
      if (scopedSelectedIds && !scopedSelectedIds.has(String(citation.meetingId))) return false;
      if (scopedTags && !scopedTags.has(citation.tag)) return false;
      if (dateFrom || dateTo) {
        const day = typeof citation.meetingDate === 'string' ? citation.meetingDate.slice(0, 10) : '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
        if ((dateFrom && day < dateFrom) || (dateTo && day > dateTo)) return false;
      }
      return true;
    });
  };
  return hasScopeFilter ? modeIsolatedMessages.filter((message, index) => {
    if (message.role === 'user') {
      const next = modeIsolatedMessages[index + 1];
      return next?.role === 'assistant' && next.status === 'answered' && turnMatchesScope(next);
    }
    return message.role === 'assistant' && message.status === 'answered'
      && modeIsolatedMessages[index - 1]?.role === 'user' && turnMatchesScope(message);
  }) : modeIsolatedMessages;
}

/** The last question, answer, recordings and speakers, as hints for a follow-up question. */
function summarizePriorTurns(existingMessages) {
  let lastCitedMeetingIds = [];
  let lastCitedPassageKeys = [];
  let lastCitedSpeakers = [];
  let lastAssistantSummary = '';
  let lastQuestion = '';
  let lastAnsweredIdx = -1;
  let lastCitedMsg = null;
  for (let i = existingMessages.length - 1; i >= 0; i -= 1) {
    const msg = existingMessages[i];
    if (msg.role === 'assistant' && msg.status === 'answered') {
      lastAnsweredIdx = i;
      lastAssistantSummary = summarizeAssistantForContext(msg.content);
      if (Array.isArray(msg.citations) && msg.citations.length > 0) {
        lastCitedMsg = msg;
        lastCitedMeetingIds = [...new Set(msg.citations.map((c) => c.meetingId).filter(Boolean))];
      }
      break;
    }
  }
  if (lastAnsweredIdx !== -1) {
    for (let i = lastAnsweredIdx - 1; i >= 0; i -= 1) {
      const msg = existingMessages[i];
      if (msg.role === 'user' && msg.content) {
        lastQuestion = String(msg.content);
        break;
      }
    }
    if (lastCitedMeetingIds.length === 0) {
      for (let i = lastAnsweredIdx - 1; i >= 0; i -= 1) {
        const msg = existingMessages[i];
        if (
          msg.role === 'assistant'
          && msg.status === 'answered'
          && Array.isArray(msg.citations)
          && msg.citations.length > 0
        ) {
          lastCitedMsg = msg;
          lastCitedMeetingIds = [...new Set(msg.citations.map((c) => c.meetingId).filter(Boolean))];
          break;
        }
      }
    }
  } else {
    for (let i = existingMessages.length - 1; i >= 0; i -= 1) {
      const msg = existingMessages[i];
      if (msg.role === 'user' && msg.content) {
        lastQuestion = String(msg.content);
        break;
      }
    }
  }
  lastQuestion = lastQuestion.replace(/\s+/g, ' ').trim();
  if (lastCitedMsg && Array.isArray(lastCitedMsg.citations)) {
    lastCitedPassageKeys = [...new Set(
      lastCitedMsg.citations
        .map((c) => (typeof c?.passageKey === 'string' ? c.passageKey.trim() : ''))
        .filter(Boolean),
    )];
    lastCitedSpeakers = [...new Set(
      lastCitedMsg.citations
        .map((c) => (typeof c?.speaker === 'string' ? c.speaker.trim() : ''))
        .filter((spk) => spk && !GENERIC_SPEAKER_RE.test(spk)),
    )];
  }
  const mentionedText = `${lastQuestion} ${lastAssistantSummary}`.toLowerCase();
  const hasOtherNamedSubject = /\s[A-Z][a-z]{2,}/.test(lastQuestion)
    && !lastCitedSpeakers.some((spk) => mentionedText.includes(spk.toLowerCase()));
  const hintedSpeakers = hasOtherNamedSubject ? [] : lastCitedSpeakers;
  const threadContext = (lastCitedMeetingIds.length > 0 || lastQuestion)
    ? { lastCitedMeetingIds, lastQuestion }
    : null;
  const hasPriorTurnHints = (
    lastCitedPassageKeys.length > 0
    || hintedSpeakers.length > 0
    || Boolean(lastAssistantSummary)
  );
  const priorTurnContext = hasPriorTurnHints
    ? {
        ...(lastQuestion ? { lastQuestion } : {}),
        ...(lastCitedMeetingIds.length > 0 ? { lastCitedMeetingIds } : {}),
        ...(lastCitedPassageKeys.length > 0 ? { lastCitedPassageKeys } : {}),
        ...(hintedSpeakers.length > 0 ? { speakers: hintedSpeakers } : {}),
        ...(lastAssistantSummary ? { lastAssistantSummary } : {}),
      }
    : null;
  return { threadContext, priorTurnContext };
}

module.exports = {
  filterMessagesToScope,
  summarizePriorTurns,
};
