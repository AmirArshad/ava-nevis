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
  });

  document.querySelectorAll('.history-detail-panel').forEach((panel) => {
    const isActive = panel.id === `history-${activeHistoryDetailTab}-panel`;
    panel.classList.toggle('active', isActive);
    panel.hidden = !isActive;
  });
}

function setupHistoryDetailTabs() {
  document.querySelectorAll('[data-history-detail-tab]').forEach((button) => {
    button.addEventListener('click', () => activateHistoryDetailTab(button.dataset.historyDetailTab));
  });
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
  matchedNode.classList.add('is-citation-highlight');
  matchedNode.scrollIntoView({ behavior: getPreferredScrollBehavior(), block: 'center' });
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
    await loadMeetingHistory();
    meeting = meetings.find((item) => String(item.id) === targetId);
  }
  if (!meeting) {
    showAppToast('This recording is no longer in History.', 'warning');
    return false;
  }

  activateTab('history');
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

function focusActivityRenameInput({ select = false } = {}) {
  if (!activityRenameMeetingId || !activityListEl) {
    return;
  }
  const selector = `.activity-row[data-meeting-id="${CSS.escape(activityRenameMeetingId)}"] .activity-rename-input`;
  const input = activityListEl.querySelector(selector);
  if (!input) {
    return;
  }
  input.focus({ preventScroll: true });
  if (select) {
    input.select();
  }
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

// In the narrow layout the detail pane sits below the list, so opening a recording scrolls to it.
function revealMeetingDetails() {
  const listRect = meetingList.getBoundingClientRect();
  if (meetingDetails.getBoundingClientRect().top >= listRect.bottom) {
    meetingDetails.scrollIntoView({ block: 'start', behavior: getPreferredScrollBehavior() });
  }
}

// Select meeting from history. `reveal` is only for a recording the user just opened; refreshes
// must not move the page.
async function selectMeeting(meetingId, { reveal = false } = {}) {
  const selectionEpoch = ++meetingSelectionRequestEpoch;
  const targetId = String(meetingId);
  const meeting = meetings.find((m) => String(m.id) === targetId);
  if (!meeting) {
    console.error(`Meeting not found: ${targetId}`);
    return;
  }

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
    item.classList.toggle('selected', item.dataset.id === targetId);
  });

  currentMeetingId = targetId;
  updateSummaryLanguageCaptions(meeting);

  // Show meeting details
  closeActiveTagPopover({ restoreFocus: false });
  document.getElementById('meeting-title').textContent = meeting.title;
  document.getElementById('meeting-date').textContent = formatDate(meeting.date);
  document.getElementById('meeting-duration').textContent = meeting.duration;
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
  document.getElementById('meeting-details-empty').style.display = 'none';
  meetingDetails.style.display = 'flex';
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
    updateTranscriptActions(fullMeeting);
    applyHistoryRetryButtonState(retryBtn, fullMeeting);
    clearElement(transcriptEl);

    const retryAvailability = resolveTranscriptionRetryAvailability(fullMeeting);
    // A pending recording whose language Parakeet v3 cannot transcribe is
    // skipped by startup resume, so it is never really "awaiting" anything.
    const pendingStatus = fullMeeting.transcriptionStatus === 'pending';
    const audioOnly = typeof isAudioOnlyMeeting === 'function' && isAudioOnlyMeeting(fullMeeting);
    const pending = pendingStatus && retryAvailability.available;
    const transcript = String(fullMeeting.transcript || '');
    if (hasMeetingTranscript(fullMeeting)) {
      transcriptEl.dataset.markdown = transcript;
      const segments = parseTranscriptMarkdownSegments(transcript);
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
    if (pending) {
      const waiting = document.createElement('p');
      waiting.className = 'placeholder'; waiting.textContent = 'Awaiting transcription';
      transcriptEl.appendChild(waiting);
      const activity = document.createElement('button');
      activity.type = 'button'; activity.className = 'btn btn-small'; activity.textContent = 'View in Activity';
      activity.addEventListener('click', () => {
        activateTab('record');
        const row = activityListEl.querySelector(`.activity-row[data-meeting-id="${CSS.escape(targetId)}"]`);
        const title = row?.querySelector('.activity-row-title');
        if (title) { title.scrollIntoView({ block: 'nearest', behavior: getPreferredScrollBehavior() }); title.focus(); }
      });
      transcriptEl.appendChild(activity);
    }
    renderMeetingDiarizationStatus(fullMeeting, transcriptEl);
    const transcriptionStatusMessage = isMeetingTranscriptionRetryable(fullMeeting) && !retryAvailability.available
      ? `Transcription unavailable. ${retryAvailability.reason}`
      : getMeetingTranscriptionStatusMessage(
        fullMeeting,
        audioOnly ? { audioOnlyState: getAudioOnlyTranscriptionState(fullMeeting) } : undefined,
      );
    if (transcriptionStatusMessage && !pending) {
      const statusMessage = document.createElement('p');
      statusMessage.className = (!audioOnly && fullMeeting.transcriptionStatus === 'failed')
        ? 'placeholder error'
        : 'placeholder';
      if (audioOnly) {
        statusMessage.dataset.audioOnlyNotice = 'true';
      }
      statusMessage.textContent = transcriptionStatusMessage;
      transcriptEl.appendChild(statusMessage);
    }
    if (
      audioOnly
      && (parakeetEngineStatus === null || parakeetEngineStatus.status === 'unknown')
      && typeof window.electronAPI?.getTranscriptionEngineStatus === 'function'
      && !parakeetEngineSettingsBusy
    ) {
      void window.electronAPI.getTranscriptionEngineStatus(buildParakeetIpcOptions({ includeStorage: false }))
        .catch(() => null)
        .then((status) => {
          // A Settings check or setup that settled first has the newer answer.
          if (parakeetEngineSettingsBusy
              || (parakeetEngineStatus !== null && parakeetEngineStatus.status !== 'unknown')) {
            return;
          }
          // A failed check must not leave the button waiting for an answer.
          parakeetEngineStatus = status && typeof status.status === 'string' ? status : { status: 'unknown' };
          updateHomeAiAddonCTA(aiAddonStatusSnapshot);
          refreshCurrentMeetingAudioOnlyUI();
        });
    }

    if (fullMeeting.summary) {
      renderSummaryMarkdown(fullMeeting.summary, { stale: fullMeeting.summaryStale });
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
      showSummaryMessage('Summary unavailable because this recording could not be loaded.', true);
    }
  } finally {
    restoreInlineTitleEditorFocus();
  }

}

// Read at render time and again at click time, so a click never acts on an old label.
function getAudioOnlyTranscriptionState(meeting) {
  const id = String(meeting?.id || '');
  return resolveAudioOnlyTranscriptionState({
    parakeetStatus: parakeetEngineStatus,
    parakeetOperation: getParakeetOperation(),
    inFlight: audioOnlyTranscriptionsInFlight.has(id)
      || transcriptionQueueState.jobs.some((job) => (
        String(job.meetingId) === id && (job.status === 'queued' || job.status === 'active')
      )),
  });
}

// Updates only the audio-only button and its notice; the rest of the detail pane stays as is.
function refreshCurrentMeetingAudioOnlyUI() {
  const meeting = findMeetingById(currentMeetingId);
  if (!isAudioOnlyMeeting(meeting)) {
    return;
  }
  if (!currentMeetingTranscriptGate.available) {
    updateTranscriptActions(meeting);
    refreshCurrentMeetingEmptySummaryPlaceholder();
  }
  applyHistoryRetryButtonState(document.getElementById('retry-transcription-btn'), meeting);

  const noticeEl = document.getElementById('meeting-transcript')?.querySelector('[data-audio-only-notice="true"]');
  if (noticeEl && resolveTranscriptionRetryAvailability(meeting).available) {
    const message = getMeetingTranscriptionStatusMessage(meeting, {
      audioOnlyState: getAudioOnlyTranscriptionState(meeting),
    });
    if (noticeEl.textContent !== message) {
      noticeEl.textContent = message;
    }
  }
}

// ============================================================================
// Inline rename: meeting title (history detail + post-recording transcript)
// ============================================================================

// Reflects currentRecordingMeeting (kept for summary/history sync after enqueue).
function applyCurrentRecordingTitle() {
  // Home Activity replaced the post-recording transcript title card.
}

// Wires an inline-rename UI for a heading + pencil button + form trio.
// `getMeeting()` returns the meeting being renamed (history detail uses
// `currentMeetingId`, post-recording uses `currentRecordingMeeting`).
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

  const enterEditMode = () => {
    const meeting = getMeeting();
    if (!meeting) return;
    suppressClickAwaySave = false;
    input.value = meeting.title || '';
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
    // editBtn visibility is governed by the caller (e.g. post-recording hides
    // it until a meeting exists). We only restore it if the caller wanted it
    // visible — defer to applyCurrentRecordingTitle / selectMeeting to set it.
    editBtn.style.display = '';
    if (formId === 'meeting-title-edit-form') document.dispatchEvent(new Event('history-title-edit-finished'));
  };

  editBtn.addEventListener('click', (e) => {
    e.preventDefault();
    enterEditMode();
  });

  cancelBtn.addEventListener('click', (e) => {
    e.preventDefault();
    suppressClickAwaySave = true;
    exitEditMode();
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      suppressClickAwaySave = true;
      exitEditMode();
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
      addLog(`Could not rename recording: ${err.message}`, 'error');
      alert(`Could not rename recording: ${err.message}`);
    } finally {
      commitInFlight = false;
      const activeMeeting = getMeeting();
      if (activeMeeting && String(activeMeeting.id) === editedMeetingId) {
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

function renderTranscriptSegments(_segments) {
  // Home Activity replaced the inline transcript panel (PR2).
}

function writeTranscriptMarkdown({ meeting, transcriptionResult, diarizationResult }) {
  const sourceSegments = diarizationResult && Array.isArray(diarizationResult.segments)
    ? diarizationResult.segments
    : (transcriptionResult.segments || []);
  const lines = [
    '# Audio Transcript',
    '',
    `**File:** ${meeting && meeting.audioPath ? meeting.audioPath.split(/[\\/]/).pop() : 'recording'}`,
    `**Date:** ${new Date().toISOString().replace('T', ' ').slice(0, 19)}`,
    `**Duration:** ${formatTimestamp(transcriptionResult.duration || 0)}`,
    `**Language:** ${transcriptionResult.language || languageSelect.value || 'auto'}`,
    '',
    '---',
    '',
    '## Transcript',
    '',
  ];

  sourceSegments.forEach((segment) => {
    const startTime = formatTimestamp(segment.start || 0);
    const endTime = formatTimestamp(segment.end || 0);
    const speaker = segment.speaker ? ` **${segment.speaker}:**` : '';
    lines.push(`**[${startTime} - ${endTime}]**${speaker}`);
    lines.push(segment.text || '');
    lines.push('');
  });

  if (!sourceSegments.length && transcriptionResult && transcriptionResult.text) {
    lines.push(transcriptionResult.text);
    lines.push('');
  }

  return lines.join('\n');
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

  const index = findMeetingIndexById(updatedMeeting.id);
  if (index !== -1) {
    meetings[index] = { ...meetings[index], ...updatedMeeting };
    renderMeetingList();
  }

  if (currentRecordingMeeting && meetingIdsEqual(currentRecordingMeeting.id, updatedMeeting.id)) {
    currentRecordingMeeting = { ...currentRecordingMeeting, ...updatedMeeting };
    applyCurrentRecordingTitle();
  }
}

// Retry is offered only when main would accept it: a language Parakeet v3
// cannot transcribe is explained in the transcript panel instead.
function applyHistoryRetryButtonState(retryBtn, meeting) {
  if (!retryBtn) return;
  const retryable = isMeetingTranscriptionRetryable(meeting);
  const availability = retryable ? resolveTranscriptionRetryAvailability(meeting) : { available: false };
  const audioOnly = typeof isAudioOnlyMeeting === 'function'
    && (isAudioOnlyMeeting(meeting) || audioOnlyTranscriptionsInFlight.has(String(meeting?.id || '')));
  const view = typeof getHistoryRetryButtonView === 'function'
    ? getHistoryRetryButtonView(meeting, {
      retryAvailable: availability.available,
      ...(audioOnly ? { audioOnlyState: getAudioOnlyTranscriptionState(meeting) } : {}),
    })
    : {
      visible: Boolean(retryable && availability.available),
      disabled: false,
      label: 'Retry transcription',
      title: '',
      isAudioOnly: false,
    };
  retryBtn.style.display = view.visible ? 'inline-flex' : 'none';
  retryBtn.disabled = Boolean(view.disabled);
  retryBtn.textContent = view.label;
  retryBtn.title = view.title || '';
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
  const availability = resolveTranscriptionRetryAvailability(meeting);
  if (!availability.available) {
    addLog(availability.reason, 'warning');
    return;
  }
  const audioOnly = typeof isAudioOnlyMeeting === 'function' && isAudioOnlyMeeting(meeting);
  const meetingId = String(currentMeetingId);
  if (audioOnly) {
    const audioOnlyState = getAudioOnlyTranscriptionState(meeting);
    const { action } = getHistoryRetryButtonView(meeting, { audioOnlyState });
    if (action === 'setup') {
      openSettingsAtTranscription({ focusRepair: audioOnlyState === 'repair' });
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
    retryBtn.textContent = 'Retrying…';
  }
  addLog(audioOnly ? `Transcribing ${meeting.title}…` : `Retrying transcription for ${meeting.title}…`);

  try {
    const result = await window.electronAPI.retryTranscription(
      buildOrdinaryRetryOptions(currentMeetingId),
    );
    audioOnlyTranscriptionsInFlight.delete(meetingId);
    addLog(audioOnly ? 'Transcription completed.' : 'Transcription retry completed.');
    if (result && result.diarization) {
      addLog('Speaker-guided transcript saved!');
    } else if (result && result.diarizationError) {
      addLog(`Speaker Identification failed. The transcript was saved without speaker labels. ${result.diarizationError}`, 'warning');
    }
    if (result && result.meeting) {
      syncMeetingInList(result.meeting);
    }
    await loadMeetingHistory();
    await selectMeeting(currentMeetingId);
  } catch (error) {
    addLog(`${audioOnly ? 'Transcription' : 'Retry transcription'} failed: ${error.message}`, 'error');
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

// Copy transcript to clipboard (legacy Home panel removed)
function copyTranscript() {
  addLog('Open the recording in History to copy its transcript.', 'warning');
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
    setCopyButtonState(btn, 'Copied!', true);

    setTimeout(() => {
      // The user may have opened a recording without a transcript meanwhile.
      setCopyButtonState(btn, 'Copy', !currentMeetingTranscriptGate.available);
    }, COPY_SUCCESS_TIMEOUT_MS);
  }).catch(err => {
    console.error('Failed to copy:', err);
    alert('Failed to copy transcript to clipboard');
  });
}

// Delete meeting
async function deleteMeetingHandler(meetingId, fallbackTitle = '') {
  const idToDelete = meetingId != null ? String(meetingId) : currentMeetingId;
  if (!idToDelete) {
    console.error('No meeting ID to delete');
    return;
  }

  const meeting = findMeetingById(idToDelete);
  const displayTitle = (meeting && meeting.title) || String(fallbackTitle || '').trim() || idToDelete;

  if (confirm(`Delete "${displayTitle}"? This cannot be undone.`)) {
    try {
      // Release audio player file lock before deleting (Windows issue)
      const audioPlayer = document.getElementById('audio-player');
      if (audioPlayer.src) {
        audioPlayer.pause();
        audioPlayer.removeAttribute('src');
        audioPlayer.load();
      }

      addLog(`Deleting recording: ${displayTitle}...`);

      // Small delay to ensure OS releases the file handle
      await new Promise(resolve => setTimeout(resolve, 300));

      await window.electronAPI.deleteMeeting(idToDelete);

      // Clear the view immediately
      if (meetingIdsEqual(currentMeetingId, idToDelete)) {
        meetingDetails.style.display = 'none';
        document.getElementById('meeting-details-empty').style.display = 'flex';
        currentMeetingId = null;
        clearHistorySpeakers();
      }

      // Remove from local list immediately
      meetings = meetings.filter((m) => !meetingIdsEqual(m.id, idToDelete));
      if (typeof invalidateMeetingDetailCache === 'function') {
        invalidateMeetingDetailCache(idToDelete);
      }
      if (typeof clearInFlightQueueHistoryRefresh === 'function') {
        clearInFlightQueueHistoryRefresh();
      }
      renderMeetingList();
      await loadMeetingHistory();

      addLog('Recording deleted.');
    } catch (error) {
      console.error('Delete failed:', error);
      addLog(`Error: ${error.message}`, 'error');
      alert('Could not delete recording: ' + error.message);
    }
  }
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
