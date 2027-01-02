// "Recent recordings" on Home: the running capture, transcription jobs, the latest recordings, and the completion toast.

const resumePendingBannerEl = document.getElementById('resume-pending-banner');
const resumePendingBannerText = document.getElementById('resume-pending-banner-text');
/** Last applied queue-state seq; ignore stale init snapshots / out-of-order pushes. */
let lastAppliedTranscriptionQueueSeq = 0;
/** How long a warning about a recording stays. An error stays until it is dismissed. */
const RECORDING_WARNING_MS = 10000;
let activityActionBusyMeetingId = null;
/** key -> { says, element }, so that a row that says the same stays the same element. */
const activityRowCache = new Map();
let activityEmptyNodes = null;
let activityShowAllItem = null;
/** Recordings deleted in this window. A finished job can stay in the queue after its recording. */
const deletedRecordingIds = new Set();
/** What History and the queue held when the capture stopped. */
let recordingIdsBeforeSave = null;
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

// The list has a row for the capture while it records and saves.
onRecordingStateChange((state, previousState) => {
  if (state === 'stopping' && previousState !== 'stopping') recordingIdsBeforeSave = new Set(listKnownRecordingIds());
  if (state !== 'stopping') recordingIdsBeforeSave = null;
  renderActivityList();
});

// Only a recording that begins: a start that records nothing, and a stop that failed, leave the messages.
onRecordingStateChange((state, previousState) => {
  if (state !== 'recording' || !['starting', 'countdown'].includes(previousState)) return;
  failureMessageClosers.forEach((close) => close());
  failureMessageClosers = [];
});

/** The result of a recording. The log is in the closed Recorder & Transcriber Log, so an error is a message too, and the rest is the result line. */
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
  // Written only when it changes: the banner is read out, and the list is drawn often.
  if (resumePendingBannerText && resumePendingBannerText.textContent !== view.label) {
    resumePendingBannerText.textContent = view.label;
  }
  resumePendingBtn.textContent = view.buttonLabel || 'Resume';
  resumePendingBtn.disabled = !view.visible
    || ['starting', 'countdown', 'recording', 'stopping', 'cancelling'].includes(recordingState);
}

/** The sentence of an empty list. Its words about a file are the way to the import. */
function createActivityEmptyNodes() {
  const empty = document.createElement('div');
  empty.id = 'activity-empty';
  empty.className = 'home-empty';
  const logo = document.createElement('img');
  logo.src = 'logo.png';
  logo.alt = '';
  const importLink = document.createElement('button');
  importLink.type = 'button';
  importLink.className = 'home-import-link';
  importLink.textContent = 'import a file';
  importLink.addEventListener('click', () => {
    if (typeof triggerAudioImportFromUi === 'function') {
      triggerAudioImportFromUi(importLink, { openHistory: true });
    } else {
      activateTab('history');
      document.getElementById('import-audio-button')?.click();
    }
  });
  const text = document.createElement('p');
  text.append('Start a recording or ', importLink);
  empty.append(logo, text);
  return [empty];
}

/** The foot of the list, which setupRecordingView puts there. It stands still while the rows scroll. */
function createActivityShowAll() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'activity-show-all';
  button.textContent = 'Show all in Library';
  button.addEventListener('click', () => activateTabAndFocusHeading('history'));
  return button;
}

function createActivityRow(row, { busy = false, tag = null } = {}) {
  const item = document.createElement('div');
  item.className = 'activity-row';
  item.setAttribute('role', 'listitem');
  item.dataset.meetingId = row.meetingId;
  if (row.status === 'failed' || row.status === 'cancelled') item.classList.add('is-failed');
  fillRecordingRow(item, row, {
    tag, busy, open: () => openRecentRecording(row.meetingId),
    names: { open: 'activity-row-open', title: 'activity-row-title', action: 'activity-row-action', delete: 'recording-row-delete' },
  });
  return item;
}

/** The element of a row, made again only when it has something else to say. */
function getActivityRow(row) {
  const busy = Boolean(row.meetingId) && activityActionBusyMeetingId === row.meetingId;
  const day = window.formatters.formatRecordingDate(row.dateIso);
  const tag = getTagMeta(findMeetingById(row.meetingId)?.tag);
  const says = JSON.stringify([row, busy, day, tag]);
  const known = activityRowCache.get(row.key);
  if (known?.says === says) return known.element;
  if (known && stepRecordingRow(known.element, known.says, says)) {
    known.says = says;
    return known.element;
  }
  const element = createActivityRow(row, { busy, tag });
  activityRowCache.set(row.key, { says, element });
  return element;
}

/** Marks the row of the open recording, for the eye and for a screen reader, as History does. */
function markOpenActivityRow() {
  for (const item of activityListEl?.querySelectorAll('.activity-row') || []) {
    const isOpen = item.dataset.meetingId !== '' && item.dataset.meetingId === String(currentMeetingId);
    item.classList.toggle('selected', isOpen);
    const button = item.querySelector('.activity-row-open');
    if (isOpen) button?.setAttribute('aria-current', 'true');
    else button?.removeAttribute('aria-current');
  }
}

/** The control of the list that has the keyboard focus, or null when the focus is elsewhere. */
function getActivityFocus() {
  const element = document.activeElement;
  if (!element || !activityListEl.contains(element)) return null;
  return {
    element,
    id: element.closest('.activity-row')?.dataset.meetingId,
    action: element.classList.contains('activity-row-action') ? element.textContent : '',
    control: ['.recording-row-rename', '.recording-row-delete', '.recording-row-more'].find((selector) => element.matches(selector)),
    order: [...activityListEl.querySelectorAll('.activity-row')].map((row) => row.dataset.meetingId),
  };
}

/**
 * Back to the same button of the same row. An action that became another one hands it to the row, because a key that is
 * still held would press it. A row that is gone hands it to its neighbour, never to an action.
 */
function restoreActivityFocus(focus) {
  if (!focus) return;
  let target = activityListEl.contains(focus.element) ? focus.element : null;
  if (!target && focus.id !== undefined) {
    const rows = [...activityListEl.querySelectorAll('.activity-row')];
    const at = focus.order.indexOf(focus.id);
    for (const id of [focus.id, ...focus.order.slice(at + 1), ...focus.order.slice(0, at).reverse()]) {
      const row = rows.find((item) => item.dataset.meetingId === id);
      const action = id === focus.id && (focus.action || focus.control) ? row?.querySelector(focus.control || '.activity-row-action') : null;
      target = action && !action.disabled && (focus.control || action.textContent === focus.action) ? action : row?.querySelector('.activity-row-open');
      if (target) break;
    }
  }
  if (target && target !== document.activeElement) target.focus({ preventScroll: true });
}

function listKnownRecordingIds() {
  return [
    ...meetings.map((meeting) => String(meeting.id)),
    ...(transcriptionQueueState.jobs || []).map((job) => String(job.meetingId)),
  ];
}

/** The capture that has no row of its own in History or in the queue yet. */
function getLiveActivity() {
  if (recordingState === 'recording' && !isCaptureEnded()) return { status: 'recording', startedAt: recordingStartTime };
  if (!(recordingState === 'stopping' || isCaptureEnded()) || currentRecordingMeeting) return null;
  // The saved recording can be announced before the stop answers. Then its own row stands.
  if (recordingIdsBeforeSave && listKnownRecordingIds().some((id) => !recordingIdsBeforeSave.has(id))) return null;
  return { status: 'saving', startedAt: recordingStartTime };
}

function renderActivityList() {
  if (!activityListEl) {
    return;
  }
  // A recording that was restored counts again.
  for (const meeting of meetings) deletedRecordingIds.delete(String(meeting.id));
  const rows = buildActivityRows({
    live: getLiveActivity(),
    queueState: transcriptionQueueState,
    meetings,
    deletedIds: deletedRecordingIds,
    nowMs: Date.now(),
    jobStartedAtMap: typeof activityJobStartedAt !== 'undefined' ? activityJobStartedAt : null,
    hostContext: typeof homePromptContext !== 'undefined' ? homePromptContext : null,
    retryContext: getTranscriptionRetryContext(),
  });
  const focus = getActivityFocus();
  let nodes = rows.map(getActivityRow);
  if (!rows.length) {
    activityEmptyNodes ||= createActivityEmptyNodes();
    nodes = activityEmptyNodes;
  }
  activityShowAllItem ||= createActivityShowAll();
  activityShowAllItem.hidden = !rows.some((row) => row.meetingId);
  activityListEl.classList.toggle('is-empty', !rows.length);
  // Only what differs is touched, so the other rows, their focus and the scroll position stay.
  for (const child of [...activityListEl.children]) if (!nodes.includes(child)) child.remove();
  nodes.forEach((node, index) => {
    if (activityListEl.children[index] !== node) activityListEl.insertBefore(node, activityListEl.children[index] || null);
  });
  const keys = new Set(rows.map((row) => row.key));
  for (const key of activityRowCache.keys()) if (!keys.has(key)) activityRowCache.delete(key);
  markOpenActivityRow();

  updateResumePendingBanner();
  drawLibraryCopyNote();
  refreshIdleStatusPill();
  updateSoftQueueDepthWarning();
  updateBackgroundTranscriptionTip();
  restoreActivityFocus(focus);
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

/** Where the end of a job is said to a screen reader, on every page. */
let jobAnnouncer = null;

/**
 * Says once that a transcription ended or needs the person. A failure of a Retry that this window waits for has its
 * own message, so it is not said here too. Neither is an end that the line of the Record card says.
 */
function announceJobOutcome(meetingId, status, jobTitle = '') {
  const word = { ready: 'transcript ready', failed: 'transcription failed', waiting: 'transcription needs attention' }[status];
  const title = String(findMeetingById(meetingId)?.title || jobTitle || '').trim();
  if (!jobAnnouncer || !word || !title || (status === 'failed' && retriesAwaitingAnswer.has(String(meetingId)))) return;
  if (status !== 'waiting' && isEndSaidByOutcomeLine(meetingId)) return;
  jobAnnouncer.textContent = `${title}: ${word}.`;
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
  if (warningEl.textContent !== (view.message || '')) warningEl.textContent = view.message || '';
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
  const idsBefore = (transcriptionQueueState.jobs || []).map((job) => String(job.meetingId));
  const waitingForUser = (Array.isArray(payload?.waitingForUser) ? payload.waitingForUser : []).map(String);
  const waitedBefore = transcriptionQueueState.waitingForUser || [];
  const waitingChanged = waitingForUser.join() !== waitedBefore.join();
  // A step of progress changes a row, and nothing of the open recording.
  const statusOf = (list) => (list || []).find((job) => String(job.meetingId) === String(currentMeetingId))?.status || '';
  const [before, after] = [statusOf(transcriptionQueueState.jobs), statusOf(jobs)];
  // A job that just ended is shown from what is read then, not from the list as it was.
  const paintsOpenRecording = waitingChanged || (before !== after && !['ready', 'failed', 'cancelled'].includes(after));
  transcriptionQueueState = {
    jobs,
    activeMeetingId: payload && payload.activeMeetingId ? String(payload.activeMeetingId) : null,
    busyCount: Number(payload && payload.busyCount) || 0,
    waitingForUser,
    seq,
  };
  if (typeof followRecordingTranscription === 'function') followRecordingTranscription();
  syncActivityPacingState(jobs);
  waitingForUser.filter((id) => !waitedBefore.includes(id)).forEach((id) => announceJobOutcome(id, 'waiting'));
  renderActivityList();
  if (waitingChanged) renderMeetingList();
  else refreshMeetingRows([...idsBefore, ...jobs.map((job) => String(job.meetingId))]);
  if (paintsOpenRecording && typeof refreshCurrentMeetingAudioOnlyUI === 'function') {
    refreshCurrentMeetingAudioOnlyUI();
  }
  if (typeof syncCudaMigrationActivity === 'function') {
    syncCudaMigrationActivity();
  }
  if (typeof followRetranscribedRecording === 'function') followRetranscribedRecording();
  return true;
}

async function openMeetingInHistory(meetingId) {
  // A recording that was just saved can have a row before History has it.
  if (!findMeetingById(meetingId)) await loadMeetingHistory();
  activateTab('history');
  activateHistoryDetailTab('transcript');
  void selectMeeting(meetingId, { reveal: true });
}

async function openHistorySpeakerNames(meetingId) {
  const id = String(meetingId);
  if (!findMeetingById(id)) await loadMeetingHistory();
  if (!isRecordScreenShown()) activateTab('history');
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

const CANCEL_FAILED = 'The transcription could not be canceled. Try again.';

async function cancelActivityTranscription(meetingId) {
  const id = String(meetingId || '').trim();
  if (!id || activityActionBusyMeetingId) {
    return;
  }
  activityActionBusyMeetingId = id;
  renderActivityList();
  refreshMeetingRows([id]);
  refreshCurrentMeetingAudioOnlyUI();
  try {
    const result = await window.electronAPI.cancelPendingTranscription({ meetingId: id });
    if (!result || result.success === false) {
      setTranscriptMessage(CANCEL_FAILED, true, result?.message || '');
    } else {
      addLog('Transcription canceled.', 'warning');
    }
    invalidateMeetingDetailCache(id);
    await loadMeetingHistory();
    // A recording that only waited has no job whose end would be shown.
    if (String(currentMeetingId) === id) await refreshMeetingDetails(id);
  } catch (error) {
    setTranscriptMessage(CANCEL_FAILED, true, stripIpcErrorPrefix(error.message));
  } finally {
    activityActionBusyMeetingId = null;
    renderActivityList();
    refreshMeetingRows([id]);
    refreshCurrentMeetingAudioOnlyUI();
  }
}

async function retryActivityTranscription(meetingId) {
  const id = String(meetingId || '').trim();
  if (!id || activityActionBusyMeetingId) {
    return;
  }
  const meeting = findMeetingById(id);
  const shownAttemptId = meeting ? getShownAttemptId(meeting) : null;
  // Without the recording in the list, main uses the request saved with it.
  let retry = meeting ? getMeetingRetry(meeting) : null;
  const first = Boolean(meeting) && isFirstTranscription(meeting);
  if (retry?.needsCheck) {
    const shown = retry;
    await checkRetryEngines(retry.uncheckedEngines);
    retry = getMeetingRetry(findMeetingById(id) || meeting);
    if (waitsForSecondPress(id, shown, retry, first ? 'Transcribe' : 'Retry')) return;
  }
  if (retry && !retry.available) {
    reportUnavailableTranscription(retry.reason, meeting.title);
    return;
  }
  if (offersRetryModel(retry)) return;
  addLog(`Transcribing ${meeting?.title || id}${first ? '' : ' again'}${describeRetryRun(retry)}`);
  try {
    // This answers when the transcription ends. The queue state drives the row until then,
    // so a retry never holds the lock that the short row actions share.
    const result = await retryTranscriptionAskingFirst(id, retry, {
      title: meeting?.title, shownAttemptId, saveCopy: () => openTranscriptExportForMeeting(id),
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
    setTranscriptMessage('The waiting transcriptions could not be started. Try again.', true, stripIpcErrorPrefix(error.message));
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

function applyTranscriptionQueueProgress(tick) {
  const id = String(tick && tick.meetingId || '').trim();
  if (!id || !Number.isFinite(tick && tick.percent)) {
    return false;
  }
  const seq = Number(tick && tick.seq) || 0;
  if (seq > 0 && seq <= lastAppliedTranscriptionQueueSeq) {
    return false;
  }
  const jobs = Array.isArray(transcriptionQueueState.jobs) ? transcriptionQueueState.jobs : [];
  const idx = jobs.findIndex((job) => String(job && job.meetingId || '') === id);
  if (idx === -1) {
    return false;
  }
  const existing = jobs[idx];
  const existingStatus = String(existing && existing.status || '');
  if (['ready', 'done', 'failed', 'cancelled'].includes(existingStatus)) {
    return false;
  }
  if (tick.attemptId && existing.attemptId && String(tick.attemptId) !== String(existing.attemptId)) {
    return false;
  }
  if (seq > 0) {
    lastAppliedTranscriptionQueueSeq = seq;
  }
  const nextPercent = Math.max(0, Math.min(100, Math.round(tick.percent)));
  const nextPhase = tick.phase || existing.phase;
  if (existing.percent === nextPercent && existing.phase === nextPhase) {
    if (seq > 0) {
      transcriptionQueueState = { ...transcriptionQueueState, seq };
    }
    return false;
  }
  const nextJobs = jobs.slice();
  nextJobs[idx] = { ...existing, phase: nextPhase, percent: nextPercent };
  transcriptionQueueState = {
    ...transcriptionQueueState,
    jobs: nextJobs,
    ...(seq > 0 ? { seq } : {}),
  };
  renderActivityList();
  refreshMeetingRows([id]);
  return true;
}

function setupQueueEvents() {
  jobAnnouncer = document.createElement('p');
  jobAnnouncer.className = 'sr-only';
  jobAnnouncer.setAttribute('role', 'status');
  document.body.appendChild(jobAnnouncer);

  registerCleanup(window.electronAPI.onTranscriptionProgress((data) => {
    // Payload remains a raw string (IPC contract). Attribute via activeMeetingId.
    const activeId = transcriptionQueueState.activeMeetingId;
    if (activeId) {
      addLog(`[${activeId}] ${data}`);
    } else {
      addLog(data);
    }
  }));

  if (typeof window.electronAPI.onTranscriptionQueueProgress === 'function') {
    registerCleanup(window.electronAPI.onTranscriptionQueueProgress((tick) => {
      applyTranscriptionQueueProgress(tick);
    }));
  }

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
      const ready = [];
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
          if (status === 'ready') {
            ready.push(meetingId);
            showCompletionToast(job);
          }
          // Main keeps a cancelled job as a failed one, told apart by its phase.
          announceJobOutcome(meetingId, job.phase === 'cancelled' ? 'cancelled' : status, job.title);
          if (String(currentMeetingId) === meetingId) {
            void showFinishedTranscription(meetingId, status);
          } else if (status === 'ready' && !isCapturing()) {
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
        // The reason of a failure comes with the list. During a capture nothing else is read for the open recording.
        const listed = loadMeetingHistory({ fromQueueEvent: true }).then(() => {
          if (isCapturing()) refreshCurrentMeetingAudioOnlyUI();
        }).catch((error) => {
          console.warn('Could not refresh history after queue-state update:', error);
        });
        if (ready.length > 0) showFreshRecordings(ready, listed);
      }
    }));
  }
}
