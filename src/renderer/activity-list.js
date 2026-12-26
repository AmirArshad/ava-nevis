// The Home activity list: queued and running jobs, rename, and the completion toast.

const resumePendingBannerEl = document.getElementById('resume-pending-banner');
const resumePendingBannerText = document.getElementById('resume-pending-banner-text');
/** Last applied queue-state seq; ignore stale init snapshots / out-of-order pushes. */
let lastAppliedTranscriptionQueueSeq = 0;
/** How long a warning about a recording stays. An error stays until it is dismissed. */
const RECORDING_WARNING_MS = 10000;
let activityActionBusyMeetingId = null;
let activityRenameDraft = '';
let activityRenameOriginal = '';
/** The title that could not be saved. Leaving the field does not send the same one again. */
let activityRenameFailedDraft = null;
/** Closes the error of the last rename, which is no longer true once the next one starts. */
let dismissRenameError = null;
const activityJobStartedAt = new Map();
let activityPacingRefreshTimer = null;

/** Recording messages that came and went while the user was in another window. */
let missedRecordingAlerts = [];
/** Closes the failure messages, which speak of a recording that is over once the next one begins. */
let failureMessageClosers = [];

function showMissedRecordingAlerts() {
  const openError = getOpenErrorText();
  const missed = missedRecordingAlerts.filter((alert) => alert.message !== openError);
  missedRecordingAlerts = [];
  if (missed.length === 0) return;
  // An open error keeps its place, and what was missed stands under it.
  const isError = !openError && missed.some((alert) => alert.variant === 'error');
  const details = missed.map((alert) => alert.details).filter(Boolean).join('\n');
  const close = showAppToast(missed.map((alert) => alert.message).join(' '), isError ? 'error' : 'warning', RECORDING_WARNING_MS, { details });
  // The message goes when every part of it is closed.
  for (const alert of missed) {
    alert.close = () => {
      alert.closed = true;
      if (missed.every((other) => other.closed)) close();
    };
  }
}

function rememberMissedRecordingAlert(alert) {
  if (document.hasFocus()) return;
  if (missedRecordingAlerts.length === 0) {
    window.addEventListener('focus', showMissedRecordingAlerts, { once: true });
  }
  missedRecordingAlerts.push(alert);
}

/**
 * Something happened to a recording that the user has to know. A warning goes by itself, so it is shown again when
 * they come back to the window. An error stays, so only one whose place another error took is.
 * Returns a function that closes this message, also when it was missed and waits to be shown.
 * `details` is the raw text behind an error, which the message keeps behind "Details".
 */
function showRecordingAlert(message, variant = 'error', details = '') {
  const alert = { message: stripIpcErrorPrefix(message), variant, details };
  if (variant === 'error') {
    alert.close = showAppToast(message, variant, undefined, { details, onReplaced: () => rememberMissedRecordingAlert(alert) });
  } else {
    alert.close = showAppToast(message, variant, RECORDING_WARNING_MS);
    rememberMissedRecordingAlert(alert);
  }
  return () => {
    missedRecordingAlerts = missedRecordingAlerts.filter((missed) => missed !== alert);
    alert.close();
  };
}

/** The message that a recording failed. The next recording closes it. */
function showRecordingFailure(message, details = '') {
  failureMessageClosers.push(showRecordingAlert(message, 'error', details));
}

// Only a recording that begins: a start that records nothing, and a stop that failed, leave the messages.
onRecordingStateChange((state, previousState) => {
  if (state !== 'recording' || !['starting', 'countdown'].includes(previousState)) return;
  failureMessageClosers.forEach((close) => close());
  failureMessageClosers = [];
});

/** The result of a recording. The log is in the closed Developer Console, so an error is a message too, and the rest is the result line. */
function setTranscriptMessage(message, isError = false, details = '') {
  addLog(details ? `${message} ${details}` : message, isError ? 'error' : 'info');
  if (isError) {
    showRecordingFailure(message, details);
  } else {
    showRecordingOutcome({ title: message });
  }
}

function refreshIdleStatusPill() {
  if (recordingState !== 'idle') {
    return;
  }
  statusIndicator.classList.remove('recording');
  statusText.textContent = getIdleStatusPillText(transcriptionQueueState);
}

function updateResumePendingBanner() {
  if (!resumePendingBannerEl || !resumePendingBtn) {
    return;
  }
  const count = countResumablePendingMeetings(meetings, transcriptionQueueState, getTranscriptionRetryContext());
  const view = buildResumePendingBannerView(count);
  resumePendingBannerEl.style.display = view.visible ? 'flex' : 'none';
  if (resumePendingBannerText) {
    resumePendingBannerText.textContent = view.label;
  }
  resumePendingBtn.textContent = view.buttonLabel || 'Resume pending transcriptions';
  resumePendingBtn.disabled = !view.visible || recordingState === 'recording'
    || recordingState === 'starting' || recordingState === 'stopping'
    || recordingState === 'cancelling';
}

function renderEmptyActivityList() {
  const empty = document.createElement('p');
  empty.className = 'placeholder';
  empty.id = 'activity-empty';
  empty.textContent = getActivityEmptyStateText();
  activityListEl.appendChild(empty);
  const importLink = document.createElement('button');
  importLink.type = 'button';
  importLink.className = 'btn btn-small';
  importLink.textContent = 'Import audio or video';
  importLink.title = 'Import audio or video…';
  importLink.addEventListener('click', () => {
    if (typeof triggerAudioImportFromUi === 'function') {
      triggerAudioImportFromUi(importLink, { openHistory: true });
    } else {
      activateTab('history');
      document.getElementById('import-audio-button')?.click();
    }
  });
  activityListEl.appendChild(importLink);
  updateResumePendingBanner();
  refreshIdleStatusPill();
  updateSoftQueueDepthWarning();
  updateBackgroundTranscriptionTip();
  restoreInlineTitleEditorFocus();
}

/** The form that replaces the title while a row is renamed. */
function createActivityRenameForm(row, busy) {
  const form = document.createElement('form');
  form.className = 'activity-rename-form';
  form.addEventListener('click', (event) => event.stopPropagation());
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    event.stopPropagation();
    void commitActivityRename(row.meetingId);
  });
  form.addEventListener('focusout', (event) => {
    if (event.relatedTarget && form.contains(event.relatedTarget)) {
      return;
    }
    // The same title would only fail again, for example at a click on the error itself.
    if (activityRenameDraft === activityRenameFailedDraft) return;
    void commitActivityRename(row.meetingId);
  });

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'activity-rename-input';
  input.value = activityRenameDraft;
  input.maxLength = 120;
  input.setAttribute('aria-label', 'Recording title');
  input.disabled = busy;
  input.addEventListener('input', () => {
    activityRenameDraft = input.value;
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      cancelActivityRename();
    }
  });

  const saveBtn = document.createElement('button');
  saveBtn.type = 'submit';
  saveBtn.className = 'btn btn-small btn-primary';
  saveBtn.textContent = busy ? 'Saving…' : 'Save';
  saveBtn.disabled = busy;

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'btn btn-small';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.disabled = busy;
  cancelBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    cancelActivityRename();
  });

  form.appendChild(input);
  form.appendChild(saveBtn);
  form.appendChild(cancelBtn);
  return form;
}

/** The tag button of a row. Its picker opens again here when it was open before the render. */
function createActivityTagPicker(row, rowMeeting, openActivityMeetingId) {
  const rowTagAnchor = document.createElement('div');
  rowTagAnchor.className = 'activity-row-tag-anchor';
  const rowTagBtn = document.createElement('button');
  rowTagBtn.type = 'button';
  rowTagBtn.className = 'recording-tag-pill activity-tag-btn';
  const rowTagDot = document.createElement('span');
  rowTagDot.className = 'recording-tag-dot';
  rowTagDot.setAttribute('aria-hidden', 'true');
  const rowTagLabel = document.createElement('span');
  const rowTagCaret = document.createElement('span');
  rowTagCaret.className = 'recording-tag-caret';
  rowTagCaret.setAttribute('aria-hidden', 'true');
  rowTagCaret.textContent = '▾';
  rowTagBtn.append(rowTagDot, rowTagLabel, rowTagCaret);
  rowTagBtn.setAttribute('aria-haspopup', 'listbox');
  rowTagBtn.setAttribute('aria-expanded', 'false');
  applyTagPillView(rowTagBtn, rowTagLabel, rowMeeting.tag, { untaggedLabel: 'Tag' });

  const rowTagPopover = document.createElement('div');
  rowTagPopover.className = 'recording-tag-popover';
  rowTagPopover.setAttribute('role', 'listbox');
  rowTagPopover.setAttribute('aria-label', `Tag for ${row.title}`);
  rowTagPopover.hidden = true;

  rowTagBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleTagPickerPopover({
      triggerBtn: rowTagBtn,
      popoverEl: rowTagPopover,
      activityMeetingId: row.meetingId,
      currentTag: normalizeTag(findMeetingById(row.meetingId)?.tag),
      onSelect: async (nextTag) => {
        await commitMeetingTagChange(row.meetingId, nextTag);
      },
    });
  });

  rowTagAnchor.append(rowTagBtn, rowTagPopover);
  if (openActivityMeetingId != null && meetingIdsEqual(openActivityMeetingId, row.meetingId)) {
    toggleTagPickerPopover({
      triggerBtn: rowTagBtn, popoverEl: rowTagPopover, activityMeetingId: row.meetingId,
      currentTag: normalizeTag(rowMeeting.tag),
      onSelect: (nextTag) => commitMeetingTagChange(row.meetingId, nextTag),
    });
  }
  return rowTagAnchor;
}

function createActivityRowActions(row, { busy, isRenaming, rowMeeting }) {
  const actions = document.createElement('div');
  actions.className = 'activity-row-actions';

  if (row.actions.includes('rename') && !isRenaming) {
    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'btn btn-small';
    renameBtn.textContent = 'Rename';
    renameBtn.disabled = busy;
    renameBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      beginActivityRename(row.meetingId, row.title);
    });
    actions.appendChild(renameBtn);
  }
  if (row.actions.includes('delete')) {
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'btn btn-small';
    deleteBtn.textContent = busy ? 'Deleting…' : 'Delete';
    deleteBtn.disabled = busy || isRenaming;
    deleteBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      void deleteActivityMeeting(row.meetingId, row.title);
    });
    actions.appendChild(deleteBtn);
  }
  if (row.actions.includes('cancel')) {
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-small';
    cancelBtn.textContent = busy ? 'Cancelling…' : 'Cancel';
    cancelBtn.disabled = busy || isRenaming;
    cancelBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      void cancelActivityTranscription(row.meetingId);
    });
    actions.appendChild(cancelBtn);
  }
  if (row.actions.includes('retry')) {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn btn-small btn-primary';
    // A row is busy with a rename or a delete here. A transcription that runs has Cancel in place of this button.
    retryBtn.textContent = row.status === 'waits_for_user' && !row.hasTranscript ? 'Transcribe' : 'Retry transcription';
    retryBtn.disabled = busy || isRenaming;
    retryBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      void retryActivityTranscription(row.meetingId);
    });
    actions.appendChild(retryBtn);
  }
  if (row.actions.includes('open')) {
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn btn-small';
    openBtn.textContent = 'Open in History';
    openBtn.disabled = isRenaming;
    openBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      openMeetingInHistory(row.meetingId);
    });
    actions.appendChild(openBtn);
  }
  if (row.status === 'ready' && !isRenaming
      && (rowMeeting?.ai?.diarization?.speakerCount > 0
        || transcriptionQueueState.jobs.some((job) => String(job.meetingId) === String(row.meetingId) && job.speakerCount > 0))) {
    const nameButton = document.createElement('button');
    nameButton.type = 'button';
    nameButton.className = 'btn btn-small';
    nameButton.textContent = 'Name speakers';
    nameButton.addEventListener('click', (event) => {
      event.stopPropagation();
      void openHistorySpeakerNames(row.meetingId);
    });
    actions.appendChild(nameButton);
  }
  return actions;
}

function createActivityRow(row, openActivityMeetingId) {
  const item = document.createElement('div');
  item.className = 'activity-row';
  item.setAttribute('role', 'listitem');
  item.dataset.meetingId = row.meetingId;
  if (row.status === 'active') item.classList.add('is-active');
  if (row.status === 'failed' || row.status === 'cancelled') item.classList.add('is-failed');
  if (row.status === 'ready') item.classList.add('is-ready');

  const main = document.createElement('div');
  main.className = 'activity-row-main';
  const busy = activityActionBusyMeetingId === row.meetingId;
  const isRenaming = activityRenameMeetingId === row.meetingId;

  if (isRenaming) {
    main.appendChild(createActivityRenameForm(row, busy));
  } else {
    const title = document.createElement('div');
    title.className = 'activity-row-title';
    title.setAttribute('dir', 'auto');
    title.tabIndex = -1;
    title.textContent = row.title;
    main.appendChild(title);
  }

  const meta = document.createElement('div');
  meta.className = 'activity-row-meta';
  const chip = document.createElement('span');
  chip.className = row.status === 'audio_only'
    ? 'meeting-item-audio-only-badge'
    : `activity-chip ${row.status === 'active' ? (row.phase || 'transcribing') : row.status}`;
  chip.textContent = row.chip;
  meta.appendChild(chip);
  if (row.durationLabel) {
    const duration = document.createElement('span');
    duration.className = 'activity-row-duration';
    duration.textContent = row.durationLabel;
    meta.appendChild(duration);
  }
  const rowMeeting = findMeetingById(row.meetingId);
  if (rowMeeting) {
    meta.appendChild(createActivityTagPicker(row, rowMeeting, openActivityMeetingId));
  }
  main.appendChild(meta);
  if (row.pacingDetail) {
    const pacing = document.createElement('p');
    pacing.className = 'activity-row-pacing';
    pacing.setAttribute('role', 'status');
    pacing.textContent = row.pacingDetail;
    main.appendChild(pacing);
  }
  item.appendChild(main);

  item.appendChild(createActivityRowActions(row, { busy, isRenaming, rowMeeting }));

  if (row.actions.includes('open') && !row.actions.includes('cancel') && !isRenaming) {
    item.style.cursor = 'pointer';
    item.addEventListener('click', () => openMeetingInHistory(row.meetingId));
  }

  return item;
}

/** Gives the focus back to the button or title that had it before the rows were replaced. */
function restoreActivityRowFocus(focusedRowId, focusedAction) {
  const row = activityListEl.querySelector(`.activity-row[data-meeting-id="${CSS.escape(focusedRowId)}"]`);
  const action = focusedAction && [...(row?.querySelectorAll('button') || [])]
    .find((button) => button.textContent === focusedAction && !button.disabled);
  (action || row?.querySelector('.activity-row-title'))?.focus({ preventScroll: true });
}

function renderActivityList() {
  if (!activityListEl) {
    return;
  }
  const rows = buildActivityRows({
    queueState: transcriptionQueueState,
    meetings,
    nowMs: Date.now(),
    jobStartedAtMap: typeof activityJobStartedAt !== 'undefined' ? activityJobStartedAt : null,
    hostContext: typeof homePromptContext !== 'undefined' ? homePromptContext : null,
    retryContext: getTranscriptionRetryContext(),
  });
  const activeBeforeRender = typeof document !== 'undefined' ? document.activeElement : null;
  const focusedRow = activeBeforeRender?.closest?.('.activity-row');
  const focusedRowId = focusedRow?.dataset.meetingId;
  const focusedAction = activeBeforeRender?.tagName === 'BUTTON' ? activeBeforeRender.textContent : null;
  const restoreActivityRenameFocus = shouldRestoreInlineEditorFocus({
    editorOpen: Boolean(activityRenameMeetingId),
    activeElement: activeBeforeRender,
    isEditorControl: Boolean(
      activeBeforeRender
      && activeBeforeRender.classList
      && activeBeforeRender.classList.contains('activity-rename-input')
    ),
    doc: typeof document !== 'undefined' ? document : null,
  });

  const openActivityMeetingId = activeOpenTagPopover?.activityMeetingId;
  if (openActivityMeetingId != null) closeActiveTagPopover();
  clearElement(activityListEl);
  if (!rows.length) {
    renderEmptyActivityList();
    return;
  }

  rows.forEach((row) => {
    activityListEl.appendChild(createActivityRow(row, openActivityMeetingId));
  });

  updateResumePendingBanner();
  refreshIdleStatusPill();
  updateSoftQueueDepthWarning();
  updateBackgroundTranscriptionTip();
  if (restoreActivityRenameFocus) {
    focusActivityRenameInput({ select: false });
  } else if (focusedRowId) {
    restoreActivityRowFocus(focusedRowId, focusedAction);
  }
  restoreInlineTitleEditorFocus();
}

function applyMeetingTitleLocally(updated) {
  if (!updated || !updated.id) {
    return;
  }
  if (typeof invalidateMeetingDetailCache === 'function') {
    invalidateMeetingDetailCache(updated.id);
  }
  if (typeof clearInFlightQueueHistoryRefresh === 'function') {
    clearInFlightQueueHistoryRefresh();
  }
  const idx = findMeetingIndexById(updated.id);
  if (idx !== -1) {
    meetings[idx] = { ...meetings[idx], title: updated.title };
  }
  if (currentRecordingMeeting && meetingIdsEqual(currentRecordingMeeting.id, updated.id)) {
    currentRecordingMeeting = { ...currentRecordingMeeting, title: updated.title };
  }
  const queueJobs = Array.isArray(transcriptionQueueState.jobs) ? transcriptionQueueState.jobs : [];
  transcriptionQueueState = {
    ...transcriptionQueueState,
    jobs: queueJobs.map((job) => (
      String(job.meetingId) === String(updated.id)
        ? { ...job, title: updated.title }
        : job
    )),
  };
  renderMeetingList();
  renderActivityList();
}

function beginActivityRename(meetingId, currentTitle = '') {
  const id = String(meetingId || '').trim();
  if (!id || activityActionBusyMeetingId) {
    return;
  }
  const meeting = findMeetingById(id);
  activityRenameMeetingId = id;
  activityRenameDraft = (meeting && meeting.title) || currentTitle || '';
  activityRenameOriginal = activityRenameDraft;
  activityRenameFailedDraft = null;
  renderActivityList();
  requestAnimationFrame(() => {
    focusActivityRenameInput({ select: true });
  });
}

function cancelActivityRename() {
  if (activityActionBusyMeetingId && activityActionBusyMeetingId === activityRenameMeetingId) {
    return;
  }
  activityRenameMeetingId = null;
  activityRenameDraft = '';
  activityRenameOriginal = '';
  renderActivityList();
}

async function commitActivityRename(meetingId) {
  const id = String(meetingId || '').trim();
  if (!id || activityActionBusyMeetingId) {
    return;
  }
  const decision = resolveActivityRenameCommit({
    draft: activityRenameDraft,
    original: activityRenameOriginal,
  });
  if (decision.action !== 'save') {
    cancelActivityRename();
    return;
  }
  closeRenameError();
  activityActionBusyMeetingId = id;
  renderActivityList();
  try {
    const updated = await window.electronAPI.updateMeeting(id, { title: decision.title });
    if (!updated || !updated.title) {
      throw new Error('Recording was not found.');
    }
    activityRenameMeetingId = null;
    activityRenameDraft = '';
    activityRenameOriginal = '';
    applyMeetingTitleLocally(updated);
    addLog(`Renamed recording to "${updated.title}"`);
  } catch (error) {
    await showFailedActivityRename(id, error);
  } finally {
    activityActionBusyMeetingId = null;
    renderActivityList();
  }
}

function closeRenameError() {
  dismissRenameError?.();
  dismissRenameError = null;
}

/** Says why a rename failed, on Home and in History. Returns whether the list is not up to date, so that trying again does not help. */
function reportFailedRename(title, error) {
  const { message, details, reload } = window.deleteFailureHelpers.describeFailedRename({ title, error });
  addLog(joinErrorDetails(message, details), 'error');
  dismissRenameError = showAppToast(message, 'error', undefined, { details });
  return reload;
}

function reloadHistoryAfterFailure() {
  // What failed can have changed the list all the same.
  if (typeof clearInFlightQueueHistoryRefresh === 'function') clearInFlightQueueHistoryRefresh();
  return loadMeetingHistory().catch((error) => {
    console.warn('Could not refresh history after a failed change:', error);
  });
}

/** What was typed stays in the field, unless trying again does not help. */
async function showFailedActivityRename(meetingId, error) {
  const reload = reportFailedRename(findMeetingById(meetingId)?.title || activityRenameOriginal, error);
  activityRenameFailedDraft = activityRenameDraft;
  if (!reload) return;
  activityRenameMeetingId = null;
  activityRenameDraft = '';
  activityRenameOriginal = '';
  await reloadHistoryAfterFailure();
}

async function deleteActivityMeeting(meetingId, currentTitle = '') {
  const id = String(meetingId || '').trim();
  if (!id || activityActionBusyMeetingId) {
    return;
  }
  activityActionBusyMeetingId = id;
  renderActivityList();
  try {
    await deleteMeetingHandler(id, currentTitle);
  } finally {
    activityActionBusyMeetingId = null;
    renderActivityList();
  }
}

function showCompletionToast(job) {
  const toastEl = document.getElementById('activity-completion-toast');
  if (!toastEl || !job) {
    return;
  }
  const view = buildCompletionToastView({
    title: job.title,
    durationSeconds: job.durationSeconds,
  });
  if (!view.visible) {
    return;
  }
  const message = document.getElementById('activity-completion-message');
  const nameButton = document.getElementById('activity-completion-name-speakers');
  showCompletionToast._cleanup?.();
  const cleanup = () => {
    clearTimeout(showCompletionToast._timer);
    showCompletionToast._timer = null;
    showCompletionToast._cleanup = null;
    toastEl.removeEventListener('focusout', onFocusOut);
  };
  const hide = () => {
    cleanup();
    toastEl.classList.remove('is-visible');
    toastEl.hidden = true;
  };
  const onFocusOut = (event) => {
    if (!toastEl.contains(event.relatedTarget)) hide();
  };
  showCompletionToast._cleanup = cleanup;
  if (message) message.textContent = view.message;
  if (nameButton) {
    nameButton.hidden = !(job.speakerCount > 0);
    nameButton.onclick = () => {
      hide();
      void openHistorySpeakerNames(job.meetingId);
    };
  }
  toastEl.hidden = false;
  toastEl.classList.add('is-visible');
  showCompletionToast._timer = setTimeout(() => {
    if (toastEl.contains(document.activeElement)) {
      toastEl.addEventListener('focusout', onFocusOut);
    } else {
      hide();
    }
  }, job.speakerCount > 0 ? 8000 : 4500);
}

function updateBackgroundTranscriptionTip() {
  const tipEl = document.getElementById('background-transcription-tip');
  const tipText = document.getElementById('background-transcription-tip-text');
  const dismissBtn = document.getElementById('background-transcription-tip-dismiss');
  if (!tipEl || !tipText) {
    return;
  }
  const busy = Number(transcriptionQueueState.busyCount) || 0;
  const view = buildBackgroundTranscriptionTipView(loadSettings());
  const shouldShow = view.visible && busy > 0;
  tipEl.hidden = !shouldShow;
  tipEl.style.display = shouldShow ? 'flex' : 'none';
  tipText.textContent = view.message;
  if (dismissBtn && !dismissBtn.dataset.bound) {
    dismissBtn.dataset.bound = '1';
    dismissBtn.addEventListener('click', () => {
      saveSettings({ backgroundTranscriptionTipSeen: true });
      updateBackgroundTranscriptionTip();
    });
  }
}

function updateSoftQueueDepthWarning() {
  const warningEl = document.getElementById('soft-queue-depth-warning');
  if (!warningEl) {
    return;
  }
  const view = buildSoftQueueDepthWarningView(transcriptionQueueState.busyCount);
  warningEl.hidden = !view.visible;
  warningEl.style.display = view.visible ? 'block' : 'none';
  warningEl.textContent = view.message || '';
}

function syncActivityPacingState(jobs = []) {
  const activeIds = new Set();
  let hasActiveCpuJob = false;
  const nowMs = Date.now();

  for (const job of jobs) {
    const id = String(job && job.meetingId || '').trim();
    if (!id || String(job && job.status || '') !== 'active') {
      continue;
    }
    activeIds.add(id);
    if (!activityJobStartedAt.has(id)) {
      const explicitStart = Number(job.startedAtMs ?? job.startedAt);
      activityJobStartedAt.set(
        id,
        Number.isFinite(explicitStart) && explicitStart > 0 ? explicitStart : nowMs,
      );
    }
    const phase = String(job.phase || '');
    let effectiveJob = job;
    const hasExplicitEngine = Boolean(
      job && (job.engine || (job.transcriptionRequest && job.transcriptionRequest.engine)),
    );
    if (!hasExplicitEngine && typeof findMeetingById === 'function') {
      const matchedMeeting = findMeetingById(id);
      const meetingEngine = matchedMeeting
        && ((matchedMeeting.transcriptionRequest && matchedMeeting.transcriptionRequest.engine)
          || matchedMeeting.transcriptionEngine);
      if (meetingEngine) {
        effectiveJob = { ...job, engine: meetingEngine };
      }
    }
    if ((!phase || phase === 'transcribing') && isCpuTranscriptionJob(effectiveJob, homePromptContext)) {
      hasActiveCpuJob = true;
    }
  }

  for (const id of [...activityJobStartedAt.keys()]) {
    if (!activeIds.has(id)) {
      activityJobStartedAt.delete(id);
    }
  }

  if (hasActiveCpuJob && !activityPacingRefreshTimer) {
    activityPacingRefreshTimer = setInterval(() => {
      renderActivityList();
    }, 5000);
  } else if (!hasActiveCpuJob && activityPacingRefreshTimer) {
    clearInterval(activityPacingRefreshTimer);
    activityPacingRefreshTimer = null;
  }
}

function applyTranscriptionQueueState(payload) {
  const seq = Number(payload && payload.seq) || 0;
  // Reject stale snapshots (e.g. init await completing after a fresher push).
  if (!shouldApplyTranscriptionQueueState(payload, lastAppliedTranscriptionQueueSeq)) {
    return false;
  }
  if (seq > 0) {
    lastAppliedTranscriptionQueueSeq = seq;
  }
  const jobs = Array.isArray(payload && payload.jobs) ? payload.jobs : [];
  const waitingForUser = (Array.isArray(payload?.waitingForUser) ? payload.waitingForUser : []).map(String);
  const waitingChanged = waitingForUser.join() !== (transcriptionQueueState.waitingForUser || []).join();
  transcriptionQueueState = {
    jobs,
    activeMeetingId: payload && payload.activeMeetingId ? String(payload.activeMeetingId) : null,
    busyCount: Number(payload && payload.busyCount) || 0,
    waitingForUser,
    seq,
  };
  syncActivityPacingState(jobs);
  renderActivityList();
  if (waitingChanged) renderMeetingList();
  if (typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
    refreshCurrentMeetingAudioOnlyUI();
  }
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  return true;
}

function openMeetingInHistory(meetingId) {
  activateTab('history');
  activateHistoryDetailTab('transcript');
  void selectMeeting(meetingId, { reveal: true });
}

async function openHistorySpeakerNames(meetingId) {
  const id = String(meetingId);
  if (!findMeetingById(id)) await loadMeetingHistory();
  activateTab('history');
  activateHistoryDetailTab('transcript');
  if (meetingIdsEqual(currentMeetingId, id)) {
    if (typeof closeRecentlyDeleted === 'function') closeRecentlyDeleted();
    await refreshMeetingDetails(id);
  } else {
    await selectMeeting(id);
  }
  if (!meetingIdsEqual(currentMeetingId, id)) return;
  const samples = historySpeakers?.samples || [];
  const speaker = samples.find((sample) => !historySpeakers.names[sample.speaker]) || samples[0];
  if (speaker) focusHistorySpeaker(speaker.speaker);
}

async function cancelActivityTranscription(meetingId) {
  const id = String(meetingId || '').trim();
  if (!id || activityActionBusyMeetingId) {
    return;
  }
  activityActionBusyMeetingId = id;
  renderActivityList();
  try {
    const result = await window.electronAPI.cancelPendingTranscription({ meetingId: id });
    if (!result || result.success === false) {
      addLog((result && result.message) || 'Could not cancel transcription.', 'warning');
    } else {
      addLog('Transcription cancelled.', 'warning');
    }
    await loadMeetingHistory();
  } catch (error) {
    addLog(`Cancel failed: ${error.message}`, 'error');
  } finally {
    activityActionBusyMeetingId = null;
    renderActivityList();
  }
}

async function retryActivityTranscription(meetingId) {
  const id = String(meetingId || '').trim();
  if (!id || activityActionBusyMeetingId) {
    return;
  }
  const meeting = findMeetingById(id);
  // Without the recording in the list, main uses the request saved with it.
  let retry = meeting ? getMeetingRetry(meeting) : null;
  const first = Boolean(meeting) && isFirstTranscription(meeting);
  if (retry?.needsCheck) {
    const shown = retry;
    await checkRetryEngines(retry.uncheckedEngines);
    retry = getMeetingRetry(findMeetingById(id) || meeting);
    if (waitsForSecondPress(id, shown, retry, first ? 'Transcribe' : 'Retry transcription')) return;
  }
  if (retry && !retry.available) {
    reportUnavailableTranscription(retry.reason, meeting.title);
    return;
  }
  addLog(`Transcribing ${meeting?.title || id}${first ? '' : ' again'}${describeRetryRun(retry)}`);
  try {
    // This answers when the transcription ends. The queue state drives the row until then,
    // so a retry never holds the lock that the short row actions share.
    const result = await retryTranscriptionAskingFirst(id, retry, {
      title: meeting?.title, saveCopy: () => openTranscriptExportForMeeting(id),
    });
    if (!result) return;
    if (result && result.meeting) {
      syncMeetingInList(result.meeting);
    }
    await loadMeetingHistory();
    addLog('Transcription completed.');
  } catch (error) {
    reportFailedTranscription(error, { meetingId: id, title: meeting?.title, runLabel: retry?.runLabel, named: true });
    await loadMeetingHistory().catch(() => {});
  } finally {
    renderActivityList();
  }
}

async function resumePendingTranscriptionsFromBanner() {
  if (!resumePendingBtn) {
    return;
  }
  resumePendingBtn.disabled = true;
  resumePendingBtn.textContent = 'Resuming…';
  try {
    const result = await window.electronAPI.resumePendingTranscriptions();
    const count = result && result.enqueuedCount ? result.enqueuedCount : 0;
    addLog(count
      ? `Resumed ${count} pending transcription${count === 1 ? '' : 's'}.`
      : 'No pending transcriptions to resume.');
    const skipped = result && Array.isArray(result.skipped) ? result.skipped : [];
    for (const entry of skipped) {
      const skippedMeeting = entry.meetingId ? findMeetingById(entry.meetingId) : null;
      const label = skippedMeeting?.title || entry.meetingId || 'a recording';
      const reason = entry.code === 'PARAKEET_UNSUPPORTED_LANGUAGE' && skippedMeeting
        ? (resolveTranscriptionResumeAvailability(skippedMeeting).reason || entry.error)
        : (entry.error || entry.code || 'Its saved transcription options are no longer supported.');
      addLog(`Skipped pending recording ${label}: ${reason}`, 'warning');
    }
    await loadMeetingHistory();
  } catch (error) {
    addLog(`Resume failed: ${error.message}`, 'error');
  } finally {
    updateResumePendingBanner();
  }
}

function setupQueueResumeButton() {
  if (resumePendingBtn) {
    resumePendingBtn.addEventListener('click', () => {
      void resumePendingTranscriptionsFromBanner();
    });
  }
}

function setupQueueEvents() {
  registerCleanup(window.electronAPI.onTranscriptionProgress((data) => {
    // Payload remains a raw string (IPC contract). Attribute via activeMeetingId.
    const activeId = transcriptionQueueState.activeMeetingId;
    if (activeId) {
      addLog(`[${activeId}] ${data}`);
    } else {
      addLog(data);
    }
  }));

  if (typeof window.electronAPI.onTranscriptionQueueState === 'function') {
    registerCleanup(window.electronAPI.onTranscriptionQueueState((payload) => {
      if (!applyTranscriptionQueueState(payload)) {
        return;
      }
      // Reload History only when a job newly reaches a terminal status — main
      // keeps terminal rows in the session payload, so a naive "any terminal"
      // check reloads on every publish after the first completion.
      const jobs = payload && Array.isArray(payload.jobs) ? payload.jobs : [];
      const seenIds = new Set();
      let hasNewTerminalTransition = false;
      for (const job of jobs) {
        const meetingId = String(job && job.meetingId || '').trim();
        const status = String(job && job.status || '');
        if (!meetingId) {
          continue;
        }
        seenIds.add(meetingId);
        const isTerminal = status === 'ready' || status === 'failed' || status === 'cancelled';
        if (!isTerminal) {
          lastSeenTerminalTranscriptionStatuses.delete(meetingId);
          invalidateMeetingDetailCache(meetingId);
          continue;
        }
        if (lastSeenTerminalTranscriptionStatuses.get(meetingId) !== status) {
          hasNewTerminalTransition = true;
          lastSeenTerminalTranscriptionStatuses.set(meetingId, status);
          invalidateMeetingDetailCache(meetingId);
          if (status === 'ready') showCompletionToast(job);
          if (String(currentMeetingId) === meetingId) {
            void refreshMeetingDetails(meetingId);
          } else if (status === 'ready') {
            prefetchReadyMeetingDetails(meetingId);
          }
        }
      }
      for (const meetingId of [...lastSeenTerminalTranscriptionStatuses.keys()]) {
        if (!seenIds.has(meetingId)) {
          lastSeenTerminalTranscriptionStatuses.delete(meetingId);
        }
      }
      if (hasNewTerminalTransition) {
        loadMeetingHistory({ fromQueueEvent: true }).catch((error) => {
          console.warn('Could not refresh history after queue-state update:', error);
        });
      }
    }));
  }
}
