// The open recording: selection, title, transcript, retry, copy and delete.

let meetingDetailRequestEpoch = 0;
let meetingSelectionRequestEpoch = 0;
let activeHistoryDetailTab = 'transcript';
let activeCitationHighlightTimer = null;

function activateHistoryDetailTab(targetTab) {
  activeHistoryDetailTab = normalizeHistoryDetailTab(targetTab);

  document.querySelectorAll('[data-history-detail-tab]').forEach((button) => {
    const isActive = button.dataset.historyDetailTab === activeHistoryDetailTab;
    button.classList.toggle('active', isActive);
    button.setAttribute('aria-selected', isActive ? 'true' : 'false');
    button.tabIndex = isActive ? 0 : -1;
  });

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

function highlightTranscriptSegmentAtTime(startSec) {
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

  const matchIdx = findClosestTranscriptSegmentIndex(descriptors, startSec);
  if (matchIdx === -1 || !descriptors[matchIdx]) {
    return;
  }

  const matchedNode = descriptors[matchIdx].node;
  window.__transcriptFollow?.leave(); // The place that was asked for stays in sight.
  matchedNode.classList.add('is-citation-highlight');
  centreTranscriptSegment(matchedNode);
  activeCitationHighlightTimer = setTimeout(() => {
    matchedNode.classList.remove('is-citation-highlight');
    activeCitationHighlightTimer = null;
  }, 3600);
}

async function openMeetingAtTimestamp(meetingId, startSec = null, detailTab = 'transcript') {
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
    showAppToast('This recording is no longer in History.', 'warning');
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
    highlightTranscriptSegmentAtTime(numericStart);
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
  }

  if (currentMeetingId !== null && String(currentMeetingId) !== targetId) {
    document.dispatchEvent(new Event('history-selection-changed'));
  }

  document.querySelectorAll('.meeting-item').forEach((item) => {
    markOpenMeetingRow(item, item.dataset.id === targetId && !isBehindRecentlyDeleted());
  });

  currentMeetingId = targetId;
  markOpenActivityRow();
  updateSummaryLanguageCaptions(meeting);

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

  setMeetingAudioSource(meeting.audioPath);

  // Show details panel immediately while transcript loads in the background
  setRecordingViewOpen(true);
  if (reveal) revealMeetingDetails();

  const transcriptEl = document.getElementById('meeting-transcript');
  const retryBtn = document.getElementById('retry-transcription-btn');
  transcriptEl.classList.remove('markdown-body');
  clearHistorySpeakers();
  delete transcriptEl.dataset.markdown;
  clearElement(transcriptEl);
  renderSummaryMarkdown('');
  updateSummaryTagMismatchBanner(null);
  updateTranscriptActions(meeting, { loaded: false });
  applyHistoryRetryButtonState(retryBtn, meeting);
  activateHistoryDetailTab(activeHistoryDetailTab);
  const hasReadyPrefetch = typeof getFreshPrefetchedMeeting === 'function'
    && Boolean(getFreshPrefetchedMeeting(targetId, { consume: false }));
  if (!hasReadyPrefetch) {
    const loading = document.createElement('p');
    loading.className = 'placeholder';
    loading.textContent = 'Loading transcript…';
    transcriptEl.appendChild(loading);
  }
  await refreshMeetingDetails(targetId);
}

async function refreshMeetingDetails(targetId) {
  const requestEpoch = ++meetingDetailRequestEpoch;
  const transcriptEl = document.getElementById('meeting-transcript');
  const retryBtn = document.getElementById('retry-transcription-btn');
  try {
    const fullMeeting = typeof fetchMeetingDetailsCoalesced === 'function'
      ? await fetchMeetingDetailsCoalesced(targetId, { consumePrefetch: true })
      : await window.electronAPI.getMeeting(targetId);

    if (!fullMeeting || currentMeetingId !== targetId || requestEpoch !== meetingDetailRequestEpoch) {
      return fullMeeting || null;
    }
    applyTagPillView(
      document.getElementById('meeting-tag-btn'),
      document.getElementById('meeting-tag-btn-label'),
      fullMeeting.tag,
    );
    updateSummaryLanguageCaptions(fullMeeting);
    if (typeof renderRecordingFacts === 'function') renderRecordingFacts(fullMeeting);
    updateTranscriptActions(fullMeeting);
    applyHistoryRetryButtonState(retryBtn, fullMeeting);
    clearElement(transcriptEl);

    const retry = getMeetingRetry(fullMeeting);
    // A pending recording whose language its engine cannot transcribe is
    // skipped by startup resume, so it is never really "awaiting" anything.
    const pendingStatus = fullMeeting.transcriptionStatus === 'pending';
    const audioOnly = typeof isAudioOnlyMeeting === 'function' && isAudioOnlyMeeting(fullMeeting);
    const pending = pendingStatus && resolveTranscriptionResumeAvailability(fullMeeting).available
      && !waitsForTranscribe(fullMeeting, getTranscriptionRetryContext());
    const transcript = String(fullMeeting.transcript || '');
    if (hasMeetingTranscript(fullMeeting)) {
      transcriptEl.dataset.markdown = transcript;
      const segments = parseTranscriptMarkdownSegments(transcript, {}, { withoutHeader: true });
      renderHistorySpeakers(fullMeeting, segments);
      renderHistoryTranscriptMarkdown(transcriptEl, transcript, segments);
    } else {
      clearHistorySpeakers();
      delete transcriptEl.dataset.markdown;
      clearElement(transcriptEl);
      if (!pendingStatus && !audioOnly) {
        const empty = document.createElement('p');
        empty.className = 'placeholder';
        empty.textContent = 'No transcript available';
        transcriptEl.appendChild(empty);
      }
    }
    const keptTranscript = hasMeetingTranscript(fullMeeting) ? transcriptEl.firstElementChild : null;
    // Under a long transcript nobody would see what the recording waits for, or why Retry transcription failed.
    const addAboveTranscript = (element) => {
      if (keptTranscript) transcriptEl.insertBefore(element, keptTranscript);
      else transcriptEl.appendChild(element);
    };
    if (pending) {
      const waiting = document.createElement('p');
      waiting.className = 'placeholder'; waiting.textContent = 'Awaiting transcription';
      waiting.dataset.awaitingTranscription = 'true';
      addAboveTranscript(waiting);
      const activity = document.createElement('button');
      activity.type = 'button'; activity.className = 'btn btn-small'; activity.textContent = 'View on Home';
      activity.dataset.awaitingTranscription = 'true';
      activity.addEventListener('click', () => {
        activateTab('record');
        const row = activityListEl.querySelector(`.activity-row[data-meeting-id="${CSS.escape(targetId)}"]`);
        const open = row?.querySelector('.activity-row-open');
        if (open) { open.scrollIntoView({ block: 'nearest', behavior: getPreferredScrollBehavior() }); open.focus(); }
      });
      addAboveTranscript(activity);
    }
    renderMeetingDiarizationStatus(fullMeeting, transcriptEl);
    const retryRefused = isMeetingTranscriptionRetryable(fullMeeting) && !retry.available;
    const retryNotice = isMeetingTranscriptionRetryable(fullMeeting) ? getRetryNotice(fullMeeting, retry) : null;
    if (retryNotice?.message && (!pending || retryRefused || retry.setupNote)) {
      const statusMessage = document.createElement('p');
      // A recording that this engine cannot take is explained, not reported as an error.
      statusMessage.className = (!audioOnly && !retryRefused && fullMeeting.transcriptionStatus === 'failed')
        ? 'placeholder error'
        : 'placeholder';
      statusMessage.dataset.retryNotice = 'true';
      addAboveTranscript(statusMessage);
      showRetryNotice(statusMessage, retryNotice);
    }
    if (audioOnly || (isMeetingTranscriptionRetryable(fullMeeting) && retry.needsCheck)) {
      void checkRetryEngines(retry.uncheckedEngines);
    }

    if (fullMeeting.summary) {
      renderSummaryMarkdown(fullMeeting.summary, { meeting: fullMeeting, stale: fullMeeting.summaryStale });
    } else {
      showSummaryMessage(resolveEmptySummaryPlaceholderText(aiAddonStatusSnapshot));
    }
    updateSummaryTagMismatchBanner(fullMeeting);
    return fullMeeting;
  } catch (error) {
    console.error(`Failed to load meeting transcript: ${error.message}`);
    if (currentMeetingId === targetId && requestEpoch === meetingDetailRequestEpoch) {
      clearHistorySpeakers();
      clearElement(transcriptEl);
      delete transcriptEl.dataset.markdown;
      const err = document.createElement('p');
      err.className = 'placeholder error';
      err.textContent = 'Failed to load transcript. The saved recording is still available above.';
      transcriptEl.appendChild(err);
      showSummaryMessage('Summary unavailable because this recording couldn’t load. Refresh History and try again.', true);
    }
  } finally {
    restoreInlineTitleEditorFocus();
  }

}

// Meeting id -> the move to the processor that a press was held back for. The page names it from then on.
const askedProcessorMoves = new Map();

function getTranscriptionRetryContext() {
  return {
    askedProcessorMoves,
    preferences: transcriptionEnginePreferences,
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
  refreshCurrentMeetingAudioOnlyUI();
  const { preferences, parakeetStatus, parakeetOperation, qwenStatus, qwenOperation, qwenOperationModelId } = getTranscriptionRetryContext();
  const key = JSON.stringify([
    preferences?.activeEngine, preferences?.qwen3Asr?.modelId, parakeetStatus?.status, parakeetStatus?.adapterId, parakeetOperation,
    qwenStatus?.status, qwenStatus?.models?.map((model) => model.status), qwenOperation, qwenOperationModelId,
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
  addLog(`Not started yet. ${retry.note} To start, select ${buttonName}.`, 'warning');
  return true;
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
    readyEngineLabel: retry.setupNote ? '' : getParakeetRecordStatus()?.readyEngineLabel,
  };
}

/**
 * The sentence in place of a transcript, or above the one that was kept: why the last transcription failed or did not
 * start, and what a Retry needs first. `details` is the raw text of a failure when the sentence leaves it out.
 */
function getRetryNotice(meeting, retry) {
  if (!retry.available) return { message: `Can’t transcribe this recording. ${retry.reason}`, details: '' };
  return getMeetingTranscriptionStatusView(meeting, getAudioOnlyTexts(meeting, retry));
}

/** Writes the sentence into its element, with the Details view after it. The same sentence stays as it is. */
function showRetryNotice(noticeEl, { message, details }) {
  if (noticeEl.textContent === message) return;
  noticeEl.textContent = message;
  noticeEl.parentElement.querySelector('.error-details')?.remove();
  const view = createErrorDetails(details);
  if (view) noticeEl.after(view);
}

// Updates only the Retry button and the sentence about it; the rest of the detail pane stays as is.
function refreshCurrentMeetingAudioOnlyUI() {
  const meeting = findMeetingById(currentMeetingId);
  const retryBtn = document.getElementById('retry-transcription-btn');
  // Outside audio-only recordings, a disabled button belongs to a Retry that runs.
  if (!isMeetingTranscriptionRetryable(meeting) || (!isAudioOnlyMeeting(meeting) && retryBtn?.disabled)) {
    return;
  }
  if (!currentMeetingTranscriptGate.available) {
    updateTranscriptActions(meeting);
    refreshCurrentMeetingEmptySummaryPlaceholder();
  }
  applyHistoryRetryButtonState(retryBtn, meeting);

  const transcriptEl = document.getElementById('meeting-transcript');
  let noticeEl = transcriptEl?.querySelector('[data-retry-notice="true"]');
  // Only the status of both engines shows that a recording waits for the user, and it can come after the pane.
  if (transcriptEl && waitsForTranscribe(meeting, getTranscriptionRetryContext())) {
    for (const element of [...transcriptEl.children].filter((child) => child.dataset.awaitingTranscription)) {
      if (noticeEl || element.tagName === 'BUTTON') {
        element.remove();
      } else {
        delete element.dataset.awaitingTranscription;
        element.dataset.retryNotice = 'true';
        noticeEl = element;
      }
    }
  }
  if (noticeEl) showRetryNotice(noticeEl, getRetryNotice(meeting, getMeetingRetry(meeting)));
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
  let commitInFlight = false;
  /** The title that could not be saved, for the next edit of that recording. Leaving the editor does not send it again. */
  let failedEdit = null;

  const enterEditMode = () => {
    const meeting = getMeeting();
    if (!meeting) return;
    suppressClickAwaySave = false;
    input.value = failedEdit?.id === String(meeting.id) ? failedEdit.title : (meeting.title || '');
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
    if (commitInFlight) {
      return;
    }
    const meeting = getMeeting();
    if (!meeting) {
      exitEditMode();
      return;
    }
    const editedMeetingId = String(meeting.id);
    const newTitle = (input.value || '').trim();
    if (!newTitle || newTitle === meeting.title) {
      exitEditMode();
      return;
    }
    commitInFlight = true;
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
      commitInFlight = false;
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

  if (Array.isArray(guidance.links) && guidance.links.length > 0 && typeof renderOfficialGuidanceLinks === 'function') {
    const linksWrap = document.createElement('div');
    linksWrap.className = 'store-gpu-links recording-speaker-banner-links';
    renderOfficialGuidanceLinks(linksWrap, guidance.links);
    if (linksWrap.childNodes && linksWrap.childNodes.length > 0) {
      copy.appendChild(linksWrap);
    }
  }

  const actionBtn = document.createElement('button');
  actionBtn.type = 'button';
  actionBtn.className = 'btn btn-small recording-speaker-banner-cta';
  actionBtn.textContent = guidance.actionLabel;
  actionBtn.addEventListener('click', openSettingsAtDiarizationAddon);

  banner.appendChild(copy);
  banner.appendChild(actionBtn);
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
  if (typeof placeRetryButton === 'function') {
    // A row of the list comes without its text, so the text on the page counts too.
    const kept = hasMeetingTranscript(meeting) || Boolean(document.getElementById('meeting-transcript')?.dataset.markdown);
    placeRetryButton(retryBtn, !retryable || kept);
  }
  const retry = retryable ? getMeetingRetry(meeting) : { available: false };
  const audioOnly = typeof isAudioOnlyMeeting === 'function'
    && (isAudioOnlyMeeting(meeting) || audioOnlyTranscriptionsInFlight.has(String(meeting?.id || '')));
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
  retryBtn.style.display = view.visible ? 'inline-flex' : 'none';
  retryBtn.disabled = Boolean(view.disabled);
  retryBtn.textContent = view.label;
  retryBtn.title = view.title || '';
  const note = typeof document !== 'undefined' && document.getElementById('retry-engine-note');
  if (note) {
    // The button of a first transcription names its engine, so the line says why the other buttons wait.
    const text = isFirstTranscription(meeting) && !retry.setupNote
      ? [currentMeetingTranscriptGate.reason, retry.note].filter(Boolean).join(' ')
      : describeRetryEngine(retry);
    note.textContent = view.visible && !audioOnly ? text : '';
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
  let retry = getMeetingRetry(meeting);
  if (retry.needsCheck) {
    const shown = retry;
    if (retryBtn) retryBtn.disabled = true;
    await checkRetryEngines(retry.uncheckedEngines);
    retry = getMeetingRetry(findMeetingById(meetingId) || meeting);
    // The user may have opened another recording meanwhile. A click never starts one that is out of sight.
    if (String(currentMeetingId) !== meetingId) return;
    const waits = waitsForSecondPress(meetingId, shown, retry, first ? 'Transcribe' : 'Retry transcription');
    applyHistoryRetryButtonState(retryBtn, meeting);
    if (waits) return;
  }
  if (!retry.available) {
    addLog(retry.reason, 'warning');
    return;
  }
  if (audioOnly) {
    const audioOnlyState = getAudioOnlyTranscriptionState(meeting);
    const { action } = getHistoryRetryButtonView(meeting, { audioOnlyState });
    if (action === 'setup') {
      // Without a model that is set up, the user chooses one in Settings.
      openSettingsAtTranscription({ focusRepair: audioOnlyState === 'repair', engine: audioOnlyState === 'setup' ? '' : retry.engine });
      return;
    }
    if (action !== 'transcribe') {
      refreshCurrentMeetingAudioOnlyUI();
      return;
    }
    audioOnlyTranscriptionsInFlight.add(meetingId);
    refreshCurrentMeetingAudioOnlyUI();
  } else if (retryBtn) {
    retryBtn.disabled = true;
    retryBtn.textContent = 'Transcribing…';
    // In the menu nobody sees the button, so the line above the transcript says that it runs.
    const note = document.getElementById('retry-engine-note');
    if (note && retryBtn.getAttribute?.('role') === 'menuitem') {
      note.textContent = 'Transcribing…';
      note.hidden = false;
    }
  }
  addLog(`Transcribing ${meeting.title}${first ? '' : ' again'}${describeRetryRun(retry)}`);

  try {
    const result = await retryTranscriptionAskingFirst(meetingId, retry, {
      title: meeting.title, saveCopy: () => openTranscriptExportForMeeting(meetingId),
    });
    audioOnlyTranscriptionsInFlight.delete(meetingId);
    if (!result) return;
    addLog('Transcription completed.');
    if (result && result.diarization) {
      addLog('Speaker-guided transcript saved!');
    } else if (result && result.diarizationError) {
      addLog(`Speaker Identification failed. The transcript was saved without speaker labels. ${result.diarizationError}`, 'warning');
    }
    if (result && result.meeting) {
      syncMeetingInList(result.meeting);
    }
    await loadMeetingHistory();
    if (currentMeetingId !== null) await selectMeeting(currentMeetingId, { isRefresh: true });
  } catch (error) {
    reportFailedTranscription(error, { meetingId, title: meeting.title, runLabel: retry.runLabel });
    if (audioOnlyTranscriptionsInFlight.delete(meetingId)) {
      // The attempt may have replaced the audio-only marker; reload before enabling the button again.
      await loadMeetingHistory();
      if (String(currentMeetingId) === meetingId) {
        await refreshMeetingDetails(meetingId);
      }
    }
  } finally {
    if (retryBtn) {
      applyHistoryRetryButtonState(retryBtn, findMeetingById(currentMeetingId) || meeting);
    }
  }
}

/**
 * Says that a transcription failed. It names the recording when another one is open by now, and always for a caller
 * outside History (`named`), where nothing else says which recording it is about.
 */
function reportFailedTranscription(error, { meetingId, title, runLabel, named = false }) {
  logFailedTranscription(error);
  const { message, details, endedByPerson } = window.transcriptionErrorHelpers.describeTranscriptionError(error, {
    lead: title && (named || String(currentMeetingId) !== meetingId) ? `Transcription of "${title}" failed.` : undefined, runLabel,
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
    currentTime: player.currentTime,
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
  if (currentMeetingId && isDeleted(currentMeetingId)) {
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
}
