'use strict';

// Chat history turns for the prompt.

const INLINE_CITATION_RE = /\[E\d+(?:\s*[,;/]\s*E\d+)*\]/g;

function getMessageChatMode(message) {
  return message && message.chatMode === 'general' ? 'general' : 'grounded';
}

function sliceMessagesSinceModeSwitch(messages, chatMode) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return [];
  }
  let boundaryIndex = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'assistant' && getMessageChatMode(messages[i]) !== chatMode) {
      boundaryIndex = i + 1;
      break;
    }
  }
  return messages.slice(boundaryIndex);
}

function summarizeAssistantForContext(content) {
  return String(content || '')
    .replace(INLINE_CITATION_RE, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim()
    .slice(0, 280);
}

function buildChatHistoryTurns(messages, chatMode) {
  const isGeneralChat = chatMode === 'general';
  const historyTurns = [];
  for (let i = 0; i + 1 < messages.length; i += 2) {
    const user = messages[i];
    const assistant = messages[i + 1];
    if (
      user.role === 'user'
      && assistant.role === 'assistant'
      && assistant.status === 'answered'
      && getMessageChatMode(assistant) === chatMode
      && user.content
      && assistant.content
    ) {
      const assistantTurn = { role: 'assistant', content: assistant.content };
      if (!isGeneralChat && Array.isArray(assistant.citations) && assistant.citations.length > 0) {
        const citationTitles = assistant.citations
          .map((c) => (typeof c?.meetingTitle === 'string' && c.meetingTitle ? { meetingTitle: c.meetingTitle } : null))
          .filter(Boolean);
        if (citationTitles.length > 0) {
          assistantTurn.citations = citationTitles;
        }
      }
      historyTurns.push({ role: 'user', content: user.content }, assistantTurn);
    }
  }
  return historyTurns;
}

module.exports = {
  sliceMessagesSinceModeSwitch,
  summarizeAssistantForContext,
  buildChatHistoryTurns,
};
