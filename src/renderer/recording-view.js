// Where the open recording stands. There is one view of it, and it is moved: Home and History show the same element.
// The audio element is not part of it, so that nothing that plays is ever touched by a move.

/**
 * `place` is the page that holds the view. `panes` are its two places, null until the page has started. `restoring` is
 * the jump that brings the text back to `reading`, until the person was seen to read there.
 */
// `fresh`: the recordings made since the app started whose transcript has not been ready yet. `opening` ends when the
// ones that are ready have been opened or left closed.
const recordingView = { place: 'history', panes: null, reading: null, restoring: null, fresh: new Set(), opening: Promise.resolve() };

function setupRecordingView() {
  // On Home the view stands beside the list, or in its place where both do not fit.
  const split = document.createElement('div');
  split.className = 'home-recent';
  activityListEl.before(split);
  const pane = document.createElement('section');
  pane.className = 'home-recording';
  pane.setAttribute('aria-labelledby', 'meeting-title');
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'home-recording-back';
  back.textContent = 'Recordings';
  back.setAttribute('aria-label', 'Back to recordings');
  back.addEventListener('click', () => { void closeRecording(); });
  pane.append(back);
  const column = document.createElement('div');
  column.className = 'home-list';
  column.append(document.querySelector('.activity-header'), activityListEl, activityShowAllItem ||= createActivityShowAll());
  const empty = document.createElement('div');
  empty.className = 'home-empty home-nothing-open';
  const logo = document.createElement('img');
  logo.src = 'logo.png';
  logo.alt = '';
  const text = document.createElement('p');
  text.textContent = 'Select a recording to view it';
  empty.append(logo, text);
  split.append(column, createLibraryCopyNote(), pane, empty);

  const link = document.createElement('button');
  link.type = 'button';
  link.className = 'open-in-history';
  link.textContent = 'Open in Library';
  link.addEventListener('click', showOpenRecordingInHistory);
  document.querySelector('.meeting-title-line').append(link);

  mountLanguageDoubt();
  document.addEventListener('keydown', closeRecordingOnEscape);
  recordingView.panes = { history: document.querySelector('.history-content'), record: pane };
  // The app starts on Home.
  placeRecordingView('record');
}

/** Everything else that is open takes the key first, and so does a field. */
function closeRecordingOnEscape(event) {
  if (event.key !== 'Escape' || event.defaultPrevented || currentMeetingId === null) return;
  if (recordingView.place !== 'record' || !isRecordingViewShown()) return;
  if (isKeyboardShortcutDialogOpen() || downloadsIndicatorPopoverOpen || updatePopoverOpen || getOpenErrorText()) return;
  if (event.target.closest?.('textarea, select, input:not([type="range"])')) return;
  event.preventDefault();
  void closeRecording();
}

/** Whether the person sees the open recording, on Home or in History. */
function isRecordingViewShown() {
  const page = document.getElementById(`${recordingView.place}-tab`);
  return Boolean(page?.classList.contains('active')) && !(recordingView.place === 'history' && isBehindRecentlyDeleted());
}

/** Shows the view or takes it away, in whichever place it stands. */
function setRecordingViewOpen(open) {
  meetingDetails.style.display = open ? 'flex' : 'none';
  document.getElementById('meeting-details-empty').style.display = open ? 'none' : 'flex';
  recordingView.panes?.record.parentElement.classList.toggle('has-open-recording', open);
}

/** The text of the open tab, and the box that scrolls it: its own, or one around it in a narrow window. */
function findReading() {
  const text = document.getElementById(activeHistoryDetailTab === 'summary' ? 'meeting-summary' : 'meeting-transcript');
  let box = text;
  while (box && (box.scrollHeight <= box.clientHeight + 1 || !/auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
  return { text, box };
}

/** Remembers which part of the text stands at the top. The two places are not equally wide, so a distance says nothing. */
function noteReading() {
  if (!recordingView.panes || !isRecordingViewShown()) return;
  // The text is still on its way to its place, so where it stands now is not where the person was reading.
  if (recordingView.restoring === transcriptJump) return;
  recordingView.restoring = null;
  recordingView.reading = null;
  const { text, box } = findReading();
  if (!box?.scrollTop) return;
  const { top } = box.getBoundingClientRect();
  const parts = text.children;
  let [low, high] = [0, parts.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (parts[middle].getBoundingClientRect().bottom > top + 1) high = middle;
    else low = middle + 1;
  }
  const place = parts[low]?.getBoundingClientRect();
  // Between two parts it is the lower one, which then begins a little below the top.
  if (place) recordingView.reading = { part: parts[low], share: (top - place.top) / place.height };
}

function restoreReading() {
  const { reading } = recordingView;
  if (!reading) return;
  jumpInTranscript(() => {
    const { text, box } = findReading();
    if (!box || !text.contains(reading.part)) return;
    const place = reading.part.getBoundingClientRect();
    box.scrollTop += place.top + place.height * reading.share - box.getBoundingClientRect().top;
  });
  recordingView.restoring = transcriptJump;
}

/** Moves the view to the page that is shown now. `moveBefore` keeps the focus, a half typed name and what is open. */
function placeRecordingView(tab) {
  const pane = recordingView.panes?.[tab];
  if (!pane) return;
  if (recordingView.place === tab) {
    // It was left before the text stood in its place, and nothing is corrected while it is out of sight.
    if (recordingView.restoring !== null) restoreReading();
    return;
  }
  recordingView.place = tab;
  closeRecordingFacts();
  pane.moveBefore(meetingDetails, null);
  // Recently Deleted stands in front of it in History, and nothing may play where nobody can stop it.
  if (!isRecordingViewShown()) {
    // A voice sample that waits for the file is not playing yet, so a pause alone does not end it.
    stopSpeakerPreview?.();
    document.getElementById('audio-player').pause();
  } else {
    restoreReading();
  }
}

/** Closes the open recording on both pages. A focus that was on it, or nowhere, goes back to its row. */
async function closeRecording() {
  const id = String(currentMeetingId);
  const selection = ++meetingSelectionRequestEpoch;
  await historySpeakers?.flushPendingSaves();
  if (selection !== meetingSelectionRequestEpoch) return;
  historySpeakers?.reportLostNames();
  document.dispatchEvent(new Event('history-selection-changed'));
  const takesFocus = isFocusOfOpenRecording();
  forgetOpenRecording();
  meetingList.querySelectorAll('.meeting-item').forEach((item) => markOpenMeetingRow(item, false));
  markOpenActivityRow();
  if (takesFocus) focusHomeRow(id);
}

/** Whether the focus is on the open recording, on the list of Home, or nowhere. */
function isFocusOfOpenRecording() {
  const { activeElement } = document;
  return activeElement === document.body || meetingDetails.contains(activeElement) || Boolean(recordingView.panes?.record.parentElement.contains(activeElement));
}

/** The rows that open a recording. The one of a running capture does not. */
function getHomeRows() {
  return [...activityListEl.querySelectorAll('.activity-row')].filter((row) => row.querySelector('.activity-row-open'));
}

/** The row of the recording, else the one that took its place, else the button of Home: never one that stops a capture. */
function focusHomeRow(meetingId, place = 0) {
  const rows = getHomeRows();
  const row = rows.find((item) => item.dataset.meetingId === meetingId) || rows[Math.min(place, rows.length - 1)];
  (row?.querySelector('.activity-row-open') || document.querySelector('.rail-btn[data-tab="record"]')).focus();
}

/** Takes the open recording out of the page, after it was closed or deleted. */
function forgetOpenRecording() {
  closeActiveTagPopover();
  closeRecordingMenu();
  closeRecordingFacts();
  closeInlineTitleEditor({ headingId: 'meeting-title', editBtnId: 'meeting-title-edit', formId: 'meeting-title-edit-form' });
  setMeetingAudioSource(null);
  setRecordingViewOpen(false);
  currentMeetingId = null;
  clearHistorySpeakers();
}

function showOpenRecordingInHistory() {
  activateTab('history');
  meetingList.querySelector('.meeting-item.selected')?.scrollIntoView({ block: 'nearest' });
  focusOpenRecordingTitle();
}

function focusOpenRecordingTitle() {
  const title = document.getElementById('meeting-title');
  title.tabIndex = -1;
  title.focus({ preventScroll: true });
}

/** Shows the view from its top after a row of Home was pressed. Where it took the place of the list, the focus goes along. */
function revealRecordingOnHome() {
  recordingView.panes.record.scrollTop = 0;
  const { activeElement } = document;
  if (!activityListEl.contains(activeElement)) return;
  if (!activityListEl.checkVisibility() || activeElement.matches(':focus-visible')) focusOpenRecordingTitle();
}

/** Whether a recording could open beside the list of Home and take nothing from the person. The place is there only then. */
function isPlaceOnHomeFree() {
  return currentMeetingId === null && !isCapturing() && !isRecentlyDeletedOpen() && !activeOpenTagPopover
    && document.querySelector('.home-nothing-open').checkVisibility();
}

/**
 * Opens a new recording, or an imported file, on Home, the first time its transcript is ready and only if nothing is open.
 * Of several the first one ready opens, however fast each is read; the next one gets its turn only when that one is gone
 * or cannot be read. `listed` is the read of the list that holds them.
 */
function showFreshRecordings(meetingIds, listed) {
  const before = recordingView.opening;
  const open = async () => {
    await listed;
    const selection = meetingSelectionRequestEpoch;
    const waiting = meetingIds.map(String).filter((id) => recordingView.fresh.delete(id) && isPlaceOnHomeFree());
    await before;
    for (const id of waiting) await showFreshRecording(id, selection);
  };
  recordingView.opening = open().catch((error) => console.warn('Could not open the new recording:', error));
}

/**
 * It is read first, so that a recording which starts meanwhile, or a click, is seen before anything is shown. The focus
 * stays. `selection` is from when it was ready: whatever was opened since then keeps it closed.
 */
async function showFreshRecording(id, selection) {
  if (selection !== meetingSelectionRequestEpoch || !isPlaceOnHomeFree()) return;
  // Where it cannot be read, a click on its row says so.
  if (!await fetchMeetingDetailsCoalesced(id, { storePrefetch: true }).catch(() => null)) return;
  if (selection !== meetingSelectionRequestEpoch || !isPlaceOnHomeFree() || !findMeetingById(id)) return;
  activateHistoryDetailTab('transcript');
  recordingView.panes.record.scrollTop = 0;
  await selectMeeting(id);
}

/** Opens a recording of the list beside it, on its summary when it has one. */
async function openRecentRecording(meetingId) {
  // A recording that was just saved can have a row before History has it.
  if (!findMeetingById(meetingId)) {
    const selection = meetingSelectionRequestEpoch;
    await loadMeetingHistory();
    // Another one was opened in the meantime.
    if (selection !== meetingSelectionRequestEpoch) return;
  }
  if (!meetingIdsEqual(currentMeetingId, meetingId)) {
    activateHistoryDetailTab(findMeetingById(meetingId)?.ai?.summary?.markdownPath ? 'summary' : 'transcript');
  }
  await selectMeeting(meetingId, { reveal: true });
}
