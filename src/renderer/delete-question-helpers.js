// The question before recordings are deleted, and what is said when a delete left files behind.

(function initDeleteQuestionHelpers(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }

  root.deleteQuestionHelpers = factory();
}(typeof globalThis !== 'undefined' ? globalThis : this, function buildDeleteQuestionHelpers() {
  // The one place that says what becomes of the files.
  const WHAT_HAPPENS = {
    one: 'The audio, transcript and any summary are deleted from this computer permanently. This cannot be undone.',
    several: 'Their audio, transcripts and summaries are deleted from this computer permanently. This cannot be undone.',
  };
  const CHAT_KEEPS_WORDS = 'Answers in Chat keep the words they quoted.';

  /** `titles` are those of the recordings that the answer is about. `citedInChat` is null when it is not known: then Chat is named too. */
  function describeDeleteQuestion({ titles, citedInChat = null }) {
    const one = titles.length === 1;
    return {
      title: one ? `Delete "${String(titles[0] || '').trim() || 'Recording without a title'}"?` : `Delete ${titles.length} recordings?`,
      message: [one ? WHAT_HAPPENS.one : WHAT_HAPPENS.several, ...(citedInChat === false ? [] : [CHAT_KEEPS_WORDS])],
      actions: [{ id: 'cancel', label: 'Cancel', kind: 'secondary' }, { id: 'delete', label: 'Delete', kind: 'danger' }],
      cancelId: 'cancel',
    };
  }

  /** Whether an answer in one of the chats quotes one of the recordings, or null when the list does not say. */
  function isCitedInChat(threads, ids) {
    if (!Array.isArray(threads) || threads.some((thread) => !Array.isArray(thread?.citedMeetingIds))) return null;
    const wanted = new Set(ids.map(String));
    return threads.some((thread) => thread.citedMeetingIds.some((id) => wanted.has(String(id))));
  }

  /**
   * `outcomes` are the replies of the deletes that succeeded. Returns the sentence about files that are still
   * there, or null when none is. A count of null is not known, and is said so. With `someFailed` it says how many
   * recordings it is about.
   */
  function describeFilesLeft(outcomes, { someFailed = false } = {}) {
    if (outcomes.some((outcome) => outcome?.filesLeft === null || outcome?.filesKept === null)) {
      const what = outcomes.length > 1 ? `${outcomes.length} recordings ` : someFailed ? '1 recording ' : '';
      return `Deleted ${what}from History. Some files may still be on this computer.`;
    }
    const sum = (key) => outcomes.reduce((total, outcome) => total + (outcome?.[key] || 0), 0);
    const kept = sum('filesKept');
    const count = sum('filesLeft') + kept;
    if (count === 0) return null;
    const one = count === 1;
    const deleted = someFailed ? `Deleted ${outcomes.length === 1 ? '1 recording' : `${outcomes.length} recordings`}.` : 'Deleted.';
    const files = one ? '1 file is in use' : `${count} files are in use`;
    // A later check removes no file while the list is empty, so nothing is promised then.
    const next = kept > 0 ? `${one ? 'stays' : 'stay'} on this computer` : 'will be removed later';
    return `${deleted} ${files} and ${next}.`;
  }

  return { describeDeleteQuestion, isCitedInChat, describeFilesLeft };
}));
