// What opens the Retranscribe window: a button beside the tabs of the open recording, an item of its menu, one beside
// Retry after a failure, and an item in the menu of a row.

/** The buttons of the open recording, null until the page has started. */
const retranscribeButtons = { tab: null, menu: null, failed: null };

/** Whether a Retry would be refused again, because the file is damaged and the transcript from before is whole. */
function isKeptForDamagedFile(meeting) {
  return window.retranscribeHelpers.isPartlyReadable(meeting, window.errorMessageHelpers.errorCodeOf);
}

/**
 * After a failure, and for a waiting recording without a saved request: its language is a guess, and when main refuses it
 * because of a request that only main has, the message names this button.
 */
function offersOtherModel(meeting) {
  if (!isMeetingTranscriptionRetryable(meeting) || isAudioOnlyMeeting(meeting)) return false;
  return !isFirstTranscription(meeting) || !meeting.transcriptionRequest;
}

const describeOtherModelButton = (meeting) => (isKeptForDamagedFile(meeting) ? 'Transcribe it anyway' : 'Choose another model');

function setupRetranscribeButtons() {
  const open = () => openRetranscribeWindow(findMeetingById(currentMeetingId));
  const tab = createRetranscribeButton('btn-small', 'Retranscribe', open);
  tab.id = 'retranscribe-btn';
  document.querySelector('.meeting-detail-actions').prepend(tab);
  // In a narrow pane there is no room for the button, so the menu has it.
  const menu = createNarrowMenuItem('Retranscribe');
  menu.id = 'recording-menu-retranscribe';
  menu.addEventListener('click', open);
  document.getElementById('recording-menu-history').after(menu);
  const failed = createRetranscribeButton('btn-small btn-secondary', 'Choose another model', open);
  failed.id = 'retranscribe-other-btn';
  document.getElementById('transcript-retry').append(failed);
  Object.assign(retranscribeButtons, { tab, menu, failed });
  drawRetranscribeButtons(null);
}

/** A finished recording can be transcribed again. After a failure the way to another model stands beside Retry. */
function drawRetranscribeButtons(meeting) {
  const { tab, menu, failed } = retranscribeButtons;
  if (!tab) return;
  const isFree = Boolean(meeting) && !isTranscriptionRunning(meeting) && heldTranscriptId !== String(meeting.id);
  tab.hidden = menu.hidden = !(isFree && meeting.transcriptionStatus === 'completed');
  failed.hidden = !(isFree && offersOtherModel(meeting));
  if (!failed.hidden) writeRetranscribeText(failed, describeOtherModelButton(meeting));
}

/** The entry of a row's menu, or null while the row has work to cancel or a first transcription to start. */
function getRowRetranscribeEntry(row) {
  const meeting = findMeetingById(row.meetingId);
  if (!meeting || row.actions.includes('cancel')) return null;
  const run = () => openRetranscribeWindow(findMeetingById(row.meetingId));
  if (row.actions.includes('retry')) return offersOtherModel(meeting) ? { label: describeOtherModelButton(meeting), run } : null;
  return ['ready', 'completed'].includes(row.status) ? { label: 'Retranscribe', run } : null;
}
