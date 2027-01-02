// The question before recordings are deleted, and what is said afterwards.

(function initDeleteQuestionHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.deleteQuestionHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildDeleteQuestionHelpers() {
  const MOVED = {
    one: 'It moves to Recently Deleted and is kept for 30 days. It still uses storage until it is deleted permanently.',
    several: 'They move to Recently Deleted and are kept for 30 days. They still use storage until they are deleted permanently.',
  };
  const CHAT_KEEPS_WORDS = 'Answers in Chat keep the words they quoted.';
  /** When it is not known whether Chat quotes them. */
  const CHAT_MAY_KEEP_WORDS = {
    one: 'If answers in Chat quoted this recording, they keep those words.',
    several: 'If answers in Chat quoted these recordings, they keep those words.',
  };

  function describeHidden(hidden, count) {
    if (!hidden) return [];
    if (count === 1) return ['This recording is hidden by your current search or tag filter.'];
    if (hidden === count) return ['All of these recordings are hidden by your current search or tag filter.'];
    return [`${hidden} of these recordings ${hidden === 1 ? 'is' : 'are'} hidden by your current search or tag filter.`];
  }

  const titleOf = (title) => String(title || '').trim() || 'Untitled recording';

  /** `titles` are those of the recordings that the answer is about. `citedInChat` is null when it is not known. */
  function describeDeleteQuestion({ titles, citedInChat = null, hidden = 0 }) {
    const count = titles.length === 1 ? 'one' : 'several';
    const chat = citedInChat ? CHAT_KEEPS_WORDS : CHAT_MAY_KEEP_WORDS[count];
    return {
      title: count === 'one' ? `Delete "${titleOf(titles[0])}"?` : `Delete ${titles.length} recordings?`,
      message: [...describeHidden(hidden, titles.length), MOVED[count], ...(citedInChat === false ? [] : [chat])],
      actions: [{ id: 'cancel', label: 'Cancel', kind: 'secondary' }, { id: 'delete', label: 'Delete', kind: 'danger' }],
      cancelId: 'cancel',
    };
  }

  /** `titles` are those of the recordings that main moved. */
  function describeMoved(titles) {
    return `Moved ${titles.length === 1 ? `“${titleOf(titles[0])}”` : `${titles.length} recordings`} to Recently Deleted.`;
  }

  /** Whether an answer in one of the chats quotes one of the recordings, or null when the list does not say. */
  function isCitedInChat(threads, ids) {
    if (!Array.isArray(threads) || threads.some((thread) => !Array.isArray(thread?.citedMeetingIds))) return null;
    const wanted = new Set(ids.map(String));
    return threads.some((thread) => thread.citedMeetingIds.some((id) => wanted.has(String(id))));
  }

  return { describeDeleteQuestion, isCitedInChat, describeMoved };
}));
