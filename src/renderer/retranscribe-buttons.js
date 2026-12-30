// What opens the Retranscribe window: a button beside the tabs of the open recording, an item of its menu, and one in
// the menu of a row.

/** The two buttons of the open recording, null until the page has started. */
const retranscribeButtons = { tab: null, menu: null };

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
  Object.assign(retranscribeButtons, { tab, menu });
  drawRetranscribeButtons(null);
}

/** A finished recording can be transcribed again. One that failed or waits has its own button in place of the transcript. */
function drawRetranscribeButtons(meeting) {
  const canStart = meeting?.transcriptionStatus === 'completed' && !isTranscriptionRunning(meeting) && heldTranscriptId !== String(meeting.id);
  for (const button of [retranscribeButtons.tab, retranscribeButtons.menu]) if (button) button.hidden = !canStart;
}

/** The entry of a row's menu, or null while the row has work to cancel or a first transcription to start. */
function getRowRetranscribeEntry(row) {
  if (!['ready', 'completed'].includes(row.status) || row.actions.length) return null;
  return { label: 'Retranscribe', run: () => openRetranscribeWindow(findMeetingById(row.meetingId)) };
}
