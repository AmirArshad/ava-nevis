// The open recording: selection, title, transcript, retry, copy and delete.

let meetingDetailRequestEpoch = 0;
let meetingSelectionRequestEpoch = 0;
let activeHistoryDetailTab = 'transcript';
let activeCitationHighlightTimer = null;
/** Recordings whose transcription was started from the open recording and has not answered yet. */
const panelTranscriptions = new Set();
/** A press of "Transcribe" or "Retry transcription" that first asks an engine for its status. */
const checkingRetryMeetingIds = new Set();
/** The open recording whose text is ready and not read yet, because a capture ran when it was finished. */
let heldTranscriptId = null;

function activateHistoryDetailTab(targetTab) {
  activeHistoryDetailTab = normalizeHistoryDetailTab(targetTab);

  document.querySelectorAll('[data-history-detail-tab]').forEach((button) => {
    const isActive = button.dataset.historyDetailTab === activeHistoryDetailTab;
    button.classList.toggle('active', isActive);
    button.setAttribute('aria-selected', isActive ? 'true' : 'false');
    button.tabIndex = isActive ? 0 : -1;
  });

  updateSpeakerButton();
  // One Copy stands beside the tabs: the one of the open tab.
  document.querySelectorAll('[data-history-copy]').forEach((button) => {
    button.hidden = button.dataset.historyCopy !== activeHistoryDetailTab;
  });

  document.querySelectorAll('.history-detail-panel').forEach((panel) => {
    const isActive = panel.id === `history-${activeHistoryDetailTab}-panel`;
    panel.classList.toggle('active', isActive);
    panel.hidden = !isActive;
  });
}

/** Left, Right, Home and End move between the tabs and open the one they reach. Tab leaves the list. */
function handleHistoryDetailTabKey(event, tabs, index) {
  const target = {
    ArrowLeft: (index - 1 + tabs.length) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1,
  }[event.key];
  if (target === undefined || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  activateHistoryDetailTab(tabs[target].dataset.historyDetailTab);
  tabs[target].focus();
}

function setupHistoryDetailTabs() {
  const tabs = [...document.querySelectorAll('[data-history-detail-tab]')];
  tabs.forEach((button, index) => {
    button.addEventListener('click', () => activateHistoryDetailTab(button.dataset.historyDetailTab));
    button.addEventListener('keydown', (event) => handleHistoryDetailTabKey(event, tabs, index));
  });
  activateHistoryDetailTab(activeHistoryDetailTab);
}

/**
 * `words` were found in the segment. They tell apart the segments that start together. With an
 * `endSec` after `startSec` the segments that follow it up to there are highlighted too.
 */
function highlightTranscriptSegmentAtTime(startSec, words = [], endSec = null) {
  const transcriptEl = document.getElementById('meeting-transcript');
  if (!transcriptEl) {
    return;
  }
  transcriptEl.querySelectorAll('.history-transcript-segment.is-citation-highlight').forEach((el) => {
    el.classList.remove('is-citation-highlight');
  });
  if (activeCitationHighlightTimer) {
    clearTimeout(activeCitationHighlightTimer);
    activeCitationHighlightTimer = null;
  }

  const segmentNodes = [...transcriptEl.querySelectorAll('.history-transcript-segment')];
  if (!segmentNodes.length) {
    return;
  }

  const descriptors = segmentNodes.map((node) => ({
    startSec: node.dataset.startSec !== undefined && node.dataset.startSec !== ''
      ? Number(node.dataset.startSec)
      : null,
    endSec: node.dataset.endSec !== undefined && node.dataset.endSec !== ''
      ? Number(node.dataset.endSec)
      : null,
    node,
  }));

  const closest = descriptors[findClosestTranscriptSegmentIndex(descriptors, startSec)];
  if (!closest) return;

  const holdsWords = ({ node }) => {
    const text = node.querySelector('.history-transcript-text')?.textContent || '';
    return words.every((word) => text.includes(word));
  };
  const matched = descriptors.find((item) => item.startSec === closest.startSec && holdsWords(item)) || closest;
  const matchedNode = matched.node;
  // The midpoint decides, because the times of the segments are rounded.
  const passage = [matched, ...descriptors.slice(descriptors.indexOf(matched) + 1).filter((item) => {
    if (!Number.isFinite(endSec) || endSec <= startSec || item.startSec === null) return false;
    const middle = (item.startSec + (item.endSec ?? item.startSec)) / 2;
    return middle >= matched.startSec && middle <= endSec;
  })].map((item) => item.node);
  window.__transcriptFollow?.leave(); // The place that was asked for stays in sight.
  passage.forEach((node) => node.classList.add('is-citation-highlight'));
  centreTranscriptSegment(matchedNode);
  activeCitationHighlightTimer = setTimeout(() => {
    passage.forEach((node) => node.classList.remove('is-citation-highlight'));
    activeCitationHighlightTimer = null;
  }, 3600);
}

async function openMeetingAtTimestamp(meetingId, startSec = null, detailTab = 'transcript', { words, endSec } = {}) {
  const targetId = String(meetingId || '').trim();
  if (!targetId) {
    return false;
  }

  let meeting = meetings.find((item) => String(item.id) === targetId);
  if (!meeting) {
    const [history, deleted] = await Promise.all([
      loadMeetingHistory(), typeof refreshRecentlyDeleted === 'function' ? refreshRecentlyDeleted() : null,
    ]);
    meeting = meetings.find((item) => String(item.id) === targetId);
    const { CITATION_SENTENCE, listOnlyHere } = window.recentlyDeletedHelpers || {};
    if (!meeting && deleted && !history?.listFailed && listOnlyHere(deleted, meetings).has(targetId)) {
      showAppToast(CITATION_SENTENCE, 'info');
      return false;
    }
  }
  if (!meeting) {
    showAppToast('This recording is no longer in Library.', 'warning');
    return false;
  }

  activateTab('history');
  if (typeof closeRecentlyDeleted === 'function') closeRecentlyDeleted();
  activateHistoryDetailTab(detailTab);

  if (String(currentMeetingId || '') !== targetId) {
    await selectMeeting(targetId);
  } else {
    const transcriptEl = document.getElementById('meeting-transcript');
    if (transcriptEl && !transcriptEl.querySelector('.history-transcript-segment')) {
      await refreshMeetingDetails(targetId);
    }
  }

  if (String(currentMeetingId || '') !== targetId) {
    return false;
  }

  meetingList.querySelector(`.meeting-item[data-id="${CSS.escape(targetId)}"]`)
    ?.scrollIntoView({ block: 'nearest', behavior: getPreferredScrollBehavior() });

  const numericStart = startSec !== null && startSec !== undefined && startSec !== ''
    ? Number(startSec)
    : null;
  if (numericStart !== null && Number.isFinite(numericStart) && numericStart >= 0) {
    highlightTranscriptSegmentAtTime(numericStart, words, endSec);
    seekMeetingAudio(numericStart);
  }
  return true;
}

function closeInlineTitleEditor({ headingId, editBtnId, formId, editBtnDisplay = '' }) {
  const heading = document.getElementById(headingId);
  const editBtn = document.getElementById(editBtnId);
  const form = document.getElementById(formId);

  if (form) form.style.display = 'none';
  if (heading) heading.style.display = '';
  if (editBtn) editBtn.style.display = editBtnDisplay;
}

function isHistoryTitleEditorOpen() {
  const form = document.getElementById('meeting-title-edit-form');
  return Boolean(form && form.style.display === 'flex');
}

function restoreInlineTitleEditorFocus() {
  const historyInput = document.getElementById('meeting-title-input');
  if (
    historyInput
    && shouldRestoreInlineEditorFocus({
      editorOpen: isHistoryTitleEditorOpen(),
      activeElement: document.activeElement,
      isEditorControl: document.activeElement === historyInput,
      doc: document,
    })
  ) {
    historyInput.focus({ preventScroll: true });
  }
}

/** Whether the details stand out of sight, so that no row is the open one. */
function isBehindRecentlyDeleted() {
  return typeof isRecentlyDeletedOpen === 'function' && isRecentlyDeletedOpen();
}

// In the narrow layout the detail pane sits below the list, so opening a recording scrolls to it.
function revealMeetingDetails() {
  if (recordingView.place === 'record') {
    revealRecordingOnHome();
    return;
  }
  const listRect = meetingList.getBoundingClientRect();
  if (meetingDetails.getBoundingClientRect().top >= listRect.bottom) {
    meetingDetails.scrollIntoView({ block: 'start', behavior: getPreferredScrollBehavior() });
  }
}

// Select meeting from history. `reveal` is only for a recording the user just opened; refreshes
// must not move the page. `isRefresh` reads the open recording again and leaves Recently Deleted open.
async function selectMeeting(meetingId, { reveal = false, isRefresh = false } = {}) {
  const selectionEpoch = ++meetingSelectionRequestEpoch;
  const targetId = String(meetingId);
  const meeting = meetings.find((m) => String(m.id) === targetId);
  if (!meeting) {
    console.error(`Meeting not found: ${targetId}`);
    return;
  }

  if (!isRefresh && typeof closeRecentlyDeleted === 'function') closeRecentlyDeleted();
  if (shouldSkipMeetingReselect({
    currentMeetingId,
    nextMeetingId: targetId,
    titleEditorOpen: isHistoryTitleEditorOpen(),
  })) {
    if (reveal) revealMeetingDetails();
    return;
  }

  if (historySpeakers) {
    await historySpeakers.flushPendingSaves();
    if (selectionEpoch !== meetingSelectionRequestEpoch) return;
    historySpeakers?.reportLostNames();
  }

  if (currentMeetingId !== null && String(currentMeetingId) !== targetId) {
    document.dispatchEvent(new Event('history-selection-changed'));
  }

  document.querySelectorAll('.meeting-item').forEach((item) => {
    markOpenMeetingRow(item, item.dataset.id === targetId && !isBehindRecentlyDeleted());
  });

  if (heldTranscriptId !== targetId) heldTranscriptId = null;
  const wasOpen = currentMeetingId !== null && String(currentMeetingId) === targetId;
  currentMeetingId = targetId;
  markOpenActivityRow();
  updateSummaryFacts(meeting);

  // Show meeting details
  closeActiveTagPopover({ restoreFocus: false });
  if (typeof closeRecordingMenu === 'function') closeRecordingMenu();
  const meetingTitleEl = document.getElementById('meeting-title');
  meetingTitleEl.setAttribute('dir', 'auto');
  meetingTitleEl.textContent = meeting.title;
  renderRecordingFacts(meeting);
  applyTagPillView(
    document.getElementById('meeting-tag-btn'),
    document.getElementById('meeting-tag-btn-label'),
    meeting.tag,
  );
  closeInlineTitleEditor({
    headingId: 'meeting-title',
    editBtnId: 'meeting-title-edit',
    formId: 'meeting-title-edit-form',
  });

  // A click on the recording that is open already leaves its sound alone.
  if (!wasOpen || !isAudioLoaded(meeting.audioPath)) setMeetingAudioSource(meeting.audioPath);

  // Show details panel immediately while transcript loads in the background
  setRecordingViewOpen(true);
  if (reveal) revealMeetingDetails();

  const transcriptEl = document.getElementById('meeting-transcript');
  const retryBtn = document.getElementById('retry-transcription-btn');
  transcriptEl.classList.remove('markdown-body');
  clearHistorySpeakers();
  delete transcriptEl.dataset.markdown;
  delete transcriptEl.dataset.ended;
  delete transcriptEl.dataset.unreadable;
  clearElement(transcriptEl);
  document.getElementById('history-transcript-panel')?.classList.add('is-missing-transcript');
  renderSummaryMarkdown('');
  updateSummaryTagMismatchBanner(null);
  updateTranscriptActions(meeting, { loaded: false });
  applyHistoryRetryButtonState(retryBtn, meeting);
  activateHistoryDetailTab(activeHistoryDetailTab);
  const hasReadyPrefetch = typeof getFreshPrefetchedMeeting === 'function'
    && Boolean(getFreshPrefetchedMeeting(targetId, { consume: false }));
  if (!hasReadyPrefetch) showTranscriptLoading();
  await refreshMeetingDetails(targetId);
}

/** While the recording is read, its sentence stands alone in the place of the transcript. */
function showTranscriptLoading() {
  const transcriptEl = document.getElementById('meeting-transcript');
  const loading = document.createElement('p');
  loading.className = 'placeholder';
  loading.textContent = 'Loading transcript…';
  transcriptEl.dataset.loading = 'true';
  delete transcriptEl.dataset.unreadable;
  delete transcriptEl.dataset.markdown;
  clearElement(transcriptEl);
  transcriptEl.appendChild(loading);
  document.getElementById('copy-transcript-btn').disabled = true;
  document.getElementById('history-transcript-panel')?.classList.add('is-loading-transcript', 'is-missing-transcript');
}

/** Reads the open recording again, because the person asked for it. */
async function reloadOpenRecording(meetingId) {
  heldTranscriptId = null;
  invalidateMeetingDetailCache(meetingId);
  keepTranscriptFocus(showTranscriptLoading);
  await refreshMeetingDetails(meetingId);
}

/** Recording, or starting or ending a recording. Then nothing is read for the open recording without a click. */
function isCapturing() {
  return !['idle', 'initializing'].includes(recordingState);
}

/**
 * Shows how the transcription of the open recording ended. A text that is finished during a capture waits for a
 * click, or for the end of the capture.
 */
async function showFinishedTranscription(meetingId, status = 'ready') {
  if (String(currentMeetingId) !== String(meetingId)) return;
  if (!isCapturing()) {
    await refreshMeetingDetails(String(meetingId));
  } else if (status === 'ready') {
    heldTranscriptId = String(meetingId);
    refreshCurrentMeetingAudioOnlyUI();
  }
}

/** Whether the result of the last transcription is on the page: the queue can say that it is ready before the retry answers. */
function isResultDrawn(meetingId) {
  const { loading, attempt } = document.getElementById('meeting-transcript').dataset;
  return String(currentMeetingId) === meetingId && !loading && Boolean(attempt)
    && attempt === findMeetingById(meetingId)?.transcriptionResult?.attemptId;
}

/** Whether a transcription holds the recording: the queue's or one of this pane. One that only waits can be started. */
function isTranscriptionRunning(meeting) {
  const id = String(meeting?.id || '');
  const job = (transcriptionQueueState.jobs || []).find((item) => String(item.meetingId) === id);
  if (job?.status === 'queued' || job?.status === 'active') return true;
  return panelTranscriptions.has(id) || audioOnlyTranscriptionsInFlight.has(id);
}

/**
 * A button of the transcript that goes away hands the focus to the next one there, or to the tab. Never to Cancel: a key
 * that is still held would press it.
 */
function keepTranscriptFocus(change) {
  const panel = document.getElementById('history-transcript-panel');
  const had = panel?.contains(document.activeElement) ? document.activeElement : null;
  change();
  if (!had || (had.isConnected !== false && had.checkVisibility?.() !== false)) return;
  const next = [...panel.querySelectorAll('.transcript-state button')].find((button) => !button.disabled && button.textContent !== 'Cancel' && button.checkVisibility?.() !== false)
    || document.getElementById(`history-${activeHistoryDetailTab}-tab-btn`);
  next?.focus({ preventScroll: true });
}

/**
 * The one piece that says what the transcript waits for, or why there is none: in its place, or above a kept one.
 * The same words are not written again, so a focus on its button stays.
 */
function paintTranscriptPlace(meeting) {
  const transcriptEl = document.getElementById('meeting-transcript');
  if (!transcriptEl || !meeting || transcriptEl.dataset.loading) return;
  const id = String(meeting.id);
  const hasText = Boolean(transcriptEl.dataset.markdown);
  const retryable = isMeetingTranscriptionRetryable(meeting);
  const retry = retryable ? getMeetingRetry(meeting) : null;
  const view = getTranscriptPlaceView(meeting, {
    hasText,
    running: isTranscriptionRunning(meeting),
    held: heldTranscriptId === id,
    unreadable: Boolean(transcriptEl.dataset.unreadable),
    cancelling: activityActionBusyMeetingId === id,
    notice: retryable ? getRetryNotice(meeting, retry) : null,
    ended: transcriptEl.dataset.ended,
    // A recording that this engine cannot take is explained, not reported as an error.
    isError: retryable && retry.available && !isAudioOnlyMeeting(meeting) && meeting.transcriptionStatus === 'failed',
  });
  document.getElementById('history-transcript-panel')?.classList.toggle('is-missing-transcript', !hasText);
  // Over a kept transcript the sentence stands in one box with what a Retry uses and its button.
  const retryBox = document.getElementById('transcript-retry');
  const isKept = Boolean(hasText && view?.isNotice);
  retryBox?.classList.toggle('is-kept', isKept);
  retryBox?.classList.toggle('is-error', isKept && view.isError);
  const children = [...transcriptEl.children];
  const shown = [...children, ...(retryBox?.children || [])].find((child) => child.dataset.transcriptState !== undefined);
  const says = view ? JSON.stringify([id, view]) : '';
  if ((shown?.dataset.transcriptState || '') === says) return;
  shown?.remove();
  if (!view) return;
  const box = createTranscriptState(id, view);
  box.dataset.transcriptState = says;
  // The sentence about a transcription that failed or did not start, as against what runs or could not be read.
  if (view.isNotice) box.firstElementChild.dataset.retryNotice = 'true';
  if (isKept && retryBox) {
    retryBox.prepend(box);
    return;
  }
  // Under a long transcript nobody would see it, and the advice about speakers stays first.
  transcriptEl.insertBefore(box, children.find((child) => child !== shown && !child.classList.contains('recording-speaker-banner')) || null);
}

function createTranscriptState(meetingId, { title, message, details, action, isError }) {
  const box = document.createElement('div');
  box.className = 'transcript-state';
  const sentence = document.createElement('p');
  sentence.className = isError ? 'placeholder error' : 'placeholder';
  sentence.textContent = message;
  if (title) {
    const heading = document.createElement('p');
    heading.className = 'transcript-state-title';
    heading.textContent = title;
    box.appendChild(heading);
  }
  box.appendChild(sentence);
  const disclosure = createErrorDetails(details);
  if (disclosure) box.appendChild(disclosure);
  if (!action) return box;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = action === 'Show transcript' || action === 'Try again' ? 'btn btn-small btn-primary' : 'btn btn-small';
  button.textContent = action;
  button.disabled = action === 'Cancelling…';
  button.addEventListener('click', () => {
    void (action === 'Cancel' ? cancelActivityTranscription : reloadOpenRecording)(meetingId);
  });
  box.appendChild(button);
  return box;
}

async function refreshMeetingDetails(targetId) {
  const requestEpoch = ++meetingDetailRequestEpoch;
  const wasHeld = heldTranscriptId === targetId;
  const isLate = () => currentMeetingId !== targetId || requestEpoch !== meetingDetailRequestEpoch;
  try {
    const fullMeeting = typeof fetchMeetingDetailsCoalesced === 'function'
      ? await fetchMeetingDetailsCoalesced(targetId, { consumePrefetch: true })
      : await window.electronAPI.getMeeting(targetId);

    if (isLate()) return fullMeeting || null;
    if (!fullMeeting) throw new Error('Recording was not found.');
    // A transcription that ended while this was read is not in it: its text still waits for a click.
    if (wasHeld && heldTranscriptId === targetId) heldTranscriptId = null;
    keepTranscriptFocus(() => drawMeetingDetails(targetId, fullMeeting));
    return fullMeeting;
  } catch (error) {
    console.error(`Failed to load meeting transcript: ${error.message}`);
    if (!isLate()) keepTranscriptFocus(drawUnreadableMeeting);
  } finally {
    restoreInlineTitleEditorFocus();
  }
}

/** Empties the place of the transcript for what was read, or for saying that it could not be. */
function clearTranscriptPlace() {
  const transcriptEl = document.getElementById('meeting-transcript');
  delete transcriptEl.dataset.loading;
  delete transcriptEl.dataset.unreadable;
  delete transcriptEl.dataset.markdown;
  delete transcriptEl.dataset.attempt;
  clearElement(transcriptEl);
  const retryBox = document.getElementById('transcript-retry');
  [...(retryBox?.children || [])].find((child) => child.dataset.transcriptState !== undefined)?.remove();
  document.getElementById('history-transcript-panel')?.classList.remove('is-loading-transcript');
  return transcriptEl;
}

function drawMeetingDetails(targetId, fullMeeting) {
  const held = heldTranscriptId === targetId;
  applyTagPillView(
    document.getElementById('meeting-tag-btn'),
    document.getElementById('meeting-tag-btn-label'),
    fullMeeting.tag,
  );
  updateSummaryFacts(fullMeeting);
  if (typeof renderRecordingFacts === 'function') renderRecordingFacts(fullMeeting);
  updateTranscriptActions(fullMeeting, { held: held && !hasMeetingTranscript(fullMeeting) });
  const transcriptEl = clearTranscriptPlace();
  transcriptEl.dataset.attempt = fullMeeting.transcriptionResult?.attemptId || '';

  const transcript = String(fullMeeting.transcript || '');
  if (hasMeetingTranscript(fullMeeting)) {
    transcriptEl.dataset.markdown = transcript;
    const segments = parseTranscriptMarkdownSegments(transcript, {}, { withoutHeader: true });
    renderHistorySpeakers(fullMeeting, segments);
    renderHistoryTranscriptMarkdown(transcriptEl, transcript, segments);
  } else {
    const ended = window.transcriptHeaderHelpers.readEndedRecordingNote(transcript);
    if (ended) transcriptEl.dataset.ended = ended;
    historySpeakers?.reportLostNames();
    clearHistorySpeakers();
  }
  applyHistoryRetryButtonState(document.getElementById('retry-transcription-btn'), fullMeeting);
  paintTranscriptPlace(fullMeeting);
  renderMeetingDiarizationStatus(fullMeeting, transcriptEl);
  if (isAudioOnlyMeeting(fullMeeting) || (isMeetingTranscriptionRetryable(fullMeeting) && getMeetingRetry(fullMeeting).needsCheck)) {
    void checkRetryEngines(getMeetingRetry(fullMeeting).uncheckedEngines);
  }

  if (fullMeeting.summary) {
    renderSummaryMarkdown(fullMeeting.summary, { meeting: fullMeeting, stale: fullMeeting.summaryStale });
  } else {
    showSummaryMessage(resolveEmptySummaryPlaceholderText(aiAddonStatusSnapshot));
  }
  updateSummaryTagMismatchBanner(fullMeeting);
}

function drawUnreadableMeeting() {
  historySpeakers?.reportLostNames();
  clearHistorySpeakers();
  const transcriptEl = clearTranscriptPlace();
  transcriptEl.dataset.unreadable = 'true';
  const retryBtn = document.getElementById('retry-transcription-btn');
  if (retryBtn) retryBtn.style.display = 'none';
  const note = document.getElementById('retry-engine-note');
  if (note) note.hidden = true;
  paintTranscriptPlace(findMeetingById(currentMeetingId) || { id: currentMeetingId });
  // Nothing is there to copy but the sentence.
  document.getElementById('copy-transcript-btn').disabled = true;
  showSummaryMessage('Summary unavailable because this recording couldn’t load.', true);
  const summaryEl = document.getElementById('meeting-summary');
  if (summaryEl) summaryEl.dataset.unreadable = 'true';
  updateSummaryActionState();
}

// Meeting id -> the move to the processor that a press was held back for. The page names it from then on.
const askedProcessorMoves = new Map();

function getTranscriptionRetryContext() {
  return {
    askedProcessorMoves,
    preferences: getLanguagePreferences(),
    isStoreBuild: Boolean(cachedDistributionMode?.isStoreBuild),
    tinyAsrStatus: tinyAsrEngineStatus,
    tinyAsrOperations,
    parakeetStatus: parakeetEngineStatus,
    parakeetOperation: getParakeetOperation(),
    qwenStatus: qwenEngineStatus,
    qwenOperation: qwenEngineOperation,
    qwenOperationModelId: qwenEngineOperationModelId,
    waitingForUser: transcriptionQueueState.waitingForUser,
  };
}

/** The Retry of a recording. Read at render time and again at click time, so a click never acts on an old label. */
function getMeetingRetry(meeting) {
  return resolveTranscriptionRetryAvailability(meeting, getTranscriptionRetryContext());
}

let shownRetryEngineKey = '';

/** Draws the engine of every shown Retry again after an engine status or the choice in Settings changed. */
function refreshRetryEngineUI() {
  drawRetranscribeWindowSoon();
  refreshCurrentMeetingAudioOnlyUI();
  const {
    preferences, isStoreBuild, parakeetStatus, parakeetOperation, qwenStatus, qwenOperation, qwenOperationModelId, tinyAsrStatus,
  } = getTranscriptionRetryContext();
  const key = JSON.stringify([
    preferences?.activeEngine, preferences?.qwen3Asr?.modelId, parakeetStatus?.status, parakeetStatus?.adapterId, parakeetOperation,
    qwenStatus?.status, qwenStatus?.models?.map((model) => model.status), qwenOperation, qwenOperationModelId,
    preferences?.recordingLanguages, preferences?.languageModels, preferences?.keptAuto, isStoreBuild,
    tinyAsrStatus?.status, tinyAsrStatus?.models?.map((model) => model.status), [...tinyAsrOperations],
  ]);
  if (key === shownRetryEngineKey || !meetings.length) return;
  shownRetryEngineKey = key;
  renderActivityList();
  renderMeetingList();
}

/** Reads the status of engines that nothing has asked about yet. It only reads: no set-up starts here. */
async function checkRetryEngines(engines = []) {
  if (typeof window.electronAPI?.getTranscriptionEngineStatus !== 'function') return;
  await Promise.all([
    engines.includes(ENGINE_PARAKEET) && !parakeetEngineSettingsBusy ? checkParakeetForRetry() : null,
    engines.includes(ENGINE_QWEN3_ASR) && !qwenEngineSettingsBusy ? refreshQwen3AsrEngineStatus({ includeStorage: false }) : null,
    engines.includes(ENGINE_TINYASR) ? refreshTinyAsrEngineStatus() : null,
  ]);
  refreshCurrentMeetingAudioOnlyUI();
}

/**
 * Whether a click must not start the Retry yet: the check after it found that the recording would move to the
 * processor. The caller then draws its button again, with the note, and the next click agrees to it.
 */
function waitsForSecondPress(meetingId, shown, retry, buttonName) {
  if (!addsProcessorNote(shown, retry)) return false;
  askedProcessorMoves.set(String(meetingId), getProcessorMoveKey(retry));
  renderActivityList();
  addLog(describeSecondPress(retry, buttonName), 'warning');
  return true;
}

function describeSecondPress(retry, buttonName) {
  return `Not started yet. ${retry.note} To start, select ${buttonName}.`;
}

async function checkParakeetForRetry() {
  const status = await window.electronAPI.getTranscriptionEngineStatus(buildParakeetIpcOptions({ includeStorage: false }))
    .catch(() => null);
  // A Settings check or setup that settled first has the newer answer.
  if (parakeetEngineSettingsBusy
      || (parakeetEngineStatus !== null && parakeetEngineStatus.status !== 'unknown')) {
    return;
  }
  // A failed check must not leave the button waiting for an answer.
  parakeetEngineStatus = status && typeof status.status === 'string' ? status : { status: 'unknown' };
  updateHomeAiAddonCTA(aiAddonStatusSnapshot);
}

function getAudioOnlyTranscriptionState(meeting) {
  const id = String(meeting?.id || '');
  const inFlight = audioOnlyTranscriptionsInFlight.has(id)
    || transcriptionQueueState.jobs.some((job) => (
      String(job.meetingId) === id && (job.status === 'queued' || job.status === 'active')
    ));
  return inFlight ? 'transcribing' : getMeetingRetry(meeting).state;
}

/** What the button and the sentence of an audio-only recording depend on. */
function getAudioOnlyTexts(meeting, retry) {
  return {
    audioOnlyState: getAudioOnlyTranscriptionState(meeting),
    engineLabel: retry.engineLabel,
    runLabel: retry.runLabel,
    // A ready engine that cannot take this recording is no advice.
    // Only the language says that it has to be this one.
    setupFor: retry.setupNote && retry.language !== 'auto' ? getTranscriptionLanguageLabel(retry.language) : '',
    missingModel: retry.engine === ENGINE_TINYASR && retry.state === 'setup' ? describeRetryUse(retry) : '',
    readyEngineLabel: retry.setupNote || retry.engine === ENGINE_TINYASR ? '' : getParakeetRecordStatus()?.readyEngineLabel,
  };
}

/**
 * The sentence in place of a transcript, or above the one that was kept: why the last transcription failed or did not
 * start, and what a Retry needs first. `details` is the raw text of a failure when the sentence leaves it out.
 */
function getRetryNotice(meeting, retry) {
  if (!retry.available) return { message: `Can’t transcribe this recording. ${retry.reason}`, details: '' };
  // Its row says "Waiting": the resume at start-up takes it. Until the engines are read, nobody knows.
  if (!retry.needsCheck && meeting.transcriptionStatus === 'pending' && isFirstTranscription(meeting)
    && resolveTranscriptionResumeAvailability(meeting).available && !waitsForTranscribe(meeting, getTranscriptionRetryContext())) {
    return { message: 'Waiting to transcribe.', details: '' };
  }
  return getMeetingTranscriptionStatusView(meeting, getAudioOnlyTexts(meeting, retry));
}

// What a transcription changes in the open recording: the sentence, its button and the engine line. The rest stays.
function refreshCurrentMeetingAudioOnlyUI() {
  const meeting = findMeetingById(currentMeetingId);
  const transcriptEl = document.getElementById('meeting-transcript');
  if (!meeting || !transcriptEl || transcriptEl.dataset.loading || transcriptEl.dataset.unreadable) return;
  if (!currentMeetingTranscriptGate.available) {
    updateTranscriptActions(meeting, { held: heldTranscriptId === String(meeting.id) });
    refreshCurrentMeetingEmptySummaryPlaceholder();
  } else if (transcriptEl.dataset.markdown
    && currentMeetingTranscriptGate.summaryAvailable === (isTranscriptionRunning(meeting) || meeting.transcriptionStatus === 'pending')) {
    // The text that is shown is a kept one from now on, or no longer. A row of the list comes without it.
    updateTranscriptActions({ ...meeting, transcript: transcriptEl.dataset.markdown });
    refreshCurrentMeetingEmptySummaryPlaceholder();
  }
  keepTranscriptFocus(() => {
    // While a press waits for an engine, its button stays as the press left it.
    if (!checkingRetryMeetingIds.has(String(meeting.id))) {
      applyHistoryRetryButtonState(document.getElementById('retry-transcription-btn'), meeting);
    }
    paintTranscriptPlace(meeting);
  });
}

// ============================================================================
// Inline rename: meeting title (history detail)
// ============================================================================

// Wires an inline-rename UI for a heading + pencil button + form trio.
// `getMeeting()` returns the meeting being renamed.
// `onSaved(updated)` fires after a successful update so callers can refresh
// any local caches and the meeting list.
function wireInlineTitleEditor({
  rowId, headingId, editBtnId, formId, inputId, cancelBtnId,
  getMeeting, onSaved,
}) {
  const row = document.getElementById(rowId);
  const heading = document.getElementById(headingId);
  const editBtn = document.getElementById(editBtnId);
  const form = document.getElementById(formId);
  const input = document.getElementById(inputId);
  const cancelBtn = document.getElementById(cancelBtnId);

  if (!row || !heading || !editBtn || !form || !input || !cancelBtn) return;

  let suppressClickAwaySave = false;
  /** The recordings whose titles are being saved. The editor is free for another one meanwhile. */
  const savingIds = new Set();
  /** What is typed while the title of the same recording is saved would be lost when that ends. */
  const updateReadOnly = () => { input.readOnly = savingIds.has(String(getMeeting()?.id)); };
  /** The title that could not be saved, for the next edit of that recording. Leaving the editor does not send it again. */
  let failedEdit = null;

  const enterEditMode = () => {
    const meeting = getMeeting();
    if (!meeting) return;
    suppressClickAwaySave = false;
    input.value = failedEdit?.id === String(meeting.id) ? failedEdit.title : (meeting.title || '');
    updateReadOnly();
    heading.style.display = 'none';
    editBtn.style.display = 'none';
    form.style.display = 'flex';
    // Two frames: a just-shown input is not reliably focusable on Windows Electron.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        input.focus({ preventScroll: true });
        input.select();
      });
    });
  };

  const exitEditMode = () => {
    form.style.display = 'none';
    heading.style.display = '';
    editBtn.style.display = '';
    if (formId === 'meeting-title-edit-form') document.dispatchEvent(new Event('history-title-edit-finished'));
  };

  editBtn.addEventListener('click', (e) => {
    e.preventDefault();
    enterEditMode();
  });

  const giveUpEdit = () => {
    suppressClickAwaySave = true;
    failedEdit = null;
    exitEditMode();
  };

  cancelBtn.addEventListener('click', (e) => {
    e.preventDefault();
    giveUpEdit();
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      giveUpEdit();
    }
  });

  const commitTitleEdit = async () => {
    const meeting = getMeeting();
    if (!meeting) {
      exitEditMode();
      return;
    }
    const editedMeetingId = String(meeting.id);
    if (savingIds.has(editedMeetingId)) return;
    const newTitle = (input.value || '').trim();
    if (!newTitle || newTitle === meeting.title) {
      exitEditMode();
      return;
    }
    savingIds.add(editedMeetingId);
    updateReadOnly();
    failedEdit = null;
    closeRenameError();
    let keepOpen = false;
    try {
      const updated = await window.electronAPI.updateMeeting(meeting.id, { title: newTitle });
      if (!updated || !updated.title) {
        throw new Error('Recording was not found.');
      }
      if (typeof invalidateMeetingDetailCache === 'function') {
        invalidateMeetingDetailCache(meeting.id);
      }
      if (typeof clearInFlightQueueHistoryRefresh === 'function') {
        clearInFlightQueueHistoryRefresh();
      }

      const activeMeeting = getMeeting();
      if (activeMeeting && String(activeMeeting.id) === editedMeetingId) {
        heading.textContent = updated.title;
      }
      if (typeof onSaved === 'function') onSaved(updated);
      addLog(`Renamed recording to "${updated.title}"`);
    } catch (err) {
      console.error('Rename failed:', err);
      if (reportFailedRename(meeting.title, err)) {
        await reloadHistoryAfterFailure();
      } else {
        failedEdit = { id: editedMeetingId, title: newTitle };
        // Whoever still works in the editor goes on in it. An editor that nobody is in would hold back the shortcuts.
        keepOpen = form.contains(document.activeElement);
      }
    } finally {
      savingIds.delete(editedMeetingId);
      updateReadOnly();
      const activeMeeting = getMeeting();
      if (!keepOpen && (!activeMeeting || String(activeMeeting.id) === editedMeetingId)) {
        exitEditMode();
      }
    }
  };

  form.addEventListener('focusout', (e) => {
    if (suppressClickAwaySave) {
      return;
    }
    if (form.style.display !== 'flex') {
      return;
    }
    if (e.relatedTarget && (form.contains(e.relatedTarget) || e.relatedTarget.id === 'import-audio-button'
      || (formId === 'meeting-title-edit-form' && e.relatedTarget.id === 'import-audio-rail-button'))) {
      return;
    }
    // The buttons of the error belong to the rename, and the focus comes back from them.
    if (e.relatedTarget?.closest?.('#app-toast')) return;
    if (failedEdit && failedEdit.id === String(getMeeting()?.id) && failedEdit.title === input.value.trim()) {
      exitEditMode();
      return;
    }
    void commitTitleEdit();
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    await commitTitleEdit();
  });
}

function setupTitleEditors() {
  // History detail panel
  wireInlineTitleEditor({
    rowId: 'meeting-title-row',
    headingId: 'meeting-title',
    editBtnId: 'meeting-title-edit',
    formId: 'meeting-title-edit-form',
    inputId: 'meeting-title-input',
    cancelBtnId: 'meeting-title-cancel',
    getMeeting: () => findMeetingById(currentMeetingId),
    onSaved: (updated) => {
      applyMeetingTitleLocally(updated);
      const titleEl = document.getElementById('meeting-title');
      if (titleEl && meetingIdsEqual(currentMeetingId, updated.id)) {
        titleEl.textContent = updated.title;
      }
    },
  });
}

function renderMeetingDiarizationStatus(meeting, container) {
  if (!container) {
    return;
  }
  const existingBanner = typeof container.querySelector === 'function'
    ? container.querySelector('.recording-speaker-banner')
    : null;
  if (existingBanner && typeof existingBanner.remove === 'function') {
    existingBanner.remove();
  }

  if (typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode === null && typeof getCachedDistributionMode === 'function') {
    void getCachedDistributionMode().then(() => {
      if (
        cachedDistributionMode !== null
        && (!meeting || typeof currentMeetingId === 'undefined' || currentMeetingId == null || meetingIdsEqual(meeting.id, currentMeetingId))
      ) {
        renderMeetingDiarizationStatus(meeting, container);
      }
    });
  }

  const diarization = aiAddonStatusSnapshot && aiAddonStatusSnapshot.features
    ? aiAddonStatusSnapshot.features.diarization
    : null;
  const guidance = buildRecordingSpeakerSetupGuidance({
    meeting,
    diarization,
    platform: getRendererPlatform(),
    hasNvidiaGpu: Boolean(typeof homePromptContext !== 'undefined' && homePromptContext && homePromptContext.hasNvidiaGpu),
    isStoreBuild: Boolean(typeof cachedDistributionMode !== 'undefined' && cachedDistributionMode && cachedDistributionMode.isStoreBuild),
  });
  if (!guidance) {
    return;
  }

  const banner = document.createElement('div');
  banner.className = `recording-speaker-banner is-${guidance.kind === 'error' ? 'error' : 'hint'}`;
  banner.setAttribute('role', guidance.kind === 'error' ? 'alert' : 'status');

  const copy = document.createElement('div');
  copy.className = 'recording-speaker-banner-copy';

  const message = document.createElement('p');
  message.className = 'recording-speaker-banner-message';
  message.textContent = guidance.message;
  copy.appendChild(message);

  if (guidance.recoveryHint) {
    const hint = document.createElement('p');
    hint.className = 'recording-speaker-banner-hint';
    hint.textContent = guidance.recoveryHint;
    copy.appendChild(hint);
  }
  const details = createErrorDetails(guidance.details || '');
  if (details) copy.appendChild(details);

  if (Array.isArray(guidance.links) && guidance.links.length > 0 && typeof renderOfficialGuidanceLinks === 'function') {
    const linksWrap = document.createElement('div');
    linksWrap.className = 'store-gpu-links recording-speaker-banner-links';
    renderOfficialGuidanceLinks(linksWrap, guidance.links);
    if (linksWrap.childNodes && linksWrap.childNodes.length > 0) {
      copy.appendChild(linksWrap);
    }
  }

  banner.appendChild(copy);
  if (guidance.actionLabel) {
    const actionBtn = document.createElement('button');
    actionBtn.type = 'button';
    actionBtn.className = 'btn btn-small recording-speaker-banner-cta';
    actionBtn.textContent = guidance.actionLabel;
    actionBtn.addEventListener('click', openSettingsAtDiarizationAddon);
    banner.appendChild(actionBtn);
  }
  if (typeof container.prepend === 'function') {
    container.prepend(banner);
  } else {
    container.appendChild(banner);
  }
}

function refreshOpenMeetingDiarizationBanner() {
  if (typeof currentMeetingId === 'undefined' || currentMeetingId == null || currentMeetingId === '' || typeof findMeetingById !== 'function') {
    return;
  }
  const openMeeting = findMeetingById(currentMeetingId);
  const transcriptEl = document.getElementById('meeting-transcript');
  if (!openMeeting || !transcriptEl) {
    return;
  }
  const meetingWithTranscript = openMeeting.transcript
    ? openMeeting
    : (transcriptEl.dataset && transcriptEl.dataset.markdown
      ? { ...openMeeting, transcript: transcriptEl.dataset.markdown }
      : openMeeting);
  renderMeetingDiarizationStatus(meetingWithTranscript, transcriptEl);
}

function syncMeetingInList(updatedMeeting) {
  if (!updatedMeeting || !updatedMeeting.id) {
    return;
  }
  if (typeof invalidateMeetingDetailCache === 'function') {
    invalidateMeetingDetailCache(updatedMeeting.id);
  }
  if (typeof clearInFlightQueueHistoryRefresh === 'function') {
    clearInFlightQueueHistoryRefresh();
  }

  const index = findMeetingIndexById(updatedMeeting.id);
  if (index !== -1) {
    meetings[index] = { ...meetings[index], ...updatedMeeting };
    renderMeetingList();
  }

  if (currentRecordingMeeting && meetingIdsEqual(currentRecordingMeeting.id, updatedMeeting.id)) {
    currentRecordingMeeting = { ...currentRecordingMeeting, ...updatedMeeting };
  }
}

// Retry is offered only when main would accept it: a language the engine
// cannot transcribe is explained in the transcript panel instead.
function applyHistoryRetryButtonState(retryBtn, meeting) {
  if (!retryBtn) return;
  const retryable = isMeetingTranscriptionRetryable(meeting);
  const retry = retryable ? getMeetingRetry(meeting) : { available: false };
  const audioOnly = typeof isAudioOnlyMeeting === 'function'
    && (isAudioOnlyMeeting(meeting) || audioOnlyTranscriptionsInFlight.has(String(meeting?.id || '')));
  const running = retryable && isTranscriptionRunning(meeting);
  // A row of the list comes without its text, so the text on the page counts.
  const hasText = typeof document !== 'undefined' && Boolean(document.getElementById('meeting-transcript')?.dataset.markdown);
  const view = typeof getHistoryRetryButtonView === 'function'
    ? getHistoryRetryButtonView(meeting, {
      retryAvailable: retry.available,
      engineLabel: retry.engineLabel,
      engineChange: describeRetryEngine(retry),
      ...(audioOnly ? getAudioOnlyTexts(meeting, retry) : {}),
    })
    : {
      visible: Boolean(retryable && retry.available),
      disabled: false,
      label: 'Retry transcription',
      title: '',
      isAudioOnly: false,
    };
  // While a transcription runs, the place of the transcript has its Cancel.
  // A text that is ready and waits to be shown needs no other button.
  const held = retryable && heldTranscriptId === String(meeting.id);
  const isRefusedAgain = typeof isKeptForDamagedFile === 'function' && retryable && isKeptForDamagedFile(meeting);
  const visible = view.visible && !held && !running && !isRefusedAgain;
  retryBtn.style.display = visible ? 'inline-flex' : 'none';
  retryBtn.disabled = Boolean(view.disabled || running);
  // Over a kept transcript the box around it says what is tried again.
  const label = panelTranscriptions.has(String(meeting.id)) ? 'Transcribing…' : view.label;
  retryBtn.textContent = hasText && label === view.label ? 'Retry' : label;
  retryBtn.setAttribute('aria-label', label);
  retryBtn.title = view.title || '';
  const note = typeof document !== 'undefined' && document.getElementById('retry-engine-note');
  if (note) {
    const text = hasText ? getKeptRetryLine(retry) : getMissingTranscriptLine(meeting, retry);
    note.textContent = visible && !running ? text : '';
    note.hidden = !note.textContent;
  }
  // Without a transcript every other action is blocked, so transcription is the primary one.
  const needsTranscript = typeof currentMeetingTranscriptGate !== 'undefined' && currentMeetingTranscriptGate.state === 'transcribe';
  retryBtn.classList?.toggle('btn-primary', Boolean((view.isAudioOnly || needsTranscript) && !view.disabled));
  if (view.busy) {
    retryBtn.setAttribute('aria-busy', 'true');
  } else {
    retryBtn.removeAttribute?.('aria-busy');
  }
  if (typeof drawRetranscribeButtons === 'function') drawRetranscribeButtons(meeting);
}

/** What a Retry over a kept transcript uses. */
function getKeptRetryLine(retry) {
  return describeRetryUse(retry).replace(/^Uses/, 'Retry uses');
}

/** The line under the sentence of a missing transcript: the engine, or what has to be done first. */
function getMissingTranscriptLine(meeting, retry) {
  if (!retry.available) return '';
  if (isAudioOnlyMeeting(meeting)) {
    const { line } = getRetryNotice(meeting, retry);
    return getAudioOnlyTranscriptionState(meeting) === 'ready' ? describeRetryEngine(retry) || line : line;
  }
  return describeRetryUse(retry);
}

/** The attempt that made the transcript of a recording as the page knows it now, '' without one. */
function getShownAttemptId(meeting) {
  return String(meeting?.transcriptionResult?.attemptId || '');
}

async function retryMeetingTranscription() {
  if (!currentMeetingId) {
    addLog('Select a recording first.', 'warning');
    return;
  }

  const retryBtn = document.getElementById('retry-transcription-btn');
  const meeting = findMeetingById(currentMeetingId);
  if (!meeting || !isMeetingTranscriptionRetryable(meeting)) {
    return;
  }
  const audioOnly = typeof isAudioOnlyMeeting === 'function' && isAudioOnlyMeeting(meeting);
  const first = isFirstTranscription(meeting);
  const meetingId = String(currentMeetingId);
  const shownAttemptId = getShownAttemptId(meeting);
  // Opening it again can free its button while the press before still waits.
  if (checkingRetryMeetingIds.has(meetingId)) return;
  let retry = getMeetingRetry(meeting);
  if (retry.needsCheck) {
    const shown = retry;
    if (retryBtn) retryBtn.disabled = true;
    checkingRetryMeetingIds.add(meetingId);
    try {
      await checkRetryEngines(retry.uncheckedEngines);
    } finally {
      checkingRetryMeetingIds.delete(meetingId);
    }
    const latest = findMeetingById(meetingId) || meeting;
    retry = getMeetingRetry(latest);
    // The user may have opened another recording meanwhile. A click never starts one that is out of sight.
    if (String(currentMeetingId) !== meetingId) return;
    // Over a kept transcript the button is short.
    const again = document.getElementById('meeting-transcript').dataset.markdown ? 'Retry' : 'Retry transcription';
    const waits = waitsForSecondPress(meetingId, shown, retry, first ? 'Transcribe' : again);
    applyHistoryRetryButtonState(retryBtn, latest);
    if (waits) return;
  }
  if (!retry.available) {
    addLog(retry.reason, 'warning');
    return;
  }
  if (offersRetryModel(retry)) return;
  if (audioOnly) {
    const audioOnlyState = getAudioOnlyTranscriptionState(meeting);
    const { action } = getHistoryRetryButtonView(meeting, { audioOnlyState });
    if (action === 'setup') {
      if (audioOnlyState === 'setting-up') {
        openDownloadsPopover();
        return;
      }
      // The model cannot be set up here, or its device needs a look: Settings has the other choices.
      openSettingsAtTranscription({ focusRepair: audioOnlyState === 'repair', engine: audioOnlyState === 'setup' && !retry.setupNote ? '' : retry.engine });
      return;
    }
    if (action !== 'transcribe') {
      refreshCurrentMeetingAudioOnlyUI();
      return;
    }
  }
  await runMeetingTranscription(meeting, retry, { shownAttemptId });
}

/**
 * Starts a transcription and follows it to its end, for the open recording and for the Retranscribe window. Gives back
 * what main answered, or null when nothing was started or it failed. `takesFailure` is told about a failure first, and
 * says whether it shows it itself. `saveCopy` is what "Save a copy first" does.
 */
async function runMeetingTranscription(meeting, retry, {
  shownAttemptId, takesFailure = () => false, saveCopy = () => openTranscriptExportForMeeting(String(meeting.id)),
}) {
  const meetingId = String(meeting.id);
  if (typeof isAudioOnlyMeeting === 'function' && isAudioOnlyMeeting(meeting)) audioOnlyTranscriptionsInFlight.add(meetingId);
  panelTranscriptions.add(meetingId);
  refreshCurrentMeetingAudioOnlyUI();
  addLog(`Transcribing ${meeting.title}${isFirstTranscription(meeting) ? '' : ' again'}${describeRetryRun(retry)}`);

  try {
    const result = await retryTranscriptionAskingFirst(meetingId, retry, { title: meeting.title, shownAttemptId, saveCopy });
    audioOnlyTranscriptionsInFlight.delete(meetingId);
    panelTranscriptions.delete(meetingId);
    if (!result) return null;
    addLog('Transcription completed.');
    if (result && result.diarization) {
      addLog('Transcript saved with speaker labels.');
    } else if (result && result.diarizationError) {
      addLog(`Speaker Identification failed. The transcript was saved without speaker labels. ${result.diarizationError}`, 'warning');
    }
    if (result && result.meeting) {
      syncMeetingInList(result.meeting);
    }
    await loadMeetingHistory();
    if (isResultDrawn(meetingId)) refreshCurrentMeetingAudioOnlyUI();
    else await showFinishedTranscription(meetingId);
    return result;
  } catch (error) {
    panelTranscriptions.delete(meetingId);
    if (!takesFailure(error)) reportFailedTranscription(error, { meetingId, title: meeting.title, runLabel: retry.runLabel });
    if (audioOnlyTranscriptionsInFlight.delete(meetingId)) {
      // The attempt may have replaced the audio-only marker; reload before enabling the button again.
      await loadMeetingHistory();
      await showFinishedTranscription(meetingId, 'failed');
    }
    return null;
  } finally {
    panelTranscriptions.delete(meetingId);
    if (currentMeetingId !== null) refreshCurrentMeetingAudioOnlyUI();
  }
}

/**
 * Says that a transcription failed. It names the recording when another one is open by now, and always for a caller
 * outside History (`named`), where nothing else says which recording it is about.
 */
function reportFailedTranscription(error, { meetingId, title, runLabel, named = false }) {
  logFailedTranscription(error);
  const { message, details, endedByPerson } = window.transcriptionErrorHelpers.describeTranscriptionError(error, {
    lead: title && (named || String(currentMeetingId) !== meetingId) ? `Couldn’t transcribe "${title}".` : 'Couldn’t transcribe this recording.', runLabel,
  });
  if (!endedByPerson) showAppToast(message, 'error', undefined, { details });
}

/** Says outside History that nothing was started, because no engine can take the recording. History says it in its pane. */
function reportUnavailableTranscription(reason, title) {
  const message = `Can’t transcribe ${title ? `"${title}"` : 'this recording'}. ${reason}`;
  addLog(message, 'warning');
  showAppToast(message, 'error');
}

function logFailedTranscription(error) {
  const { rawErrorText, removePrivatePaths } = window.errorMessageHelpers;
  addLog(`Transcription failed: ${removePrivatePaths(rawErrorText(error)) || 'no reason given'}`, 'error');
}

// Copy meeting transcript to clipboard
function copyMeetingTranscript() {
  const transcriptEl = document.getElementById('meeting-transcript');
  const text = transcriptEl.dataset.markdown
    ? window.subtitleExportHelpers.applySpeakerNamesToMarkdown(transcriptEl.dataset.markdown, historySpeakers?.names)
    : transcriptEl.textContent;

  navigator.clipboard.writeText(text).then(() => {
    // Visual feedback
    const btn = document.getElementById('copy-transcript-btn');
    setCopyButtonState(btn, 'Copied', true);

    setTimeout(() => {
      // The user may have opened a recording without a transcript meanwhile.
      setCopyButtonState(btn, 'Copy', !currentMeetingTranscriptGate.available);
    }, COPY_SUCCESS_TIMEOUT_MS);
  }).catch(err => {
    console.error('Failed to copy:', err);
    const { message, details } = window.errorMessageHelpers.describeError(err, {
      fallback: 'The transcript could not be copied. Try again, or export it as a file.',
    });
    showAppToast(message, 'error', undefined, { details });
  });
}

/**
 * Windows does not delete a file that the player holds open. When the open recording is one of `ids`,
 * the player lets go of its file. Returns what `restorePlayerAfterFailedDelete` needs, or null.
 */
function releasePlayerForDelete(ids) {
  const player = document.getElementById('audio-player');
  if (!player?.src || !ids.some((id) => meetingIdsEqual(currentMeetingId, id))) return null;
  stopSpeakerPreview?.();
  const released = {
    id: currentMeetingId,
    audioPath: findMeetingById(currentMeetingId)?.audioPath,
    // Before the audio has loaded, it is on its way to the place that a citation or a time asked for.
    currentTime: pendingAudioSeekCleanup?.seconds ?? player.currentTime,
    playing: !player.paused,
  };
  setMeetingAudioSource(null);
  return released;
}

/** The recording is still there. Unless another one was opened meanwhile, the player goes on where it was. */
function restorePlayerAfterFailedDelete(released) {
  const player = document.getElementById('audio-player');
  if (!released?.audioPath || !meetingIdsEqual(currentMeetingId, released.id) || player.src) return;
  setMeetingAudioSource(released.audioPath);
  seekMeetingAudio(released.currentTime, {
    afterSeek: () => {
      if (released.playing) player.play().catch((error) => console.warn('Audio play failed:', error));
    },
  });
}

/** Takes recordings that are really deleted out of the window: open recording, list and check marks. */
function dropDeletedMeetings(ids) {
  const isDeleted = (id) => ids.some((deletedId) => meetingIdsEqual(id, deletedId));
  let focusAfter = null;
  if (currentMeetingId && isDeleted(currentMeetingId)) {
    // The buttons of the open recording go out of sight. The focus goes on to the row that takes the place of its own.
    if (typeof recordingView !== 'undefined' && isRecordingViewShown() && isFocusOfOpenRecording()) {
      if (recordingView.place === 'record') {
        const place = Math.max(0, getHomeRows().findIndex((row) => isDeleted(row.dataset.meetingId)));
        focusAfter = () => focusHomeRow('', place);
      } else {
        const focus = describeMeetingListFocus(currentMeetingId);
        focusAfter = () => restoreMeetingListFocus(focus);
      }
    }
    // It may have been opened while the delete ran.
    forgetOpenRecording();
  }
  meetings = meetings.filter((meeting) => !isDeleted(meeting.id));
  for (const id of ids) {
    deletedRecordingIds.add(String(id));
    checkedMeetingIds.delete(String(id));
    if (typeof invalidateMeetingDetailCache === 'function') invalidateMeetingDetailCache(id);
  }
  if (typeof clearInFlightQueueHistoryRefresh === 'function') clearInFlightQueueHistoryRefresh();
  renderMeetingList();
  renderActivityList();
  focusAfter?.();
}

// Delete meeting
async function deleteMeetingHandler(meetingId, fallbackTitle = '') {
  const idToDelete = meetingId != null ? String(meetingId) : currentMeetingId;
  if (!idToDelete) {
    console.error('No meeting ID to delete');
    return;
  }

  const meeting = findMeetingById(idToDelete);
  const title = meeting?.title || fallbackTitle;
  const displayTitle = String(title || '').trim() || idToDelete;

  if (!await askBeforeDelete([{ id: idToDelete, title }])) return;
  await whileDeleting([idToDelete], async () => {
    const released = releasePlayerForDelete([idToDelete]);
    try {
      addLog(`Deleting recording: ${displayTitle}...`);

      // Small delay to ensure OS releases the file handle
      await new Promise(resolve => setTimeout(resolve, 300));

      await window.electronAPI.deleteMeeting(idToDelete);

      dropDeletedMeetings([idToDelete]);
      await loadMeetingHistory();

      tellDeleted([title]);
    } catch (error) {
      console.error('Delete failed:', error);
      // A recording that is gone, or partly deleted, must not stand in the list as it was.
      await reloadHistoryAfterFailure();
      const gone = Boolean(meeting) && !findMeetingById(idToDelete);
      // Only now it is known whether the player still has a file to go on with.
      if (gone) dropDeletedMeetings([idToDelete]);
      else restorePlayerAfterFailedDelete(released);
      const { message, details } = window.deleteFailureHelpers.describeFailedDeletes([{ title, error, gone }]);
      addLog(joinErrorDetails(message, details), 'error');
      showAppToast(message, 'error', undefined, { details });
    }
    // Also after a failure, because a delete that broke off can have moved the recording.
    void refreshRecentlyDeleted();
  });
}

function setupHistoryDetailActions() {
  if (deleteMeeting) {
    deleteMeeting.addEventListener('click', () => deleteMeetingHandler(currentMeetingId));
  }

  // Copy transcript from meeting details
  const copyTranscriptBtn = document.getElementById('copy-transcript-btn');
  if (copyTranscriptBtn) {
    copyTranscriptBtn.addEventListener('click', copyMeetingTranscript);
  }

  // Save transcript from meeting details (history)
  const saveMeetingTranscriptBtn = document.getElementById('save-meeting-transcript-btn');
  if (saveMeetingTranscriptBtn) {
    saveMeetingTranscriptBtn.addEventListener('click', saveMeetingTranscriptToFile);
  }

  const retryTranscriptionBtn = document.getElementById('retry-transcription-btn');
  if (retryTranscriptionBtn) {
    retryTranscriptionBtn.addEventListener('click', retryMeetingTranscription);
  }

  onRecordingStateChange(() => {
    if (heldTranscriptId && !isCapturing()) void showFinishedTranscription(heldTranscriptId);
  });
}
