// Asks before recordings are deleted, and says what a delete left behind.

/** The question must open at once. After this time it opens without what Chat says. */
const CHAT_LOOKUP_MS = 400;

let deleteQuestionPending = false;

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

/** `recordings` is `[{ id, title }]`. The caller deletes exactly these when the answer is true. */
async function askBeforeDelete(recordings) {
  // A second click waits for the first question, and no other question is closed by this one.
  if (deleteQuestionPending || isQuestionDialogOpen()) return false;
  deleteQuestionPending = true;
  const trigger = document.activeElement;
  const row = getMeetingListFocus();
  try {
    const citedInChat = await lookUpCitedInChat(recordings.map(({ id }) => id));
    if (isQuestionDialogOpen()) return false;
    const answer = await showQuestionDialog(window.deleteQuestionHelpers.describeDeleteQuestion({
      titles: recordings.map(({ title }) => title), citedInChat,
    }));
    // The list hands the focus on when the row of the focused button goes, or was built again meanwhile.
    if (trigger?.isConnected) trigger.focus?.({ preventScroll: true });
    else restoreMeetingListFocus(row);
    return answer === 'delete';
  } finally {
    deleteQuestionPending = false;
  }
}

/** After deletes that succeeded. `outcomes` are what main said about each. */
function tellFilesLeft(outcomes, options) {
  const text = window.deleteQuestionHelpers.describeFilesLeft(outcomes, options);
  if (!text) return;
  addLog(text, 'warning');
  showAppToast(text, 'info', 8000);
  // A file that stays is shown there.
  if (outcomes.some((outcome) => outcome?.filesKept > 0 || outcome?.filesKept === null)) void refreshHistoryAttention();
}
