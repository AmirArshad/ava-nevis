// Asks before recordings are deleted, and says where they went.

/** The question must open at once. After this time it opens without what Chat says. */
const CHAT_LOOKUP_MS = 400;

let deleteQuestionPending = false;

/** The recordings whose delete runs. Their rows stay until it is done. */
const deletingMeetingIds = new Set();

/** Runs a delete that was agreed to. Until it ends nobody is asked about these recordings again. */
async function whileDeleting(ids, work) {
  const keys = ids.map(String);
  keys.forEach((id) => deletingMeetingIds.add(id));
  try {
    await work();
  } finally {
    keys.forEach((id) => deletingMeetingIds.delete(id));
  }
}

async function lookUpCitedInChat(ids) {
  if (typeof window.electronAPI?.listChatThreads !== 'function') return null;
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, CHAT_LOOKUP_MS, null); });
  try {
    // Read-only: a question that may be cancelled does not repair the chats on disk.
    const reply = await Promise.race([window.electronAPI.listChatThreads({ readOnly: true }), late]);
    return window.deleteQuestionHelpers.isCitedInChat(reply?.threads, ids);
  } catch (error) {
    console.warn('Could not look up whether Chat cites the recording:', error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `recordings` is `[{ id, title }]`. The caller deletes exactly these when the answer is true. `hidden` is how
 * many of them the list does not show at the moment.
 */
async function askBeforeDelete(recordings, { hidden = 0 } = {}) {
  // A second click waits for the first question, and no other question is closed by this one.
  if (deleteQuestionPending || isQuestionDialogOpen()) return false;
  if (recordings.some(({ id }) => deletingMeetingIds.has(String(id)))) return false;
  deleteQuestionPending = true;
  const trigger = document.activeElement;
  const row = getMeetingListFocus();
  try {
    const citedInChat = await lookUpCitedInChat(recordings.map(({ id }) => id));
    if (isQuestionDialogOpen()) return false;
    const answer = await showQuestionDialog(window.deleteQuestionHelpers.describeDeleteQuestion({
      titles: recordings.map(({ title }) => title), citedInChat, hidden,
    }));
    // The list hands the focus on when the row of the focused button goes, or was built again meanwhile.
    if (trigger?.isConnected) trigger.focus?.({ preventScroll: true });
    else restoreMeetingListFocus(row);
    return answer === 'delete';
  } finally {
    deleteQuestionPending = false;
  }
}

/** After deletes that succeeded. `titles` are those of the recordings. */
function tellDeleted(titles) {
  if (titles.length === 0) return;
  const text = window.deleteQuestionHelpers.describeMoved(titles);
  addLog(text);
  showAppToast(text, 'info');
}
